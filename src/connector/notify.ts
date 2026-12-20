// notify、ask、reply：先当场校验（--to、成员名、长度、声明格式），不对直接报错、不存发件箱；
// hook 的退避标记有效时、或者发件箱里还有待补发的（又有会话开着、马上有 hook 来补发）时直接存进发件箱；
// 否则直连发送（超时 8 秒），连不上再存发件箱，由 hook 补发。
// ask --wait：提问发出去、对方又在线时，在这条命令里等回答，到了直接打印（见 waitForAnswer）。

import { randomUUID } from 'node:crypto';
import type { Basis, Claim, NoticeType, NoticeVia, SendResponse, TakeAnswersResponse } from '../shared/protocol.ts';
import { flow } from '../runtime/bridge.ts';
import { claimChecks } from '../shared/message.ts';
import { MAX_ACKS, TOOLS } from '../shared/protocol.ts';
import { call, ClientError, NetworkError, ReceiptError } from './client.ts';
import type { Identity, RepoConfig, Worktree } from './config.ts';
import { installedTools } from './install.ts';
import { originOf } from './origin.ts';
import { OUTBOX_DIR, outboxCounts, queueOwner, reasonText, REJECTED, saveToOutbox, timedResponse } from './outbox.ts';
import { markAnswer, saveItems, saveReceived, type AnswerState } from './received.ts';
import { backoffActive, lastHookRun, loadMembers, sendingState, stuckReason } from './state.ts';

export interface Outgoing {
  type: NoticeType;
  summary: string;
  claims: Claim[];
  /** 收件人（成员名）；回答不用写，收件人是提问的人。 */
  to: string[];
  /** 回答哪一条提问。 */
  replyTo?: string;
  /** 谁写的；不写就按运行环境判断（AI 会话里发的，还是本人在终端里写的）。 */
  via?: NoticeVia;
  /** 回答的依据（只有回答带）。 */
  basis?: Basis;
}

/** 发送的结果：打印给 AI 的回执；直连发出去了的话带上服务器的响应（暂存进发件箱时为 null）。 */
export interface Sent {
  text: string;
  response: SendResponse | null;
}

const SEND_TIMEOUT_MS = 8000;

export const QUEUED_TEXT = '暂时连不上服务器：已暂存，hook 会自动补发，不用重试。';
/**
 * 暂存的只有这个工作区的 hook 会补发：没装（比如新建的 worktree，hook 配置不提交，带不过去），
 * 或者装了但最近没运行（多半是还没信任），都没人补发，回执要说清楚。
 */
export const NO_HOOK_TEXT = `暂时连不上服务器：已暂存在 ${OUTBOX_DIR}/，但这个工作区没装 teamlink 的 hook，不会自动补发，队友的消息和回答也送不到这里。请你的用户在这个目录运行 teamlink install。`;
export const IDLE_HOOK_TEXT = '暂时连不上服务器：已暂存，但这个工作区最近没有 teamlink 的 hook 在运行（多半是 Codex 还没在 /hooks 里信任），暂存的消息没人补发。请你的用户运行 teamlink status。';
/** hook 补发时服务器一直回 401、426、5xx：暂存的发不出去，要人处理。 */
export const stuckText = (reason: string) => `暂时连不上服务器：已暂存，但这个工作区的发件箱现在补发不出去（${reason}），对方还没收到。请你的用户运行 teamlink status。`;

/** 排在暂存的后面时用的回执：没有试过连接，是为了顺序（更正的回答不会比原回答先到）。 */
export const BEHIND_TEXT = '前面还有暂存的消息没补发完：这条也先暂存，排在它们后面，hook 会按顺序补发，不用重试。';

function mark(root: string, input: Outgoing, state: AnswerState, summary: string, reason?: string): void {
  if (input.type !== 'answer' || !input.replyTo) return;
  try {
    markAnswer(root, input.replyTo, state, summary, reason);
  } catch {
    // 标记只是方便 AI 回看，写不了就算了
  }
}

/** 发一条消息，返回打印给 AI 的回执。格式不对、名字不对都当场抛错，不存发件箱。 */
export async function sendNotice(root: string, cfg: RepoConfig, identity: Identity, input: Outgoing): Promise<string> {
  return (await send(root, cfg, identity, input)).text;
}

/** A capability for a single send, bound to the actual CLI operation.
 * Do not put an identity, private key, raw session list or full config on the pipe.
 */
export function sendPort(root: string, cfg: RepoConfig, identity: Identity, type: NoticeType, via: NoticeVia, tree?: Worktree) {
  let snapshot: ReturnType<typeof sendingState> | undefined;
  let stuck: string | null;
  let packet: object | undefined;
  let done = false;
  let response: SendResponse | null = null;

  async function handle(effect: string, value: Outgoing) {
    if (done) throw new Error('该命令已经提交');
    if (effect === 'snapshot' && !snapshot) {
      snapshot = sendingState(root, tree?.stateDir);
      const { dir, sessions } = snapshot;
      const members = type === 'answer' ? null : loadMembers(dir, cfg.server);
      stuck = stuckReason(dir);
      const now = Date.now();
      return {
        checks: claimChecks(value), own: identity.name, members: members && Array.from(members, name => ({ name })),
        stuck, backoff: backoffActive(dir), pending: outboxCounts(root).pending > 0,
        ages: sessions.map(s => now - Date.parse(s.at)),
      };
    }
    if (!snapshot || value?.type !== type) throw new Error('发送计划与命令不一致');
    const { dir, last } = snapshot;
    if (!packet) {
      packet = {
        repoId: cfg.repoId, ...(last ? { tool: last.tool, sessionId: last.sessionId } : {}),
        type, via, summary: value.summary, claims: value.claims, clientId: randomUUID(),
        ...(type === 'answer' ? { replyTo: value.replyTo, ...(value.basis ? { basis: value.basis } : {}) } : { to: value.to }),
      };
    } else if (effect !== 'enqueue') throw new Error('不重复发送未确认的请求');

    if (effect === 'enqueue') {
      saveToOutbox(root, packet, queueOwner(cfg, identity), tree?.commonDir);
      done = true;
      mark(root, value, 'queued', value.summary);
      return {
        installed: installedTools(root).length !== 0,
        ages: dir ? TOOLS.map(tool => Date.now() - Date.parse(lastHookRun(dir, tool)?.at ?? '')) : [],
        texts: { behind: BEHIND_TEXT, missing: NO_HOOK_TEXT, idle: IDLE_HOOK_TEXT, queued: QUEUED_TEXT, stuck: stuckText(stuck ?? '') },
      };
    }
    if (effect !== 'publish') throw new Error('不能执行该发送操作');
    try {
      response = await call(cfg.server, identity, 'send', packet, SEND_TIMEOUT_MS);
    } catch (e) {
      // Unknown outcome: return to the state machine. A subsequent enqueue
      // always uses the very same payload, including its idempotency key.
      if (e instanceof NetworkError || e instanceof ReceiptError) {
        return { uncertain: true, reason: e instanceof ReceiptError ? e.message : '' };
      }
      if (e instanceof ClientError && REJECTED.has(e.status)) mark(root, value, 'rejected', value.summary, reasonText(e.message));
      throw e;
    }
    done = true;
    mark(root, value, 'sent', value.summary);
    return { response: timedResponse(response) };
  }
  return { handle, get response() { return response; } };
}

export async function send(root: string, cfg: RepoConfig, identity: Identity, input: Outgoing): Promise<Sent> {
  const port = sendPort(root, cfg, identity, input.type, input.via ?? originOf());
  const { text } = await flow<Sent>('outgoing', { action: 'send', packet: input }, port.handle);
  return { text, response: port.response };
}

// —— ask --wait ——

/** 等回答的结果：要打印的文字；等到了回答的话，ids 是这些回答的通知号（打印以后要向服务器确认）。 */
export interface Waited {
  text: string;
  ids: string[];
}

export function pollPort(root: string, cfg: RepoConfig, identity: Identity, id: string, ms: number) {
  const deadline = performance.now() + ms;
  const body = { repoId: cfg.repoId, question: id };
  let ids: string[] | undefined;

  async function poll(value: { id: string; ms: number; pause: number }) {
    const { pause } = value;
    if (ids || value.id !== id || ms !== value.ms || !Number.isSafeInteger(pause) || pause < 0 || pause > 3000) {
      throw new Error('轮询计划与提问不一致');
    }
    const left = () => deadline - performance.now();
    if (pause > 0) {
      const remaining = left();
      if (remaining > 0) await new Promise(ok => setTimeout(ok, Math.min(pause, remaining)));
      if (remaining <= pause) return { expired: true };
    }
    const timeout = Math.min(left(), SEND_TIMEOUT_MS);
    if (timeout < 1) return { expired: true };
    let data: TakeAnswersResponse;
    try {
      data = await call(cfg.server, identity, 'takeAnswers', body, timeout);
    } catch (e) {
      if (e instanceof NetworkError) return { expired: left() < 1, unreachable: true };
      if (e instanceof ClientError && e.status === 404) return { legacy: true };
      throw e;
    }
    if (data.ids.length > 0 && data.text) {
      ids = data.ids;
      try {
        saveReceived(root, data.text, data.ids.length);
        if (Array.isArray(data.items)) saveItems(root, data.items);
      } catch { /* archive is optional; delivery is not */ }
    }
    return { data: { text: data.text, ids: data.ids, online: data.online } };
  }

  return { poll, get received() { return ids; } };
}

export async function waitForAnswer(root: string, cfg: RepoConfig, identity: Identity, questionId: string, who: string, waitMs: number): Promise<Waited> {
  const port = pollPort(root, cfg, identity, questionId, waitMs);
  return flow('outgoing', { action: 'wait', id: questionId, who, ms: waitMs }, (name, value) => {
    if (name !== 'poll') throw new Error('只允许查询当前提问');
    return port.poll(value);
  });
}

/** --wait 拿到的回答打印出去以后，向服务器确认。确认不了也不要紧：服务器没收到确认，hook 会再送一次。 */
export async function confirmAnswers(cfg: RepoConfig, identity: Identity, ids: string[]): Promise<void> {
  try {
    // 服务器每次只认前 MAX_ACKS 个；拆批共用一个时间上限，失败的部分由 hook 再送。
    const deadline = performance.now() + 3000;
    for (let i = 0; i < ids.length; i += MAX_ACKS) {
      const left = deadline - performance.now();
      if (left < 1) return;
      await call(cfg.server, identity, 'acks', { acks: ids.slice(i, i + MAX_ACKS) }, left);
    }
  } catch {
    // 见上
  }
}
