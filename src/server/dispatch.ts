// SQLite adapter: capture a consistent snapshot for the Rattle send plan,
// then apply it once. Signing, input checks and regex scanning precede the lock.
import { core, DomainError } from '../runtime/bridge.ts';
import { claimChecks, type Content } from '../shared/message.ts';
import type { Basis, NoticeType, NoticeVia, SendResponse } from '../shared/protocol.ts';
import { rejectionMessage, reviewMessage } from '../shared/review.ts';
import type { Policy } from '../shared/rules.ts';
import { newId, type MemberRow, type Store } from './db.ts';
import { recipientPresence } from './mailbox.ts';
import type { EngineConfig } from './service.ts';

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
type Message = Content & { type: NoticeType; via: NoticeVia | null; basis: Basis | null; visible: string[] };
type Plan = { existing: string } | { to: MemberRow[]; session: string | null };

export function dispatch(ctx: Sender, member: MemberRow, input: SendInput): SendResponse {
  const { store, config } = ctx;
  const { type, summary, claims, via, basis, visible } = core<Message>('message', {
    ...input, action: 'prepare', checks: claimChecks(input.claims),
  });
  const reasons = reviewMessage([summary, ...claims.map(c => `${c.file}#${c.symbol}`)], ctx.policy().allowDomains, visible);
  const { repoId, sessionKey, replyTo, clientId } = input;
  const commit = () => store.transaction(() => {
    const existing = clientId ? store.noticeByClientId(member.id, clientId) : null;
    const since = store.now(-config.sendWindowMs);
    const question = replyTo ? store.notice(replyTo) : undefined;
    const owner = sessionKey ? store.session(sessionKey)?.member_id : null;
    const plan = core<Plan>('message', {
      action: 'plan', repoId, to: input.to, replyTo, session: sessionKey, owner,
      existing: existing && { id: existing.id, repo_id: existing.repo_id },
      ...(!existing && {
        sender: store.member(member.id), members: !replyTo ? store.members() : [],
        question: question && { type: question.type, repo_id: question.repo_id },
        recipient: question && store.isRecipient(question.id, member.id),
        asker: question && store.member(question.sender_member_id),
        rejection: reasons.length ? rejectionMessage(reasons) : '',
        window: config.sendWindowMs, limit: config.sendLimit, memberLimit: config.memberSendLimit,
        bySession: sessionKey ? store.sentSince(member.id, sessionKey, since) : 0,
        withoutSession: !sessionKey || (owner && owner !== member.id) ? store.sentSince(member.id, null, since) : 0,
        byMember: store.sentByMemberSince(member.id, since),
      }),
    });
    if ('existing' in plan) {
      if (!existing || existing.id !== plan.existing) throw new Error('发送计划与事务快照不一致');
      return { notice: existing, created: false };
    }
    const notice = store.insertNotice({
      id: newId('n'), repo_id: repoId, sender_member_id: member.id, sender_session_id: plan.session,
      type, summary, claims, via, basis, to_names: plan.to.map(m => m.name),
      reply_to: replyTo || null, client_id: clientId, created_at: store.now(),
    }, plan.to.map(m => m.id));
    return { notice, created: true };
  });
  let result;
  try { result = commit(); }
  catch (e) {
    if (e instanceof DomainError && e.status === 422) ctx.event('notice_rejected', { from: member.name, type, reasons });
    throw e;
  }
  const { notice, created } = result;
  if (created) ctx.event('notice_sent', { id: notice.id, type, from: member.name, to: notice.to_names, ...(via ? { via } : {}), ...(basis ? { basis } : {}) });
  const presence = recipientPresence(store, notice.id, repoId, store.now(-config.onlineWindowMs));
  return { id: notice.id, recipients: presence.map(m => m.name), presence };
}
