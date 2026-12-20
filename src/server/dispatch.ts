// 一次发送的写边界：只依赖共享格式规则、团队策略和当前数据库。
// 校验格式和审核不占 SQLite 写锁。涉及数据库状态的判断和写入必须共用一个事务。

import { messageContent, recipientNames } from '../shared/message.ts';
import { BASES, VIAS, type Basis, type NoticeType, type NoticeVia, type SendResponse } from '../shared/protocol.ts';
import { normalizeText } from '../shared/render.ts';
import { rejectionMessage, reviewMessage } from '../shared/review.ts';
import type { Policy } from '../shared/rules.ts';
import { newId, type MemberRow, type Store } from './db.ts';
import { recipientPresence } from './mailbox.ts';
import { ApiError, type EngineConfig } from './service.ts';

export interface SendInput {
  repoId: string;
  sessionKey: string | null;
  type?: unknown;
  summary?: unknown;
  claims?: unknown;
  to: string[];
  replyTo: string | null;
  clientId: string | null;
  via?: unknown;
  basis?: unknown;
}

interface Sender {
  store: Store;
  config: Pick<EngineConfig, 'sendLimit' | 'memberSendLimit' | 'sendWindowMs' | 'onlineWindowMs'>;
  policy(): Policy;
  event(kind: string, data: Record<string, unknown>): void;
}

function prepare(input: SendInput) {
  if (input.clientId !== null && !/^[0-9a-f-]{8,64}$/i.test(input.clientId)) throw new ApiError(400, 'clientId 格式不对');
  // 旧发件箱还有其他类型：按普通消息收；带 replyTo 的一定是回答。
  const type: NoticeType = input.replyTo || input.type === 'answer' ? 'answer' : input.type === 'question' ? 'question' : 'message';
  if (type === 'answer' && !input.replyTo) throw new ApiError(400, '回答要写明回的是哪一条提问（replyTo）');
  const content = messageContent(type, input.summary, input.claims);
  if ('error' in content) throw new ApiError(content.status, content.error);
  const via = VIAS.includes(input.via as NoticeVia) ? input.via as NoticeVia : null;
  if (input.basis != null && !BASES.includes(input.basis as Basis)) {
    throw new ApiError(400, `basis 必须是 ${BASES.join('、')} 之一`);
  }
  const basis = type === 'answer' && input.basis != null ? input.basis as Basis : null;
  return { ...content, type, via, basis };
}

function recipients(store: Store, member: MemberRow, input: SendInput): MemberRow[] {
  if (input.replyTo) {
    const q = store.notice(input.replyTo);
    if (!q || q.repo_id !== input.repoId || q.type !== 'question') throw new ApiError(404, `找不到提问 ${normalizeText(input.replyTo, true).slice(0, 40)}`);
    if (!store.isRecipient(q.id, member.id)) throw new ApiError(403, '只有被问到的人才能回答这条提问');
    const asker = store.member(q.sender_member_id);
    if (!asker) throw new ApiError(404, '找不到提问的人');
    return [asker];
  }
  const byName = new Map(store.members().map((m) => [m.name, m]));
  const wanted = recipientNames(input.to, member.name, new Set(byName.keys()));
  if ('error' in wanted) throw new ApiError(wanted.status, wanted.error);
  return wanted.names.map((name) => byName.get(name)!);
}

function checkQuota({ store, config }: Sender, member: MemberRow, key: string | null): string | null {
  const owner = key ? store.session(key)?.member_id : undefined;
  const session = key && (owner === undefined || owner === member.id) ? key : null;
  const since = store.now(-config.sendWindowMs);
  const minutes = Math.round(config.sendWindowMs / 60_000);
  if (store.sentSince(member.id, session, since) >= config.sendLimit) {
    throw new ApiError(429, `发送太频繁：同一个会话 ${minutes} 分钟内最多发 ${config.sendLimit} 条，请稍后再发`);
  }
  if (store.sentByMemberSince(member.id, since) >= config.memberSendLimit) {
    throw new ApiError(429, `发送太频繁：同一个人 ${minutes} 分钟内最多发 ${config.memberSendLimit} 条，请稍后再发`);
  }
  return session;
}

export function dispatch(ctx: Sender, member: MemberRow, input: SendInput): SendResponse {
  const { store, config } = ctx;
  const { type, summary, claims, via, basis } = prepare(input);
  const reasons = reviewMessage([summary, ...claims.map((c) => `${c.file}#${c.symbol}`)], ctx.policy().allowDomains);
  const { notice, created } = store.transaction(() => {
    // 不能先查重再拿锁：另一个进程可能恰好在 BEGIN 之前提交同一条。
    const existing = input.clientId && store.noticeByClientId(member.id, input.clientId);
    if (existing) {
      if (existing.repo_id !== input.repoId) throw new ApiError(400, 'clientId 已用于别的仓库');
      return { notice: existing, created: false };
    }
    const sender = store.member(member.id);
    if (!sender) throw new ApiError(401, '成员不存在');
    const to = recipients(store, sender, input);
    if (reasons.length > 0) {
      ctx.event('notice_rejected', { from: sender.name, type, reasons });
      throw new ApiError(422, rejectionMessage(reasons));
    }
    const sessionKey = checkQuota(ctx, sender, input.sessionKey);
    const notice = store.insertNotice({
      id: newId('n'),
      repo_id: input.repoId,
      sender_member_id: sender.id,
      sender_session_id: sessionKey,
      type, summary, claims, via, basis,
      to_names: to.map((m) => m.name),
      reply_to: input.replyTo || null,
      client_id: input.clientId,
      created_at: store.now(),
    }, to.map((m) => m.id));
    return { notice, created: true };
  });
  if (created) ctx.event('notice_sent', { id: notice.id, type, from: member.name, to: notice.to_names, ...(via ? { via } : {}), ...(basis ? { basis } : {}) });
  const presence = recipientPresence(store, notice.id, notice.repo_id, store.now(-config.onlineWindowMs));
  return { id: notice.id, recipients: presence.map((m) => m.name), presence };
}
