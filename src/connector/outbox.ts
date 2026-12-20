// 发件箱：AI 在沙箱里运行 notify、ask、reply 时常常连不上服务器（例如 Codex 默认断网），
// 先把消息存在工作区的 .team/outbox/，由下一次 hook（在沙箱外运行）补发。服务器按 clientId 去重。

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { NoticeType, Presence, SendResponse } from '../shared/protocol.ts';
import { core } from '../runtime/bridge.ts';
import { agoText } from '../shared/render.ts';
import { call, ClientError, NetworkError } from './client.ts';
import { excludeLocally, git, type Identity, type RepoConfig } from './config.ts';
import { markAnswer } from './received.ts';
import { clearStuck, noteStuck, readJson, tryLock, withLock, writeAtomic, type FlushNote } from './state.ts';

export const OUTBOX_DIR = '.team/outbox';
const FAILED_DIR = `${OUTBOX_DIR}/failed`;

// Never publish a checked-out fixture as the local user. The native
// connector enforces the same boundary before each batch.
function checkOutbox(root: string): void {
  for (const rel of ['.team', OUTBOX_DIR, FAILED_DIR]) {
    const st = lstatSync(join(root, rel), { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error(`${rel} 必须是本机目录，不能是符号链接`);
  }
}

interface QueueOwner {
  server: string;
  repoId: string;
  memberId: string;
}

export function queueOwner(cfg: RepoConfig, identity: Identity): QueueOwner {
  return { server: cfg.server.replace(/\/+$/, ''), repoId: cfg.repoId, memberId: identity.memberId };
}

export function saveToOutbox(root: string, payload: unknown, owner?: QueueOwner, commonDir?: string): string {
  checkOutbox(root);
  // 没有编号的补上一个，重发时服务器才能去重
  const body = payload && typeof payload === 'object' && !('clientId' in payload) ? { ...payload, clientId: randomUUID() } : payload;
  // 进程共享的单调序号；仍使用旧版的毫秒前缀。先保留序号，写失败允许跳号。
  const dir = join(root, OUTBOX_DIR);
  const path = withLock(join(dir, '.enqueue.lock'), () => {
    const cursor = join(dir, '.sequence');
    const last = readJson<number>(cursor);
    let prev = typeof last === 'number' && Number.isSafeInteger(last) ? last : 0;
    if (!prev) {
      for (const name of readdirSync(dir)) {
        const m = /^(\d{13})-.*\.json$/.exec(name);
        if (m) prev = Math.max(prev, Number(m[1]));
      }
    }
    const seq = Math.max(Date.now(), prev + 1);
    writeAtomic(cursor, String(seq));
    const file = join(dir, `${seq}-${randomBytes(6).toString('hex')}.json`);
    const record = owner && body && typeof body === 'object' ? { ...body, _local: owner } : body;
    writeAtomic(file, JSON.stringify(record), 0o600, true);
    return file;
  });
  try {
    excludeLocally(root, '.team/', commonDir);
  } catch {
    // 沙箱里 .git 可能是只读的；安装时已经加过排除规则
  }
  return path;
}

/** 发件箱里待补发的和 failed/ 里的条数（teamlink status 用）。 */
export function outboxCounts(root: string): { pending: number; failed: number } {
  checkOutbox(root);
  const count = (d: string) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.json')).length : 0);
  return { pending: count(join(root, OUTBOX_DIR)), failed: count(join(root, FAILED_DIR)) };
}

// —— 发送结果的文字：命令行的回执和补发结果共用，措辞一致 ——

/** 多久以前，按本机时钟算（签名校验保证了和服务器差不过 5 分钟）。 */
export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  return agoText(Number.isFinite(t) ? Math.max(1, Math.floor((now - t) / 60_000)) : 1);
}

function timed(p: Presence) {
  const at = Date.parse(p.lastSeenAt ?? '');
  return { ...p, minutes: Number.isFinite(at) ? Math.max(1, Math.floor((Date.now() - at) / 60000)) : 1 };
}

export function timedResponse(r: SendResponse) {
  return { ...r, presence: (r.presence ?? []).map(timed) };
}

export function offlineText(type: NoticeType, p: Presence): string {
  return core('outgoing', { action: 'offline', type, presence: timed(p) });
}

export function sentText(type: NoticeType, r: SendResponse): string {
  return core('outgoing', { action: 'receipt', type, response: timedResponse(r) });
}

/** 退回原因：服务器 422 的正文以“这条消息没有发出：”开头，和“被退回，对方没有收到”重复，去掉，省下的字数留给原因本身。 */
export function reasonText(reason: string): string {
  return reason.replace(/^这条消息没有发出[：:]\s*/, '');
}

// Rattle measures the UTF-8 budget after deduplication and escaping.
export function renderNotes(notes: FlushNote[], hint: boolean): string {
  return core('hook', { action: 'notes', notes, hint });
}

// —— 补发 ——

/** 这些状态码说明消息本身有问题（格式、收件人、长度、审核）：补发时移进 failed/，告诉 AI 被退回了。 */
export const REJECTED = new Set([400, 403, 404, 413, 422]);

/** 发件箱里存的就是发给 /api/v2/notices 的请求体（旧版本存的也照发，服务器认得）。 */
interface Payload {
  _local?: QueueOwner;
  repoId?: unknown;
  type?: unknown;
  summary?: unknown;
  replyTo?: unknown;
  clientId?: unknown;
}

const typeOf = (p: Payload): NoticeType => (typeof p.replyTo === 'string' && p.replyTo ? 'answer' : p.type === 'question' || p.type === 'answer' ? p.type : 'message');

export interface FlushResult {
  sent: number;
  /** 这一轮的结果：调用方先存进本地状态，由下一次能输出给 AI 的 hook 交出。 */
  notes: FlushNote[];
  /** 连不上服务器或者超时：本轮停了，调用方要设退避。这一轮服务器回过话以后才超时的不算（是补发的时间用完了）。 */
  networkError?: string;
  /** 401、426、429、5xx 这类和消息本身无关的错误：消息留着，本轮停了。 */
  stopped?: string;
  /** 本轮停在哪个状态码上（0 表示不是 HTTP 错误），和原因（不带文件名，给 AI 看）。 */
  status?: number;
  reason?: string;
}

function moveToFailed(root: string, name: string): void {
  mkdirSync(join(root, FAILED_DIR), { recursive: true });
  try {
    renameSync(join(root, OUTBOX_DIR, name), join(root, FAILED_DIR, name));
  } catch {
    // 文件已经不在了（比如用户手动删了）：结果照记
  }
}

/** 旧版连接器补发到一半进程没了留下的 .sending-<pid> 文件：一分钟前的放回去重发，服务器按编号去重。 */
function restoreClaimed(dir: string): void {
  for (const name of readdirSync(dir)) {
    const m = /^(.+\.json)\.sending-\d+$/.exec(name);
    if (!m) continue;
    try {
      if (Date.now() - statSync(join(dir, name)).mtimeMs > 60_000) renameSync(join(dir, name), join(dir, m[1]));
    } catch {
      // 被别人处理掉了
    }
  }
}

/**
 * 按存进去的先后补发，最晚到 deadline 为止（每个请求的超时取剩下的时间）。按状态码处理：
 * 2xx 删掉，点名的人不在线时记一条“对方不在线”；400、403、404、413、422 和坏掉的文件移进 failed/，记“被退回”；
 * 401、426、429、5xx 留着，本轮停止（后面的也不发，顺序不乱），一直卡着的由 noteRound 记账、告诉 AI；连不上也留着、本轮停止，由调用方设退避
 * （这一轮服务器已经回过话、后面的请求才超时的，是补发的时间用完了：本轮停止，不设退避，主请求照发）。
 */
export async function flushOutbox(root: string, cfg: RepoConfig, identity: Identity, deadline: number, stateDir?: string): Promise<FlushResult> {
  const dir = join(root, OUTBOX_DIR);
  checkOutbox(root);
  const result: FlushResult = { sent: 0, notes: [] };
  // 没有待补发的：之前记下的“卡住”也不作数了
  const empty = () => {
    if (stateDir) quietly(() => clearStuck(stateDir));
    return result;
  };
  if (!existsSync(dir)) return empty();
  if (!readdirSync(dir).some(name => name.endsWith('.json') || name.includes('.sending-'))) return empty();
  if (git(root, ['ls-files','-z','--',OUTBOX_DIR]) !== '') {
    return { ...result, stopped: '发件箱必须是未纳入 Git 的本机目录；本次未补发。' };
  }
  restoreClaimed(dir);
  const names = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  if (names.length === 0) return empty();
  // 一次只让一个 hook 补发（Codex 会并行跑几条 hook）：同一会话的消息按顺序到，更正的回答不会比原回答先到
  const release = tryLock(join(dir, '.flushing'), 10_000);
  if (!release) return result;
  try {
    // 这一轮服务器回过话：之后再超时，不算连不上
    let answered = false;
    let sent = 0;
    let deferred = '';
    for (const name of names) {
      const left = deadline - Date.now();
      if (left < 50) break; // 时间用完了，剩下的下次再发
      const path = join(dir, name);
      const meta = lstatSync(path, { throwIfNoEntry: false });
      if (!meta) continue;
      if (!meta.isFile() || meta.size > 8*1024*1024) {
        result.stopped = '发件箱含非普通文件或过大的文件，已保留原件。';
        break;
      }
      let payload: Payload;
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('不是 JSON 对象');
        payload = parsed as Payload;
      } catch {
        if (!existsSync(path)) continue;
        moveToFailed(root, name);
        result.notes.push({ kind: 'rejected', text: `暂存的 ${name} 坏了（不是合法的 JSON），没有发出，已移到 ${FAILED_DIR}/` });
        continue;
      }
      if (typeof payload.clientId !== 'string') {
        // 老版本存的没有编号：补上并写回，再重发时服务器才能去重
        payload = { ...payload, clientId: randomUUID() };
        writeAtomic(path, JSON.stringify(payload));
      }
      const { _local, ...body } = payload;
      const owner = queueOwner(cfg, identity);
      const decide = (fields: object) => core<{ state: 'hold' | 'rejected' | 'sent' | 'deferred'; text: string }>('outgoing', {
        action: 'retry', payload: { type: body.type, summary: body.summary, replyTo: body.replyTo }, ...fields,
      });
      // Older files lack a scope. Never sign a newer file as another member
      // or forward local routing metadata over HTTP.
      if ((_local !== undefined && (_local?.memberId !== owner.memberId || _local?.server !== owner.server || _local?.repoId !== owner.repoId)) ||
          (typeof body.repoId === 'string' && body.repoId !== cfg.repoId)) {
        // A different scope may be temporary. Keep its original in place;
        // never expose its contents to the current member, even in an error.
        deferred ||= decide({ mismatch: true }).text;
        continue;
      }
      const type = typeOf(payload);
      const summary = typeof payload.summary === 'string' ? payload.summary : '';
      const mark = (state: 'sent' | 'rejected', reason?: string) => {
        if (type !== 'answer') return;
        try {
          markAnswer(root, String(payload.replyTo), state, summary, reason);
        } catch {
          // 标记只是方便 AI 查，写不了就算了
        }
      };
      let res: SendResponse;
      try {
        res = await call(cfg.server, identity, 'send', body, left);
      } catch (e) {
        if (e instanceof NetworkError) {
          if (!answered) result.networkError = e.message;
          break;
        }
        answered = true;
        const status = e instanceof ClientError ? e.status : 0;
        const reason = reasonText(e instanceof Error ? e.message : String(e));
        const decision = decide({ status, reason });
        if (decision.state === 'rejected') {
          moveToFailed(root, name);
          mark('rejected', reason);
          result.notes.push({ kind: 'rejected', text: decision.text });
          continue;
        }
        result.stopped = `补发 ${name} 时服务器返回 ${status || '错误'}：${reason}`;
        result.status = status;
        result.reason = decision.text;
        break;
      }
      answered = true;
      const decision = decide({ response: timedResponse(res) });
      if (decision.state !== 'sent') break;
      sent++;
      result.sent = sent;
      rmSync(path, { force: true });
      mark('sent');
      if (decision.text) result.notes.push({ kind: 'offline', text: decision.text });
    }
    if (deferred && !result.stopped && !result.networkError) result.stopped = deferred;
    // 还拿着补发的锁时记账：并行的 hook 不会把已经恢复的旧故障写回去
    if (stateDir) quietly(() => noteRound(stateDir, result, sent, readdirSync(dir).filter((f) => f.endsWith('.json')).length));
  } finally {
    release();
  }
  return result;
}

/**
 * 补发卡住的记账（hook 用）：这一轮发出去过，之前的“卡住”就不作数（5xx 的连续计时从这次重新算）；
 * 停在 401、426（当场算）或 5xx（连续 2 分钟才算）上，记下来，同一个原因 10 分钟告诉 AI 一次（429 只是太频繁，不算）；
 * 没停下、发件箱也空了，清掉。没来得及发（时间用完）就什么都不动。
 */
function noteRound(stateDir: string, r: FlushResult, sent: number, left: number): void {
  if (sent > 0) clearStuck(stateDir);
  if (r.stopped && r.status !== 429) {
    const reason = r.reason ?? r.stopped;
    if (noteStuck(stateDir, reason, r.status === 401 || r.status === 426)) {
      r.notes.push({ kind: 'offline', text: `暂存的消息补发不出去（${reason}），对方还没收到：请告诉你的用户，让他运行 teamlink status 看看。` });
    }
  } else if (!r.stopped && left === 0) clearStuck(stateDir);
}

/** 本地记账出错不影响补发。 */
function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // 写不了就算了，下一轮再记
  }
}
