// 每个读模型只属于一个收件人、一个仓库。送达时先看排队所需的字段，确定顺序后再按页取正文。
// 不保存跨请求的缓存：确认、改名、下线、重发都以当前事务里的快照为准。

import type { Claim, Presence } from '../shared/protocol.ts';
import type { Notice, Store } from './db.ts';
import { parseList } from './schema.ts';

export interface QueueEntry {
  id: string;
  sender_member_id: string;
  asker_session: string | null;
  delivered_at: string | null;
  delivered_session: string | null;
  attempts: number;
}

/** 只保留渲染、存档和重发日志需要的字段，不解析整份收件人名单。 */
export type MessageRow = Pick<Notice, 'id' | 'sender_member_id' | 'type' | 'summary' | 'claims' | 'reply_to' | 'created_at' | 'via' | 'basis'> & {
  sender_name: string | null;
  question: string | null;
  attempts: number;
};

const PRIORITY = "CASE n.type WHEN 'question' THEN 0 WHEN 'answer' THEN 1 ELSE 2 END, n.created_at, n.rowid";
const FIELDS = `n.id, n.sender_member_id, n.type, n.summary, n.claims, n.reply_to, n.created_at, n.via, n.basis,
                m.name AS sender_name, q.summary AS question, r.attempts`;
const DETAILS = `LEFT JOIN members m ON m.id = n.sender_member_id
                 LEFT JOIN notices q ON q.id = n.reply_to`;
const RECEIVED = `SELECT ${FIELDS} FROM recipients r JOIN notices n ON n.id = r.notice_id ${DETAILS}
                  WHERE r.member_id = ? AND n.repo_id = ?`;

export class Mailbox {
  private readonly store: Store;
  private readonly memberId: string;
  private readonly repoId: string;

  constructor(store: Store, memberId: string, repoId: string) {
    this.store = store;
    this.memberId = memberId;
    this.repoId = repoId;
  }

  /** 没有已交出或需保留给提问会话的消息时，队列的每条记录都可送。
   * 只传计数和实际要读的前缀；有例外才交给 Rattle 逐条决定重发顺序。 */
  simpleCount(): number | null {
    const row = this.store.get<{ n: number; special: number | null }>(
      `SELECT count(*) AS n, max(r.delivered_at IS NOT NULL OR n.type='answer') AS special
       FROM recipients r JOIN notices n ON n.id = r.notice_id
       WHERE r.member_id=? AND n.repo_id=? AND r.acked_at IS NULL`, this.memberId, this.repoId,
    );
    return row && !row.special ? row.n : null;
  }

  prefix(offset: number, limit: number) {
    return this.store.all<{ id: string }>(
      `SELECT n.id FROM recipients r JOIN notices n ON n.id=r.notice_id
       WHERE r.member_id=? AND n.repo_id=? AND r.acked_at IS NULL ORDER BY ${PRIORITY} LIMIT ? OFFSET ?`,
      this.memberId, this.repoId, limit, offset,
    ).map(n => n.id);
  }

  /** 包括已经交出但还没确认的。普通消息不必关联提问或发送人。 */
  queue(): QueueEntry[] {
    return this.store.all<QueueEntry>(
      `SELECT n.id, n.sender_member_id, r.delivered_at, r.delivered_session, r.attempts,
          CASE WHEN n.type = 'answer' THEN (SELECT sender_session_id FROM notices WHERE id = n.reply_to) END AS asker_session
       FROM recipients r JOIN notices n ON n.id = r.notice_id
       WHERE r.member_id = ? AND n.repo_id = ? AND r.acked_at IS NULL ORDER BY ${PRIORITY}`,
      this.memberId, this.repoId,
    );
  }

  liveSessions(since: string): Set<string> {
    return new Set(this.store.all<{ id: string }>(
      'SELECT id FROM sessions WHERE member_id = ? AND repo_id = ? AND ended_at IS NULL AND last_seen_at >= ?',
      this.memberId, this.repoId, since,
    ).map((s) => s.id));
  }

  private read(sql: string, ...params: string[]): MessageRow[] {
    const rows = this.store.all<Omit<MessageRow, 'claims'> & { claims: string }>(sql, ...params);
    return rows.map((row) => ({ ...row, claims: parseList(row.claims) as Claim[] }));
  }

  /** json_each 的 key 就是本批的位置。先按这几个 ID 查主键，不把积压的每条正文都读进来。 */
  page(ids: string[]): MessageRow[] {
    const rows = this.read(
      `SELECT ${FIELDS} FROM json_each(?) page
       CROSS JOIN notices n ON n.id = page.value
       JOIN recipients r ON r.notice_id = n.id ${DETAILS}
       WHERE r.member_id = ? AND n.repo_id = ? AND r.acked_at IS NULL ORDER BY page.key`,
      JSON.stringify(ids), this.memberId, this.repoId,
    );
    if (rows.length !== ids.length) throw new Error('送达队列与消息正文不一致');
    return rows;
  }

  /** 由 notices_reply 定位这一条提问的回答。已经交给 hook 的部分归 hook 确认。 */
  answers(question: string, waitSession: string): MessageRow[] {
    return this.read(
      `${RECEIVED} AND n.type = 'answer' AND n.reply_to = ? AND r.acked_at IS NULL
       AND (r.delivered_at IS NULL OR r.delivered_session = ?) ORDER BY n.created_at, n.rowid`,
      this.memberId, this.repoId, question, waitSession,
    );
  }

  inbox(since: string | null): MessageRow[] {
    if (since !== null) return this.read(`${RECEIVED} AND n.created_at >= ? ORDER BY n.created_at, n.rowid`, this.memberId, this.repoId, since);
    return this.read(`${RECEIVED} AND r.acked_at IS NULL AND r.delivered_at IS NULL ORDER BY ${PRIORITY}`, this.memberId, this.repoId);
  }

  /** 只查自己收到的最新回答。和队列一样用 rowid 打破同一毫秒的并列。 */
  latestAnswer(question: string): MessageRow | undefined {
    return this.read(
      `${RECEIVED} AND n.type = 'answer' AND n.reply_to = ? ORDER BY n.created_at DESC, n.rowid DESC LIMIT 1`,
      this.memberId, this.repoId, question,
    )[0];
  }
}

/** 一次取回所有收件人及各自的在线状态，保留点名顺序。 */
export function recipientPresence(store: Store, id: string, repoId: string, since: string): Presence[] {
  const rows = store.all<{ name: string; online: number | null; lastSeenAt: string | null }>(
    `SELECT m.name, MAX(s.ended_at IS NULL AND s.last_seen_at >= ?) AS online, MAX(s.last_seen_at) AS lastSeenAt
     FROM recipients r JOIN members m ON m.id = r.member_id
     LEFT JOIN sessions s ON s.member_id = r.member_id AND s.repo_id = ?
     WHERE r.notice_id = ? GROUP BY r.rowid ORDER BY r.rowid`,
    since, repoId, id,
  );
  return rows.map(({ name, online, lastSeenAt }) => ({ name, online: online === 1, lastSeenAt }));
}
