// 送达规则不写数据库。按队列元数据做选择，再让渲染器按需取正文。
// 调用方在同一个事务中收确认、调用这里、只把 sent 里的通知记成已交出。

import type { NoticeItem } from '../shared/protocol.ts';
import { renderBatch, type BatchInput, type RenderItem } from '../shared/render.ts';
import { SYSTEM_SENDER } from './db.ts';
import type { Mailbox, MessageRow, QueueEntry } from './mailbox.ts';

/** --wait 拿走但没确认的回答，任何会话都可以在超时后接手。 */
export const WAIT_SESSION = 'cli';
/** 默认 10 秒、1 分钟、10 分钟、1 小时，以后每 6 小时。 */
const BACKOFF = [1, 6, 60, 360, 2160];
const PAGE_SIZE = 16;

export function toItem(n: MessageRow): RenderItem {
  return {
    id: n.id,
    type: n.type,
    sender: n.sender_member_id === SYSTEM_SENDER ? 'teamlink 服务器' : (n.sender_name ?? '已移出团队的成员'),
    summary: n.summary,
    claims: n.claims,
    replyTo: n.reply_to ? { id: n.reply_to, question: n.question ?? '' } : null,
    via: n.via,
    basis: n.basis ?? null,
  };
}

export function toNoticeItem(n: MessageRow): NoticeItem {
  const r = toItem(n);
  return { id: r.id, type: r.type, sender: r.sender, via: r.via ?? null, basis: r.basis ?? null, summary: r.summary, replyTo: r.replyTo ?? null, createdAt: n.created_at };
}

interface Selection {
  now: number;
  sessionKey: string;
  resendAfterMs: number;
  isLive: (session: string) => boolean;
}

/** 在队列顺序上保留会话归属、同发送人先后关系和退避。这里算出完整的可送条数，不能先 LIMIT 再过滤。 */
export function selectDelivery(queue: Iterable<QueueEntry>, { now, sessionKey, resendAfterMs, isLive }: Selection): string[] {
  const ids: string[] = [];
  const inFlight = new Set<string>();
  const deferred = new Map<string, string[]>();
  for (const n of queue) {
    const from = n.sender_member_id;
    if (n.delivered_at !== null) {
      if (n.delivered_session !== sessionKey && n.delivered_session !== WAIT_SESSION) {
        if (!n.delivered_session || !isLive(n.delivered_session)) ids.push(n.id);
        continue;
      }
      const waited = now - Date.parse(n.delivered_at);
      const delay = resendAfterMs * BACKOFF[Math.min(Math.max(n.attempts, 1), BACKOFF.length) - 1];
      if (waited >= delay) ids.push(n.id);
      else if (waited < resendAfterMs) inFlight.add(from);
      else {
        const held = deferred.get(from);
        if (held) held.push(n.id);
        else deferred.set(from, [n.id]);
      }
      continue;
    }
    // 回答先给提问的会话。上一批还可能在路上时，不让同一发送人的新内容抢在前面。
    if (n.asker_session && n.asker_session !== sessionKey && isLive(n.asker_session)) continue;
    if (inFlight.has(from)) continue;
    // 已经过了第一轮等待、但还在退避的原文，和这条新消息一起重发。
    const held = deferred.get(from);
    if (held) {
      for (const id of held) ids.push(id);
      deferred.delete(from);
    }
    ids.push(n.id);
  }
  return ids;
}

/** 只有首次遇到别的会话时才读一次在线名单；读到放不下的第一条就停止取下一页。 */
export function renderDelivery(
  mailbox: Mailbox,
  sessionKey: string,
  since: string,
  resendAfterMs: number,
  options: Omit<BatchInput, 'items'>,
) {
  let live: Set<string> | undefined;
  const ids = selectDelivery(mailbox.queue(), {
    now: options.now, sessionKey, resendAfterMs,
    isLive: (key) => (live ??= mailbox.liveSessions(since)).has(key),
  });
  const rows: MessageRow[] = [];
  const batch = renderBatch({
    ...options,
    items: {
      length: ids.length,
      at(index) {
        if (index === rows.length) rows.push(...mailbox.page(ids.slice(index, index + PAGE_SIZE)));
        return toItem(rows[index]);
      },
    },
  });
  return { batch, sent: rows.slice(0, batch.included) };
}
