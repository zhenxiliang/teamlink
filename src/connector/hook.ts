// hook 处理：Claude Code 和 Codex 的 hook 事件名和输出格式几乎相同，共用这一套。
// 注入的文字由服务器选好条目、渲染好，这里原样转交；本地只在前面拼上补发结果（最多 800 字节）。
// 送达确认：输出给 AI 以后把这批的通知号记在本地，之后的请求带给服务器；服务器没收到确认的会重发。
// 任何错误都吞掉、返回空输出（记进 $TEAMLINK_HOME/hook-errors.log）：协作平台出问题时不能卡住 AI 的正常工作。

import { appendFileSync } from 'node:fs';
import { ENDPOINTS, type DeliveryEndpoint, type RequestOf, type ResponseOf } from '../shared/endpoints.ts';
import { flow } from '../runtime/bridge.ts';
import type { DeliveryResponse, Tool } from '../shared/protocol.ts';
import { MAX_ACKS, TOOLS } from '../shared/protocol.ts';
import { call, ClientError, message, NetworkError } from './client.ts';
import { identityFor, readRepoConfig, teamlinkHome, worktree, type Identity, type RepoConfig } from './config.ts';
import { flushOutbox } from './outbox.ts';
import { saveItems, saveReceived } from './received.ts';
import {
  backoffActive,
  clearAcks,
  clearBackoff,
  clearSession,
  clearStopMarker,
  forgetLastSession,
  keepRejected,
  logHookError,
  noteHookRun,
  pendingAcks,
  readStopMarker,
  saveAcks,
  saveLastSession,
  saveMembers,
  saveNotes,
  setBackoff,
  setStopMarker,
  claimNotes,
  type FlushNote,
  type PendingAcks,
} from './state.ts';

export type HookEvent = 'session-start' | 'prompt' | 'post-tool' | 'stop' | 'session-end';

const EVENTS = new Set<HookEvent>(['session-start', 'prompt', 'post-tool', 'stop', 'session-end']);

/** 每次 hook 的总时限，session-end 是 2 秒（Codex 给 SessionEnd 的上限是 3 秒）。每个请求的超时取剩下的时间。 */
const LIMIT_MS = 3500;
const END_LIMIT_MS = 2000;
/** 补发最多花这么久；退避期间 session-start、stop 只试一次主请求，超时也是这么久。 */
const SHORT_MS = 1500;
/** 拿到响应以后，输出和本地记账留的时间。 */
const MARGIN_MS = 100;

interface HookInput {
  session_id?: unknown;
  cwd?: unknown;
  /** 这次结束本身就是被 Stop hook 拦下后的继续，不要再拦。 */
  stop_hook_active?: unknown;
}

interface Ctx {
  event: HookEvent;
  tool: Tool;
  commonDir: string;
  root: string;
  cfg: RepoConfig;
  identity: Identity;
  sessionId: string;
  /** 本机状态目录（每个 worktree 一份）。 */
  dir: string;
  deadline: number;
  /** 开始时退避标记有效：只有 session-start、stop 各试一次主请求，session-end 照常。 */
  backoff: boolean;
  /** 这次 hook 里已经连不上过一次：不再发别的请求。 */
  down: boolean;
  /** 补发结果存不进本地状态时，留在手里这次交出。 */
  unsaved: FlushNote[];
}

/** output 立即交给 AI 工具；after 是输出之后才做的本地记账（记送达确认也在这里：一定在输出之后）。 */
interface Outcome {
  output: string;
  after?: () => void | Promise<void>;
  release?: () => void;
}

/** 排查用：设置 TEAMLINK_HOOK_LOG=文件路径 后，每次 hook 调用的开始和结束各记一行。 */
function trace(line: string): void {
  const path = process.env.TEAMLINK_HOOK_LOG;
  if (!path) return;
  try {
    appendFileSync(path, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
  } catch {
    // 排查日志写不了就算了
  }
}

function safely(ctx: Ctx, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} 本地记账失败：${message(e)}`);
  }
}

/**
 * 跑一次 hook，返回交给 AI 工具的输出（空串表示什么都不输出）。
 * emit：拿到输出就立即调用（命令行用它写 stdout），本地记账放在之后做。
 */
export async function runHook(event: HookEvent, tool: Tool, stdin: string, fallbackCwd: string, emit?: (out: string) => void | Promise<void>): Promise<string> {
  const started = Date.now();
  trace(`${event} ${tool} 开始`);
  let outcome: Outcome = { output: '' };
  try {
    outcome = await handle(event, tool, stdin, fallbackCwd, started);
  } catch (e) {
    logHookError(`${tool} ${event} ${fallbackCwd} ${message(e)}`);
  }
  // 等输出真的写出去了再记账：送达确认不能比输出先落地
  try {
    if (outcome.output) await emit?.(outcome.output);
  } catch (e) {
    outcome.release?.();
    throw e;
  }
  try {
    await outcome.after?.();
  } catch (e) {
    logHookError(`${tool} ${event} ${message(e)}`);
  }
  const tags = [...new Set([...outcome.output.matchAll(/team-notices-([0-9a-f]{8})>/g)].map((m) => m[1]))];
  trace(`${event} 结束：${Date.now() - started} ms，输出 ${Buffer.byteLength(outcome.output)} 字节${tags.length ? `，边界 ${tags.join(' ')}` : ''}`);
  return outcome.output;
}

async function handle(event: HookEvent, tool: Tool, stdin: string, fallbackCwd: string, started: number): Promise<Outcome> {
  // 不认识的事件直接返回，不联网。包括旧版装的 PreToolUse 条目（hook pre-tool，没重装的仓库里还有）
  if (!EVENTS.has(event) || !TOOLS.includes(tool)) return { output: '' };
  const parsed = (stdin.trim() ? JSON.parse(stdin) : {}) as unknown;
  const data = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as HookInput;
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : fallbackCwd;
  const loc = worktree(cwd);
  if (!loc) return { output: '' };
  const { root, stateDir: dir, commonDir } = loc;
  const cfg = readRepoConfig(root);
  if (!cfg) return { output: '' }; // 这个仓库没接入 teamlink
  const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
  if (!sessionId) {
    // 不能用占位的会话号：服务器按“工具:会话号”记会话，两个人都用同一个占位值就会撞上
    throw new Error('hook 输入里没有 session_id');
  }
  try {
    noteHookRun(dir, tool, event);
  } catch {
    // 只是给 teamlink status 看的，写不了不影响送消息
  }
  const identity = identityFor(cfg.server);
  if (!identity) throw new Error(`本机还没有加入 ${cfg.server}（TEAMLINK_HOME=${teamlinkHome()}），先运行 teamlink setup`);
  const ctx: Ctx = {
    event,
    tool,
    commonDir,
    root,
    cfg,
    identity,
    sessionId,
    dir,
    deadline: started + (event === 'session-end' ? END_LIMIT_MS : LIMIT_MS),
    backoff: backoffActive(dir),
    down: false,
    unsaved: [],
  };

  return dispatch(ctx, data.stop_hook_active === true);
}

interface Plan { output?: string; block?: boolean; retain?: boolean }

/** Rattle decides the order; this adapter exposes only the operations allowed
 * for the original hook event. No URLs, command lines or paths from the pipe.
 */
async function dispatch(ctx: Ctx, active: boolean): Promise<Outcome> {
  const { dir, tool, sessionId, event } = ctx;
  let claim: ReturnType<typeof claimNotes> | undefined;
  let batch: DeliveryResponse | null = null;
  const release = () => { if (claim) safely(ctx, claim.release); };
  const collect = () => {
    safely(ctx, () => { claim ??= claimNotes(dir); });
    return [...ctx.unsaved, ...(claim?.notes ?? [])];
  };
  const allowed = event === 'session-start' ? 'start' : event === 'stop' ? 'stopCheck' : event === 'session-end' ? null : 'activity';
  const seen = new Set<string>();
  try {
    const plan = await flow<Plan>('hook', { action: 'event', event, active, backoff: ctx.backoff }, async (effect, arg) => {
      if (seen.has(effect)) throw new Error('不重放 hook 动作');
      seen.add(effect);
      if (effect === 'flush') return flush(ctx);
      if (effect === 'notes') return collect();
      if (effect === 'blocked' && event === 'stop') return readStopMarker(dir, tool, sessionId) !== null;
      if (effect === 'touch' && (allowed === 'activity' || allowed === 'start')) {
        if (arg && event === 'prompt') safely(ctx, () => clearStopMarker(dir, tool, sessionId));
        safely(ctx, () => saveLastSession(dir, tool, sessionId));
        return;
      }
      if (effect === 'end' && event === 'session-end') {
        safely(ctx, () => clearSession(dir, tool, sessionId));
        safely(ctx, () => forgetLastSession(dir, tool, sessionId));
        const acks = readAcks(ctx);
        if (await post(ctx, 'end', { tool, sessionId, acks: acks.ids })) safely(ctx, () => clearAcks(acks.files));
        return;
      }
      if (effect === 'acks' && event === 'stop') {
        const acks = readAcks(ctx);
        if (acks.ids.length && await post(ctx, 'acks', { acks: acks.ids }, SHORT_MS)) safely(ctx, () => clearAcks(acks.files));
        return;
      }
      if (effect === 'deliver' && allowed && arg === allowed) {
        batch = await deliver(ctx, allowed, ctx.backoff ? SHORT_MS : Infinity);
        return batch && { text: batch.text, types: batch.types, hasMessages: batch.hasMessages };
      }
      throw new Error('hook 事件与操作不匹配');
    }, ctx.deadline);
    if (plan.retain) {
      const remaining = collect();
      keepRejected(dir, remaining);
      claim?.commit();
      return { output: '' };
    }
    if (batch && (batch as DeliveryResponse).hasMessages && !plan.output) throw new Error('缺少待输出的消息');
    return {
      output: plan.output ?? '', release,
      after: async () => {
        if (claim) safely(ctx, claim.commit);
        if (plan.block && event === 'stop') safely(ctx, () => setStopMarker(dir, tool, sessionId));
        await remember(ctx, batch);
      },
    };
  } catch (e) {
    release();
    throw e;
  }
}

/** 能联网了：清掉退避标记。 */
function reachable(ctx: Ctx): void {
  if (!ctx.backoff) return;
  ctx.backoff = false;
  safely(ctx, () => clearBackoff(ctx.dir));
}

/** 连不上或超时：设退避（60 秒内的 hook 不联网），这次 hook 也不再发别的请求。HTTP 错误不算。 */
function unreachable(ctx: Ctx, reason: string): void {
  ctx.down = true;
  safely(ctx, () => setBackoff(ctx.dir, reason));
  logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} ${reason}`);
}

/** 发一个请求，超时取剩下的时间（capMs 再设个上限）。出错都返回 null：连不上就设退避，HTTP 错误记日志。 */
async function post<K extends DeliveryEndpoint | 'acks' | 'end'>(
  ctx: Ctx, endpoint: K, body: RequestOf<K>, capMs = Infinity,
): Promise<ResponseOf<K> | null> {
  if (ctx.down) return null;
  const timeout = Math.min(capMs, ctx.deadline - MARGIN_MS - Date.now());
  if (timeout < 50) return null;
  try {
    const res = await call(ctx.cfg.server, ctx.identity, endpoint, body, timeout);
    reachable(ctx);
    return res;
  } catch (e) {
    if (e instanceof NetworkError) {
      unreachable(ctx, e.message);
      return null;
    }
    if (e instanceof ClientError) reachable(ctx);
    logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} ${ENDPOINTS[endpoint][1]}：${message(e)}`);
    return null;
  }
}

/** 补发发件箱，最多 1.5 秒；结果先存进本地状态，由这次或之后能输出给 AI 的 hook 交出。 */
async function flush(ctx: Ctx): Promise<void> {
  if (ctx.down) return;
  let r: Awaited<ReturnType<typeof flushOutbox>>;
  try {
    r = await flushOutbox(ctx.root, ctx.cfg, ctx.identity, Math.min(Date.now() + SHORT_MS, ctx.deadline - MARGIN_MS), ctx.dir);
  } catch (e) {
    // 补发出了意外的错：这次不补发，主请求照常
    logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} 补发失败：${message(e)}`);
    return;
  }
  try {
    saveNotes(ctx.dir, r.notes);
  } catch {
    ctx.unsaved.push(...r.notes);
  }
  if (r.networkError) unreachable(ctx, r.networkError);
  else if (r.stopped) logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} ${r.stopped}`);
}

/** 已经输出给 AI、还没向服务器确认的通知号；读不了就当没有（服务器过一会儿会重发那一批）。 */
function readAcks(ctx: Ctx): PendingAcks {
  try {
    return pendingAcks(ctx.dir);
  } catch (e) {
    logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} 读送达确认失败：${message(e)}`);
    return { ids: [], files: [] };
  }
}

/** 送达类请求：带上会话和送达确认（没有也带空数组，服务器据此知道这个连接器会回确认）；服务器收下以后删掉本地记的。 */
async function deliver(ctx: Ctx, endpoint: DeliveryEndpoint, capMs = Infinity): Promise<DeliveryResponse | null> {
  const acks = readAcks(ctx);
  const resp = await post(ctx, endpoint, { repoId: ctx.cfg.repoId, tool: ctx.tool, sessionId: ctx.sessionId, acks: acks.ids }, capMs);
  if (resp) safely(ctx, () => clearAcks(acks.files));
  return resp;
}

/**
 * 输出之后的本地记账：先记送达确认（这批已经输出给 AI 了，之后的请求带给服务器）；缓存成员名单；
 * 送到了消息就存进 received.md（只有队友段、或者只有“已连接”那一句时不存）。
 */
async function remember(ctx: Ctx, resp: DeliveryResponse | null): Promise<void> {
  if (!resp) return;
  const ids = Array.isArray(resp.ids) ? resp.ids.filter((x): x is string => typeof x === 'string') : [];
  if (resp.hasMessages && ids.length > 0) {
    try {
      saveAcks(ctx.dir, ids);
    } catch (e) {
      // 本地记不下（状态目录写不了）：当场向服务器确认，不然这一批会被一遍遍重发
      logHookError(`${ctx.tool} ${ctx.event} ${ctx.root} 记送达确认失败，改成当场确认：${message(e)}`);
      const until = Date.now() + SHORT_MS;
      for (let i = 0; i < ids.length; i += MAX_ACKS) {
        if (!await post(ctx, 'acks', { acks: ids.slice(i, i + MAX_ACKS) }, until - Date.now())) break;
      }
    }
  }
  if (Array.isArray(resp.members)) safely(ctx, () => saveMembers(ctx.dir, ctx.cfg.server, resp.members as string[]));
  if (resp.hasMessages) safely(ctx, () => saveReceived(ctx.root, resp.messagesText ?? '', resp.ids?.length ?? 0, new Date(), ctx.commonDir));
  if (Array.isArray(resp.items)) safely(ctx, () => saveItems(ctx.root, resp.items as unknown[], ctx.commonDir));
}
