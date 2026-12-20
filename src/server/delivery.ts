// 数据库读写端口。所有索引都指向同一成员、仓库和事务，内核不能自行传入 SQL 或指定其他收件人。
import { core } from '../runtime/bridge.ts';
import { MAX_ACKS, type DeliveryResponse, type InboxResponse, type NoticeItem, type TakeAnswersResponse } from '../shared/protocol.ts';
import { batchOptions } from '../shared/render.ts';
import { SYSTEM_SENDER, type Store, type MemberRow } from './db.ts';
import type { DeliverInput } from './engine.ts';
import { Mailbox, recipientPresence, type MessageRow } from './mailbox.ts';
import type { EngineConfig } from './service.ts';

const WEEK = 7 * 86_400_000;
const WAIT_SESSION = 'cli';
type Plan = { response: DeliveryResponse; resent: string[] };
type Receiver = { store: Store; config: EngineConfig; event(kind: string, data: Record<string, unknown>): void };

export function confirm(store: Store, member: MemberRow, acks?: string[]) {
  for (const id of (acks ?? []).slice(0, MAX_ACKS)) store.ack(id, member.id);
}

export function deliver(ctx: Receiver, member: MemberRow, p: DeliverInput) {
  const { store, config } = ctx;
  const key = `${p.tool}:${p.sessionId}`;
  const box = new Mailbox(store, member.id, p.repoId);
  const { response, resent } = store.transaction(() => {
    const now = store.clock();
    let opened = false;
    const ids: string[] = [];
    let total = 0;
    let simple = false;
    const pages: string[] = [];
    const plan = core<Plan>('delivery', {
      action: 'deliver', session: store.session(key), member, key, repoId: p.repoId, kind: p.kind,
      since: now - config.onlineWindowMs, delay: config.resendAfterMs,
      options: batchOptions({ now, basisHints: p.basisHints, budgetBytes: config.budgetBytes }),
    }, (effect, input) => {
      if (effect === 'open' && !opened) {
        opened = true;
        if (input.fresh) store.startSession(key, member.id, p.repoId, p.tool);
        else store.touchSession(key);
        confirm(store, member, p.acks);
        const names = store.members().map(m => m.name);
        const recent = input.start ? store.recentSessions(p.repoId, store.now(-WEEK))
          .map(s => ({ ...s, lastSeenMs: Date.parse(s.last_seen_at) })) : [];
        const count = box.simpleCount();
        if (count !== null) {
          simple = true;
          total = count;
          return { names, recent, count };
        }
        // Compact, request-local references: a plain row is one sender ordinal.
        // An exceptional row adds [age, attempts, owner, target]. Never repeat
        // a long session ID or a sender ID for every item in a backlog.
        const refs = new Map<string, number>();
        function ref(id: string | null) {
          if (!id) return null;
          if (!refs.has(id)) refs.set(id, refs.size);
          return refs.get(id)!;
        }
        const queue = box.queue().map(n => {
          ids.push(n.id);
          const from = ref(n.sender_member_id);
          if (n.delivered_at === null && !n.asker_session) return from;
          return [from, n.delivered_at ? now - Date.parse(n.delivered_at) : null,
            n.attempts, ref(n.delivered_session), ref(n.asker_session)];
        });
        total = queue.length;
        const live = [...box.liveSessions(store.now(-config.onlineWindowMs))].map(ref);
        return { names, recent, queue, live, here: ref(key), cli: ref(WAIT_SESSION) };
      }
      if (effect === 'page' && opened && Array.isArray(input) && input.length > 0 && input.length <= 16 &&
          input.every(i => Number.isSafeInteger(i) && i >= 0 && i < total)) {
        const last = Math.max(...input);
        if (simple && last >= ids.length) ids.push(...box.prefix(ids.length, Math.max(128, last + 1 - ids.length)));
        const wanted = input.map(i => ids[i]);
        const rows = box.page(wanted);
        pages.push(...wanted);
        return rows;
      }
      throw new Error('无效的送达读取请求');
    });
    const received = plan.response.ids;
    if (!opened || received.length > pages.length || received.some((id, i) => id !== pages[i])) throw new Error('送达清单和正文不一致');
    // 只有回复中包含的 ID 才能标记为交出；旧连接器没有 acks 字段，沿用交出即确认的语义。
    for (const id of received) store.handOut(id, member.id, key, p.acks === undefined);
    return plan;
  });
  if (resent.length) ctx.event('notice_resent', { to: member.name, session: key, ids: resent });
  return response;
}

const unlimited = (store: Store, basisHints?: boolean) => batchOptions({ now: store.clock(), budgetBytes: Infinity, basisHints });

export function takeAnswers(ctx: Receiver, member: MemberRow, repoId: string, id: string, basisHints?: boolean): TakeAnswersResponse {
  const { store, config } = ctx;
  return store.transaction(() => {
    const q = store.notice(id);
    const rows = new Mailbox(store, member.id, repoId).answers(id, WAIT_SESSION);
    const result = core<TakeAnswersResponse>('delivery', {
      action: 'answers', repoId, memberId: member.id, id, options: unlimited(store, basisHints),
      question: q && { type: q.type, repo_id: q.repo_id, sender_member_id: q.sender_member_id }, answers: rows,
      asked: recipientPresence(store, id, repoId, store.now(-config.onlineWindowMs)),
    });
    if (result.ids.length !== rows.length || rows.some((n, i) => n.id !== result.ids[i])) throw new Error('回答清单和正文不一致');
    for (const n of rows) store.handOut(n.id, member.id, WAIT_SESSION, false);
    return result;
  });
}

export function lookup(store: Store, member: MemberRow, repoId: string, id: string): NoticeItem {
  const n = store.notice(id);
  return core('delivery', {
    action: 'lookup', id, repoId, memberId: member.id,
    row: n && { ...n, sender_name: store.member(n.sender_member_id)?.name, question: n.reply_to ? store.notice(n.reply_to)?.summary : null },
    recipient: n && store.isRecipient(n.id, member.id),
    latest: n?.type === 'question' ? new Mailbox(store, member.id, repoId).latestAnswer(n.id) : null,
  });
}

export function inbox(store: Store, member: MemberRow, repoId: string, all: boolean, basisHints: boolean): InboxResponse {
  const rows = new Mailbox(store, member.id, repoId).inbox(all ? store.now(-WEEK) : null);
  const options = unlimited(store, basisHints);
  if (rows.length < 64) return core('delivery', { action: 'inbox', rows, all, options });
  return projectInbox(rows, options);
}

// 长文本不来回拷贝：在本地把纯文本绑定到 Rattle 给出的格式。仅允许无需规整的值；
// 有控制符、尖括号、回复、声明等的行，仍交同一个 Rattle 渲染器逐条处理。
const NEEDS_NORMALIZATION = /[<\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u;
const flat = (row: MessageRow) => row.sender_member_id !== SYSTEM_SENDER && row.sender_name !== null &&
  !row.reply_to && !row.claims.length && !NEEDS_NORMALIZATION.test(row.id) &&
  !NEEDS_NORMALIZATION.test(row.sender_name) && !NEEDS_NORMALIZATION.test(row.summary);

interface Layout { head: string; foot: string; patterns: string[] }
export function projectInbox(rows: MessageRow[], options: ReturnType<typeof batchOptions>): InboxResponse {
  const styles: Pick<MessageRow, 'type' | 'via' | 'basis'>[] = [];
  const index = new Map<string, number>();
  const full: [number, MessageRow][] = [];
  const styleIds = rows.map((row, i) => {
    if (!flat(row)) {
      full.push([i + 1, row]);
      return -1;
    }
    const { type, via, basis } = row;
    const key = `${type}:${via}:${basis}`;
    if (!index.has(key)) index.set(key, styles.push({ type, via, basis }) - 1);
    return index.get(key)!;
  });
  const { head, foot, patterns } = core<Layout>('delivery', { action: 'layout', options, styles });
  const lines = new Array<string>(rows.length);
  const fragments = patterns.map(pattern => pattern.split(/(\{(?:index|id|summary|sender)\})/));
  for (let i = 0; i < rows.length; i++) {
    const k = styleIds[i];
    if (k === -1) continue;
    const r = rows[i];
    let text = '';
    for (const part of fragments[k]) {
      switch (part) {
        case '{index}': text += i + 1; break;
        case '{sender}': text += r.sender_name; break;
        case '{summary}': text += r.summary; break;
        case '{id}': text += r.id; break;
        default: text += part;
      }
    }
    lines[i] = text;
  }
  for (let i = 0; i < full.length; i += 128) {
    const entries = full.slice(i, i + 128);
    const rendered = core<string[]>('delivery', { action: 'lines', entries, hints: options.hints });
    if (rendered.length !== entries.length) throw new Error('收件箱正文不完整');
    entries.forEach(([n], j) => { lines[n - 1] = rendered[j]; });
  }
  return { text: head + '\n' + lines.join('\n') + foot, count: rows.length };
}
