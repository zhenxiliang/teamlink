// SQLite 连接、事务、预编译语句和业务表读写。建表与升级见 schema.ts，收件箱读模型见 mailbox.ts。

import { randomBytes } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Basis, Claim, NoticeType, NoticeVia, Tool } from '../shared/protocol.ts';
import { Schema, INVITE_DAYS, SCHEMA_VERSION, parseList, type MigrationResult } from './schema.ts';

export { INVITE_DAYS, SCHEMA_VERSION, type MigrationResult } from './schema.ts';

const DAY = 24 * 3600_000;
/** 系统消息（比如“你发的消息过期没送到”）的发送人：不是成员，显示成“teamlink 服务器”。 */
export const SYSTEM_SENDER = 'teamlink';

export interface RepoRow {
  id: string;
  url: string;
  created_at: string;
}
export interface MemberRow {
  id: string;
  name: string;
}
export interface DeviceRow {
  id: string;
  member_id: string;
  public_key: string;
}
/** 管理命令列设备时用：带设备名和登记时间。 */
export interface DeviceInfo {
  id: string;
  member_id: string;
  name: string | null;
  created_at: string;
}
export interface InviteRow {
  code: string;
  used_by: string | null;
  /** 过期时间；这一版以前生成的没有。 */
  expires_at: string | null;
  /** 不为空：这个码是给这个成员再加一台设备用的，不是新成员加入用的。 */
  member_id: string | null;
}
// Bounded storage projection: one row per message in the preview, not per recipient.
export interface UndeliveredRow {
  repo_id: string;
  sender_member_id: string;
  sender_name: string;
  type: NoticeType;
  summary: string;
  date: string;
  recipients: number;
  names: string;
  total: number;
}
export interface SessionRow {
  /** 工具:会话号 */
  id: string;
  member_id: string;
  repo_id: string;
  tool: Tool;
  started_at: string;
  last_seen_at: string;
  ended_at: string | null;
}
/** 通知创建后不再变。 */
export interface Notice {
  id: string;
  repo_id: string;
  sender_member_id: string;
  sender_session_id: string | null;
  type: NoticeType;
  summary: string;
  claims: Claim[];
  to_names: string[];
  /** 回答：对应的提问。 */
  reply_to: string | null;
  /** 连接器给每条消息生成的编号：发件箱重发、回复丢失后重试时按它去重。 */
  client_id: string | null;
  created_at: string;
  /** 谁写的：AI 会话里发的，还是本人在终端里写的；旧连接器发的为 null。 */
  via: NoticeVia | null;
  /** 回答的依据（本人确认、查证过、推测）；没写的、不是回答的为 null。 */
  basis?: Basis | null;
}

export interface StoreOptions {
  log?: (line: string) => void;
}

type Row = Record<string, unknown>;

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}

export class Store {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly log: (line: string) => void;
  /** 这次打开时做了迁移的话，迁移的结果。 */
  readonly migration: MigrationResult | null;
  /** 测试里可以替换时钟。 */
  clock: () => number = () => Date.now();

  constructor(path: string, opts: StoreOptions = {}) {
    this.path = path;
    this.log = opts.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.db = new DatabaseSync(path);
    try {
      // busy_timeout 要先设：别的进程（服务器、正在迁移的管理命令）拿着库的时候，后面的语句要等，不能立即报“database is locked”
      this.db.exec('PRAGMA busy_timeout = 3000');
      this.enableWal();
      this.migration = new Schema(this).initialize();
    } catch (e) {
      this.db.close();
      throw e;
    }
    if (this.migration) {
      const m = this.migration;
      this.log(`teamlink：数据库已升级到结构版本 ${SCHEMA_VERSION}，搬过来 ${m.kept} 条通知（还有人没收到的，以及 7 天内的提问），丢掉 ${m.dropped} 条。原库备份在 ${m.backup}，降级回旧版时用它。`);
      if (m.duplicateRepos.length > 0) {
        this.log(`teamlink：这些仓库和更早登记的地址重复，没有搬过来：${m.duplicateRepos.join('、')}。关联到它们的成员要重新运行 teamlink link。`);
      }
    }
  }

  /**
   * 切到 WAL。库还不是 WAL、又有别的进程同时打开时（几个管理命令一起跑），这一句要独占数据库，
   * SQLite 不等 busy_timeout、直接报 database is locked：等一下再试。切成功以后库文件里就记着 WAL，以后不用再切。
   * 从第一次尝试起满 5 秒就不再试、把错误报出去（有的情况下一次尝试自己会等满 busy_timeout，所以按时间算，不按次数算）。
   */
  private enableWal(): void {
    // 用不受系统改时间影响的时钟
    const deadline = performance.now() + 5000;
    for (;;) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL');
        return;
      } catch (e) {
        if (performance.now() >= deadline || !(e instanceof Error) || !e.message.includes('database is locked')) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  }

  private txDepth = 0;

  /** 一组写操作要么全部生效、要么都不生效。BEGIN IMMEDIATE：和同时打开这个库的管理命令互斥。 */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.txDepth--;
    }
  }

  now(offsetMs = 0): string {
    return new Date(this.clock() + offsetMs).toISOString();
  }

  /**
   * 编译好的语句按 SQL 文本留着重复用：每个请求要跑十来句，句句重新编译不划算。
   * SQL 文本都是代码里写死的（参数走占位符），种类有限，不会越攒越多；表结构变了 SQLite 自己会重新编译。
   */
  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  all<T = Row>(sql: string, ...params: unknown[]): T[] {
    return this.statement(sql).all(...(params as never[])) as T[];
  }
  get<T = Row>(sql: string, ...params: unknown[]): T | undefined {
    return this.statement(sql).get(...(params as never[])) as T | undefined;
  }
  /** 返回改动的行数。 */
  run(sql: string, ...params: unknown[]): number {
    return Number(this.statement(sql).run(...(params as never[])).changes);
  }

  // —— 仓库 ——

  addRepo(url: string, id = newId('r')): RepoRow {
    const created_at = this.now();
    this.run('INSERT INTO repos (id, url, created_at) VALUES (?, ?, ?)', id, url, created_at);
    return { id, url, created_at };
  }
  repos(): RepoRow[] {
    return this.all<RepoRow>('SELECT id, url, created_at FROM repos ORDER BY created_at');
  }
  repo(id: string): RepoRow | undefined {
    return this.get<RepoRow>('SELECT id, url, created_at FROM repos WHERE id = ?', id);
  }
  repoByUrl(url: string): RepoRow | undefined {
    return this.get<RepoRow>('SELECT id, url, created_at FROM repos WHERE url = ?', url);
  }

  // —— 邀请码、成员、设备 ——

  /** 生成邀请码，days 天内有效。给了 memberId：这个码只能用来给这个成员再加一台设备。 */
  createInvite(opts: { days?: number; memberId?: string } = {}): string {
    const code = randomBytes(6).toString('hex');
    this.run(
      'INSERT INTO invites (code, created_at, expires_at, member_id) VALUES (?, ?, ?, ?)',
      code,
      this.now(),
      this.now((opts.days ?? INVITE_DAYS) * DAY),
      opts.memberId ?? null,
    );
    return code;
  }
  invite(code: string): InviteRow | undefined {
    return this.get<InviteRow>('SELECT code, used_by, expires_at, member_id FROM invites WHERE code = ?', code);
  }
  /** 用掉一个邀请码；没有这个码、已经用过或者过期了时返回 false。 */
  useInvite(code: string, memberId: string): boolean {
    return this.run('UPDATE invites SET used_by = ? WHERE code = ? AND used_by IS NULL AND (expires_at IS NULL OR expires_at > ?)', memberId, code, this.now()) === 1;
  }

  addMember(name: string): MemberRow {
    const id = newId('m');
    this.run('INSERT INTO members (id, name, created_at) VALUES (?, ?, ?)', id, name, this.now());
    return { id, name };
  }
  members(): MemberRow[] {
    return this.all<MemberRow>('SELECT id, name FROM members ORDER BY name');
  }
  member(id: string): MemberRow | undefined {
    return this.get<MemberRow>('SELECT id, name FROM members WHERE id = ?', id);
  }
  memberByName(name: string): MemberRow | undefined {
    return this.get<MemberRow>('SELECT id, name FROM members WHERE name = ?', name);
  }

  addDevice(memberId: string, publicKey: string, name: string | null): DeviceRow {
    const id = newId('d');
    this.run('INSERT INTO devices (id, member_id, public_key, name, created_at) VALUES (?, ?, ?, ?, ?)', id, memberId, publicKey, name, this.now());
    return { id, member_id: memberId, public_key: publicKey };
  }
  device(id: string): DeviceRow | undefined {
    return this.get<DeviceRow>('SELECT id, member_id, public_key FROM devices WHERE id = ?', id);
  }
  /** 全部设备，按登记时间。 */
  devices(): DeviceInfo[] {
    return this.all<DeviceInfo>('SELECT id, member_id, name, created_at FROM devices ORDER BY created_at, rowid');
  }
  deviceCount(id: string): number {
    return this.get<{ n: number }>('SELECT count(*) AS n FROM devices WHERE member_id = ?', id)!.n;
  }
  deviceInfo(id: string): DeviceInfo | undefined {
    return this.get<DeviceInfo>('SELECT id, member_id, name, created_at FROM devices WHERE id = ?', id);
  }
  /** 吊销设备：删掉它的公钥，这台设备的请求从此验不过签名。返回删了几台（0 或 1）。 */
  removeDevice(id: string): number {
    return this.run('DELETE FROM devices WHERE id = ?', id);
  }
  renameMember(id: string, name: string): void {
    this.run('UPDATE members SET name = ? WHERE id = ?', name, id);
  }
  /**
   * 移出成员（调用方放进事务）：设备、会话、收件记录、给他加设备的邀请码一起删；他发出去还没送到的不再送。
   * 他发过的通知本身留到过期清理：别人对他提问的回答、已经送到的消息还指向它们。
   */
  removeMember(id: string): void {
    this.run('DELETE FROM recipients WHERE member_id = ?', id);
    this.run('DELETE FROM recipients WHERE acked_at IS NULL AND notice_id IN (SELECT id FROM notices WHERE sender_member_id = ?)', id);
    this.run('DELETE FROM devices WHERE member_id = ?', id);
    this.run('DELETE FROM sessions WHERE member_id = ?', id);
    this.run('DELETE FROM invites WHERE member_id = ? AND used_by IS NULL', id);
    this.run('DELETE FROM members WHERE id = ?', id);
  }

  // —— 会话 ——

  session(id: string): SessionRow | undefined {
    return this.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', id);
  }

  /** 新建会话；同一个会话号换了仓库时从头算。 */
  startSession(id: string, memberId: string, repoId: string, tool: Tool): void {
    const now = this.now();
    this.run(
      `INSERT INTO sessions (id, member_id, repo_id, tool, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET repo_id = excluded.repo_id, tool = excluded.tool, started_at = excluded.started_at,
         last_seen_at = excluded.last_seen_at, ended_at = NULL`,
      id,
      memberId,
      repoId,
      tool,
      now,
      now,
    );
  }
  /** 有活动：更新最近活动时间；结束过的会话（比如 resume）重新算在线。 */
  touchSession(id: string): void {
    this.run('UPDATE sessions SET last_seen_at = ?, ended_at = NULL WHERE id = ?', this.now(), id);
  }
  endSession(id: string): void {
    this.run('UPDATE sessions SET ended_at = ? WHERE id = ?', this.now(), id);
  }
  /** 某个仓库里 sinceIso 之后有过活动的会话，带成员名，最近活动的在前。 */
  recentSessions(repoId: string, sinceIso: string): (SessionRow & { name: string })[] {
    return this.all<SessionRow & { name: string }>(
      'SELECT s.*, m.name AS name FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.repo_id = ? AND s.last_seen_at >= ? ORDER BY s.last_seen_at DESC',
      repoId,
      sinceIso,
    );
  }

  // —— 通知和收件人 ——

  private decodeNotice(row: Row): Notice {
    return {
      ...(row as unknown as Notice),
      claims: parseList(row.claims) as Claim[],
      to_names: parseList(row.to_names).filter((x): x is string => typeof x === 'string'),
    };
  }

  /** 写入通知和它的收件人（调用方负责放进事务）。 */
  insertNotice(n: Notice, recipientIds: string[]): Notice {
    this.run(
      'INSERT INTO notices (id, repo_id, sender_member_id, sender_session_id, type, summary, claims, to_names, reply_to, client_id, created_at, via, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      n.id,
      n.repo_id,
      n.sender_member_id,
      n.sender_session_id,
      n.type,
      n.summary,
      JSON.stringify(n.claims),
      JSON.stringify(n.to_names),
      n.reply_to,
      n.client_id,
      n.created_at,
      n.via,
      n.basis ?? null,
    );
    for (const m of recipientIds) this.run('INSERT OR IGNORE INTO recipients (notice_id, member_id) VALUES (?, ?)', n.id, m);
    return n;
  }

  notice(id: string): Notice | undefined {
    const row = this.get('SELECT * FROM notices WHERE id = ?', id);
    return row ? this.decodeNotice(row) : undefined;
  }
  noticeByClientId(memberId: string, clientId: string): Notice | undefined {
    const row = this.get('SELECT * FROM notices WHERE sender_member_id = ? AND client_id = ?', memberId, clientId);
    return row ? this.decodeNotice(row) : undefined;
  }
  isRecipient(noticeId: string, memberId: string): boolean {
    return this.get('SELECT 1 AS x FROM recipients WHERE notice_id = ? AND member_id = ?', noticeId, memberId) !== undefined;
  }

  /** 交给了某个会话：记下时间、会话，次数加一。confirmed：同时算确认送到（只给不会回确认的旧连接器用）。 */
  handOut(noticeId: string, memberId: string, sessionId: string, confirmed: boolean): void {
    const now = this.now();
    this.run(
      'UPDATE recipients SET delivered_at = ?, delivered_session = ?, attempts = attempts + 1, acked_at = ? WHERE notice_id = ? AND member_id = ? AND acked_at IS NULL',
      now,
      sessionId,
      confirmed ? now : null,
      noticeId,
      memberId,
    );
  }

  /** 连接器确认这条已经输出给 AI 了。只认交出去过的；返回这次确认了几条（0 或 1）。 */
  ack(noticeId: string, memberId: string): number {
    return this.run('UPDATE recipients SET acked_at = ? WHERE notice_id = ? AND member_id = ? AND delivered_at IS NOT NULL AND acked_at IS NULL', this.now(), noticeId, memberId);
  }

  /**
   * 还没确认送到的收件记录（where 是对 n、r 的条件），带收件人的名字，按创建时间。
   * 只看发送人还在的：系统消息、已经移出的成员发的，没有人可以告诉。
   */
  undelivered(scope: 'member' | 'expired', key: string): UndeliveredRow[] {
    const where = scope === 'member' ? 'r.member_id = ?' : 'n.created_at < ?';
    // Count all messages, limit each preview to five and each name list to
    // three. Join the bodies only after the limits so fan-out cannot copy
    // thousands of identical strings into JavaScript.
    return this.all<UndeliveredRow>(
      `WITH pending AS (
         SELECT n.rowid AS ord, n.repo_id, n.sender_member_id, n.created_at, m.name,
                row_number() OVER (PARTITION BY n.rowid ORDER BY r.rowid) AS slot
         FROM recipients r JOIN notices n ON n.id = r.notice_id JOIN members m ON m.id = r.member_id
         WHERE r.acked_at IS NULL AND ${where}
       ), grouped AS (
         SELECT ord, repo_id, sender_member_id, created_at, count(*) AS recipients,
                json_group_array(name ORDER BY slot) FILTER (WHERE slot <= 3) AS names
         FROM pending GROUP BY ord
       ), preview AS (
         SELECT *, count(*) OVER owner AS total,
                   row_number() OVER (owner ORDER BY created_at, ord) AS position
         FROM grouped WINDOW owner AS (PARTITION BY sender_member_id, repo_id)
       )
       SELECT p.repo_id, p.sender_member_id, m.name AS sender_name, p.total, p.names, p.recipients,
              substr(p.created_at, 1, 10) AS date, n.type, n.summary
       FROM preview p JOIN notices n ON n.rowid = p.ord JOIN members m ON m.id = p.sender_member_id
       WHERE p.position <= 5 ORDER BY p.sender_member_id, p.repo_id, p.position`, key,
    );
  }

  /** 整库写到 target（目标文件不能已经存在）：一份一致的快照，写的过程中服务器照常读写。不能在事务里调。 */
  backupTo(target: string): void {
    this.db.prepare('VACUUM INTO ?').run(target);
  }

  /** 发送限流用：某个会话（没有会话时按成员）sinceIso 之后发了几条。 */
  sentSince(memberId: string, sessionId: string | null, sinceIso: string): number {
    const row = sessionId
      ? this.get<{ c: number }>('SELECT COUNT(*) AS c FROM notices WHERE sender_session_id = ? AND created_at >= ?', sessionId, sinceIso)
      : this.get<{ c: number }>('SELECT COUNT(*) AS c FROM notices WHERE sender_member_id = ? AND sender_session_id IS NULL AND created_at >= ?', memberId, sinceIso);
    return row?.c ?? 0;
  }

  /** 发送限流用：某个成员（不分会话）sinceIso 之后发了几条。 */
  sentByMemberSince(memberId: string, sinceIso: string): number {
    return this.get<{ c: number }>('SELECT COUNT(*) AS c FROM notices WHERE sender_member_id = ? AND created_at >= ?', memberId, sinceIso)?.c ?? 0;
  }
}
