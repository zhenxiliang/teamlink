// notify、ask、reply：先当场校验（--to、成员名、长度、声明格式），不对直接报错、不存发件箱；
// hook 的退避标记有效时、或者发件箱里还有待补发的（又有会话开着、马上有 hook 来补发）时直接存进发件箱；
// 否则直连发送（超时 8 秒），连不上再存发件箱，由 hook 补发。
// ask --wait：提问发出去、对方又在线时，在这条命令里等回答，到了直接打印（见 waitForAnswer）。

import { randomUUID } from 'node:crypto';
import type { Basis, Claim, NoticeType, NoticeVia, SendResponse, TakeAnswersResponse } from '../shared/protocol.ts';
import { messageContent, recipientNames } from '../shared/message.ts';
import { MAX_ACKS, TOOLS } from '../shared/protocol.ts';
import { normalizeText } from '../shared/render.ts';
import { call, ClientError, NetworkError, ReceiptError } from './client.ts';
import type { Identity, RepoConfig } from './config.ts';
import { installedTools } from './install.ts';
import { originOf } from './origin.ts';
import { OUTBOX_DIR, outboxCounts, reasonText, REJECTED, saveToOutbox, sentText } from './outbox.ts';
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

/** 这么久以内有 hook 运行过，才算这个工作区装好的 hook 在工作（回执用）。 */
const HOOK_RECENT_MS = 30 * 60_000;
/** 有会话还开着、这么久以内它的 hook 运行过，才算马上就有 hook 来补发（排在暂存的后面时用）。 */
const HOOK_ACTIVE_MS = 5 * 60_000;

/** 这个工作区（每个 worktree 各算各的状态目录）30 分钟内有 hook 运行过。 */
function hooksRunning(dir: string | null): boolean {
  return dir !== null && TOOLS.some((t) => Date.now() - Date.parse(lastHookRun(dir, t)?.at ?? '') < HOOK_RECENT_MS);
}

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

/** 同 sendNotice，另外带回服务器的响应（ask --wait 要用通知号和对方在不在线）。 */
export async function send(root: string, cfg: RepoConfig, identity: Identity, input: Outgoing): Promise<Sent> {
  const content = messageContent(input.type, input.summary, input.claims);
  if ('error' in content) throw new Error(content.error);
  const { summary, claims } = content;
  const { dir, sessions, last } = sendingState(root);
  const target = input.type === 'answer' ? { names: [] } : recipientNames(input.to, identity.name, loadMembers(dir, cfg.server));
  if ('error' in target) throw new Error(target.error);
  const payload = {
    repoId: cfg.repoId,
    ...(last ? { tool: last.tool, sessionId: last.sessionId } : {}),
    type: input.type,
    summary,
    claims,
    ...(input.type === 'answer' ? { replyTo: input.replyTo, ...(input.basis ? { basis: input.basis } : {}) } : { to: target.names }),
    // 谁写的：存进发件箱的也带着，补发时还是当时判断的结果
    via: input.via ?? originOf(),
    // 直连超时、改存发件箱后再补发时，服务器可能其实已经收到了：凭这个编号去重
    clientId: randomUUID(),
  };
  const stuck = stuckReason(dir);
  const queue = (behind = false): Sent => {
    saveToOutbox(root, payload);
    mark(root, input, 'queued', summary);
    const text = behind ? BEHIND_TEXT : installedTools(root).length === 0 ? NO_HOOK_TEXT : stuck ? stuckText(stuck) : hooksRunning(dir) ? QUEUED_TEXT : IDLE_HOOK_TEXT;
    return { text, response: null };
  };
  // hook 刚连不上服务器（退避中）：直接存，不用再等 8 秒超时
  if (backoffActive(dir)) return queue();
  // 发件箱里还有待补发的、又有会话开着（马上有 hook 来补发）：也存进去排在后面，更正的回答不会比原回答先到。
  // 会话都结束了、或者补发卡住了（服务器一直回 401、426、5xx）时照旧直连，不然会一直排在后面；直连出错时 AI 当场就能看到原因
  const active = sessions.some((s) => Date.now() - Date.parse(s.at) < HOOK_ACTIVE_MS);
  if (!stuck && active && outboxCounts(root).pending > 0) return queue(true);
  let res: SendResponse;
  try {
    res = await call(cfg.server, identity, 'send', payload, SEND_TIMEOUT_MS);
  } catch (e) {
    if (e instanceof NetworkError) return queue();
    if (e instanceof ReceiptError) {
      const saved = queue();
      return { ...saved, text: saved.text.replace('暂时连不上服务器', e.message) };
    }
    if (e instanceof ClientError && REJECTED.has(e.status)) mark(root, input, 'rejected', summary, reasonText(e.message));
    throw e;
  }
  mark(root, input, 'sent', summary);
  return { text: sentText(input.type, res), response: res };
}

// —— ask --wait ——

/** 轮询间隔：一开始半秒一次，逐步放慢到 3 秒一次。 */
const POLL_FIRST_MS = 500;
const POLL_MAX_MS = 3000;

const LATER = '回答到了会自动转给你，先做不依赖这条信息的部分。';

/** 等回答的结果：要打印的文字；等到了回答的话，ids 是这些回答的通知号（打印以后要向服务器确认）。 */
export interface Waited {
  text: string;
  ids: string[];
}

/**
 * 等某条提问的回答，最多 waitMs。回答到了就返回渲染好的文字和通知号，并存进 received.md；调用方打印以后用 confirmAnswers 确认。
 * 等不到（超时、对方下线、连不上服务器、服务器是旧版）返回一句说明：回答之后照常由 hook 送到，什么都不会丢。
 */
export async function waitForAnswer(root: string, cfg: RepoConfig, identity: Identity, questionId: string, who: string, waitMs: number): Promise<Waited> {
  const body = { repoId: cfg.repoId, question: questionId };
  const none = (text: string): Waited => ({ text, ids: [] });
  const name = normalizeText(who, true);
  const deadline = performance.now() + waitMs;
  const timedOut = () => none(`等了 ${Math.round(waitMs / 1000)} 秒，${name} 还没回答。${LATER}`);
  let interval = POLL_FIRST_MS;
  for (;;) {
    const left = deadline - performance.now();
    if (left < 1) return timedOut();
    let res: TakeAnswersResponse;
    try {
      res = await call(cfg.server, identity, 'takeAnswers', body, Math.min(left, SEND_TIMEOUT_MS));
    } catch (e) {
      if (e instanceof NetworkError && deadline - performance.now() < 1) return timedOut();
      if (e instanceof NetworkError) return none(`等回答时连不上服务器，不等了：${LATER}`);
      if (e instanceof ClientError && e.status === 404) return none(`服务器还不支持 --wait（请管理员升级服务器）：${LATER}`);
      throw e;
    }
    if (Array.isArray(res.ids) && res.ids.length > 0 && res.text) {
      try {
        saveReceived(root, res.text, res.ids.length);
        if (Array.isArray(res.items)) saveItems(root, res.items);
      } catch {
        // 存档只是方便回看，写不了就算了
      }
      return { text: res.text, ids: res.ids };
    }
    if (res.online === false) return none(`${name} 下线了，不等了：他下次开工时会看到提问。${LATER}`);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return timedOut();
    await new Promise((ok) => setTimeout(ok, Math.min(interval, remaining)));
    if (remaining <= interval) return timedOut();
    interval = Math.min(POLL_MAX_MS, Math.round(interval * 1.5));
  }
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
