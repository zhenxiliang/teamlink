// 数据存储：Node 自带的 SQLite，零安装。结构版本记在 PRAGMA user_version：最早的旧库是 0，上一版是 2，现在的结构是 3。
// 打开库时先迁移、再建表；迁移失败就回滚、报错，不带着旧结构继续跑。
// 2 → 3 只加列（送达确认 acked_at、交出次数 attempts、消息来源 via），原地做，不用备份。

import { existsSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Claim } from '../shared/protocol.ts';
import { claimError, MAX_CLAIMS, MAX_SUMMARY_CHARS } from '../shared/protocol.ts';
import type { Notice, Store } from './db.ts';

export const SCHEMA_VERSION = 3;

/** members、devices、invites 沿用旧表（git_email、handle 这些可空列留着不用）。 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, git_email TEXT, handle TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, member_id TEXT NOT NULL, public_key TEXT NOT NULL, name TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_at TEXT NOT NULL, used_by TEXT, expires_at TEXT, member_id TEXT);
CREATE TABLE IF NOT EXISTS repos (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, member_id TEXT NOT NULL, repo_id TEXT NOT NULL, tool TEXT NOT NULL,
  started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT
);
CREATE INDEX IF NOT EXISTS sessions_repo_seen ON sessions(repo_id, last_seen_at);
CREATE INDEX IF NOT EXISTS sessions_member ON sessions(member_id, repo_id);
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, sender_member_id TEXT NOT NULL, sender_session_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('message', 'question', 'answer')), summary TEXT NOT NULL,
  claims TEXT NOT NULL DEFAULT '[]', to_names TEXT NOT NULL DEFAULT '[]', reply_to TEXT, client_id TEXT,
  created_at TEXT NOT NULL, via TEXT, basis TEXT,
  UNIQUE (sender_member_id, client_id)
);
CREATE INDEX IF NOT EXISTS notices_session ON notices(sender_session_id, created_at);
CREATE INDEX IF NOT EXISTS notices_created ON notices(created_at);
CREATE INDEX IF NOT EXISTS notices_sender ON notices(sender_member_id, created_at);
CREATE INDEX IF NOT EXISTS notices_reply ON notices(reply_to, created_at) WHERE type = 'answer';
CREATE TABLE IF NOT EXISTS recipients (
  notice_id TEXT NOT NULL, member_id TEXT NOT NULL, delivered_at TEXT, delivered_session TEXT,
  acked_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (notice_id, member_id)
);
CREATE INDEX IF NOT EXISTS recipients_member ON recipients(member_id, delivered_at);
CREATE INDEX IF NOT EXISTS recipients_unacked ON recipients(member_id, acked_at);
`;

/** 升级时整个删掉的旧表（git 分析、告警、审计、订阅、活动记录，以及要换结构的会话和通知）。 */
const OLD_TABLES = ['activity', 'alerts', 'audit', 'subscriptions', 'branch_heads', 'sessions', 'notices', 'recipients'];
/** 旧库里只要有其中一张表，就是要迁移的旧结构。 */
const OLD_MARKERS = ['members', 'repos', 'notices'];
const DAY = 24 * 3600_000;
/** 邀请码默认几天内有效。 */
export const INVITE_DAYS = 7;

export interface MigrationResult {
  backup: string;
  /** 搬过来的通知（7 天内、还有人没收到的，以及 7 天内的提问）。 */
  kept: number;
  dropped: number;
  /** 地址重复、没搬过来的仓库 ID。 */
  duplicateRepos: string[];
}

/** 升级前备份失败：库还没动过，原样报出去，不再套一层“升级失败、已回滚”。 */
class BackupError extends Error {}

/** 旧库迁移和正常读取对 JSON 数组列采用相同的容错规则。 */
export function parseList(v: unknown): unknown[] {
  if (typeof v !== 'string') return [];
  try {
    const x = JSON.parse(v) as unknown;
    return Array.isArray(x) ? x : [];
  } catch {
    return [];
  }
}

export class Schema {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  initialize(): MigrationResult | null {
    const migration = this.prepare();
    this.addColumns();
    return migration;
  }

  private userVersion(): number {
    return this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0;
  }

  private columns(table: string): Set<string> {
    return new Set(this.store.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name));
  }

  private hasOldTables(): boolean {
    return this.store.all('SELECT name FROM sqlite_master WHERE type = ? AND name IN (?, ?, ?)', 'table', ...OLD_MARKERS).length > 0;
  }

  /**
   * 后来加的可空列（邀请码的过期时间、给哪个成员加设备，回答的依据 basis）：只加列，结构版本不变，
   * 上一版的服务器照样能打开这个库（降级不受影响，它不读也不写 basis）。
   * 没有过期时间、还没用的邀请码（这一版以前生成的）从现在起算 INVITE_DAYS 天。
   */
  private addColumns(): void {
    const columns = this.columns('invites');
    const missing = (['expires_at', 'member_id'] as const).filter((c) => !columns.has(c));
    const noBasis = !this.columns('notices').has('basis');
    const expires = this.store.now(INVITE_DAYS * DAY);
    if (missing.length === 0 && !noBasis) {
      // 多数时候没有要补的：先只读地看一眼，不拿写锁
      if (!this.store.get('SELECT 1 AS x FROM invites WHERE expires_at IS NULL AND used_by IS NULL LIMIT 1')) return;
    }
    this.store.transaction(() => {
      const have = this.columns('invites');
      for (const c of missing) if (!have.has(c)) this.store.db.exec(`ALTER TABLE invites ADD COLUMN ${c} TEXT`);
      // 几个进程同时打开时，拿到写锁以后再看一次：别人可能刚加过
      if (!this.columns('notices').has('basis')) this.store.db.exec('ALTER TABLE notices ADD COLUMN basis TEXT');
      this.store.run('UPDATE invites SET expires_at = ? WHERE expires_at IS NULL AND used_by IS NULL', expires);
    });
  }

  /** 先迁移、再建表。返回迁移结果；新库或已经是新结构时返回 null。 */
  private prepare(): MigrationResult | null {
    const version = this.userVersion();
    if (version === SCHEMA_VERSION) {
      this.store.db.exec(SCHEMA);
      this.adoptOldDeliveries();
      return null;
    }
    if (version === 2) {
      this.upgradeFromV2();
      return null;
    }
    if (version !== 0) throw new Error(`数据库的结构版本是 ${version}，这个版本的服务器只认 0、2 和 ${SCHEMA_VERSION}；请换用对应版本的服务器`);
    // 先拿写锁再读一次版本：服务器和管理命令同时打开旧库时，只有拿到锁的那个去备份和迁移，其余的等它做完、直接用新结构。
    // 以前是拿锁之前就备份，几个进程会各备份一份，还会同时写同一个备份文件，后到的报“备份失败”退出
    this.store.db.exec('PRAGMA busy_timeout = 30000');
    let backup = '';
    try {
      return this.store.transaction(() => {
        if (this.userVersion() === SCHEMA_VERSION) return null;
        if (!this.hasOldTables()) {
          this.store.db.exec(SCHEMA);
          this.store.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
          return null;
        }
        backup = this.store.path === ':memory:' ? '' : this.backup();
        const result = this.migrateFromV0();
        this.store.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        return backup ? { ...result, backup } : null;
      });
    } catch (e) {
      if (e instanceof BackupError) throw e;
      // 已回滚，库没变，这次的备份没用了：删掉。否则 run.sh 每 3 秒重启一次，每次多一份整库副本，能把磁盘写满
      if (backup) rmSync(backup, { force: true });
      throw new Error(`数据库升级失败，已回滚，库保持原样（${this.store.path}）：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.store.db.exec('PRAGMA busy_timeout = 3000');
    }
  }

  /**
   * 库升级以后，上一版的服务器进程可能还跑过一阵（比如新版的管理命令先打开了库）：它交出消息时只记 delivered_at，
   * 不加次数、也不会确认。这一版交出时次数至少是 1，所以“交出去了、次数还是 0”的就是它送的：算确认过，不重发。
   */
  private adoptOldDeliveries(): void {
    this.store.run('UPDATE recipients SET acked_at = delivered_at, attempts = 1 WHERE delivered_at IS NOT NULL AND acked_at IS NULL AND attempts = 0');
  }

  /**
   * 上一版的结构（版本 2）→ 现在的结构：只加列，原地做。升级前已经送达的都算确认过，不会重发。
   * 先拿写锁再读一次版本：服务器和管理命令同时打开时只做一次。
   */
  private upgradeFromV2(): void {
    this.store.db.exec('PRAGMA busy_timeout = 30000');
    try {
      const done = this.store.transaction(() => {
        if (this.userVersion() !== 2) return false;
        const rc = this.columns('recipients');
        if (rc.size > 0 && !rc.has('acked_at')) this.store.db.exec('ALTER TABLE recipients ADD COLUMN acked_at TEXT');
        if (rc.size > 0 && !rc.has('attempts')) this.store.db.exec('ALTER TABLE recipients ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
        const nc = this.columns('notices');
        if (nc.size > 0 && !nc.has('via')) this.store.db.exec('ALTER TABLE notices ADD COLUMN via TEXT');
        this.store.db.exec(SCHEMA);
        this.store.run('UPDATE recipients SET acked_at = delivered_at, attempts = 1 WHERE delivered_at IS NOT NULL AND acked_at IS NULL');
        this.store.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        return true;
      });
      if (done) this.store.log(`teamlink：数据库已升级到结构版本 ${SCHEMA_VERSION}（加了送达确认和消息来源），原有的成员和消息都在。`);
    } catch (e) {
      throw new Error(`数据库升级失败，已回滚，库保持原样（${this.store.path}）：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.store.db.exec('PRAGMA busy_timeout = 3000');
    }
  }

  /**
   * 备份成 teamlink.db.v1.bak；已经有了就加时间戳。VACUUM INTO 不能在事务里执行，而这时本连接拿着写锁、在事务里，
   * 所以另开一个只读连接来做：它读到的是拿锁以前提交的状态，也就是迁移前的旧库。
   */
  private backup(): string {
    let target = `${this.store.path}.v1.bak`;
    if (existsSync(target)) target = `${this.store.path}.v1.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    try {
      const reader = new DatabaseSync(this.store.path, { readOnly: true });
      try {
        reader.exec('PRAGMA busy_timeout = 30000');
        reader.prepare('VACUUM INTO ?').run(target);
      } finally {
        reader.close();
      }
    } catch (e) {
      // VACUUM INTO 中途失败会留下这次新建的目标文件（多半是空的）：删掉，不然它占着 teamlink.db.v1.bak 这个名字，降级时换上的是空库
      rmSync(target, { force: true });
      throw new BackupError(`升级前备份数据库失败，没有升级，库保持原样（${this.store.path}）：${e instanceof Error ? e.message : String(e)}`);
    }
    return target;
  }

  /**
   * 旧结构（版本 0）→ 新结构，在调用方的事务里做：
   * 先读出要保留的通知（7 天内、状态没作废、还有人没收到），再删旧表、建新表、写回。
   * 7 天内的提问即使已经送到也搬过来（连同已送达的收件记录）：被问的人升级后才回答时，服务器还认得这条提问，
   * 只有收件人才能回答的检查也还成立；否则回答会被 404 退回，提问的人永远等不到。
   */
  private migrateFromV0(): Omit<MigrationResult, 'backup'> {
    const nc = this.columns('notices');
    const rc = this.columns('recipients');
    const col = (cols: Set<string>, c: string, fallback = 'NULL') => (cols.has(c) ? c : `${fallback} AS ${c}`);
    const total = nc.size > 0 ? (this.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM notices')?.c ?? 0) : 0;
    const old =
      nc.size > 0 && rc.size > 0
        ? this.store.all(
            `SELECT id, repo_id, type, ${col(nc, 'sender_member_id')}, ${col(nc, 'sender_session_id')}, ${col(nc, 'summary', "''")}, ${col(nc, 'claims', "'[]'")},
               ${col(nc, 'manual_to', "'[]'")}, ${col(nc, 'reply_to')}, ${col(nc, 'client_id')}, created_at
             FROM notices WHERE created_at >= ?${nc.has('state') ? " AND state NOT IN ('quarantined', 'void', 'superseded', 'expired')" : ''}
             ORDER BY created_at`,
            this.store.now(-7 * DAY),
          )
        : [];
    // 只搬没送达的收件记录（提问除外，见上）；拒绝过、撤回过的不搬，发回给发送人自己的（旧版的“没人负责”提醒）也不搬
    const usable = ['member_id != ?'];
    if (rc.has('approval')) usable.push("(approval IS NULL OR approval != 'rejected')");
    if (rc.has('retracted_at')) usable.push('retracted_at IS NULL');
    type Delivery = { member_id: string; delivered_at: string | null; delivered_session: string | null };
    const kept: { notice: Notice; recipients: Delivery[] }[] = [];
    for (const r of old) {
      const sender = r.sender_member_id;
      if (typeof sender !== 'string') continue; // git 自动生成的通知没有发送人
      const question = r.type === 'question';
      const recipients = this.store.all<Delivery>(
        `SELECT member_id, delivered_at, ${col(rc, 'delivered_session')} FROM recipients WHERE notice_id = ? AND ${usable.join(' AND ')}${question ? '' : ' AND delivered_at IS NULL'}`,
        r.id,
        sender,
      );
      if (recipients.length === 0) continue;
      const claims = parseList(r.claims).filter((c): c is Claim => claimError(c) === null).slice(0, MAX_CLAIMS);
      const summary = typeof r.summary === 'string' ? [...r.summary].slice(0, MAX_SUMMARY_CHARS).join('') : '';
      if (summary.trim() === '' && claims.length === 0) continue;
      kept.push({
        notice: {
          id: r.id as string,
          repo_id: r.repo_id as string,
          sender_member_id: sender,
          sender_session_id: typeof r.sender_session_id === 'string' ? r.sender_session_id : null,
          // 提问、回答保持原类型，其余（接口变更、设计决定、交接……）一律改成消息
          type: question ? 'question' : r.type === 'answer' ? 'answer' : 'message',
          summary,
          claims,
          to_names: parseList(r.manual_to).filter((x): x is string => typeof x === 'string'),
          reply_to: typeof r.reply_to === 'string' ? r.reply_to : null,
          client_id: typeof r.client_id === 'string' ? r.client_id : null,
          created_at: r.created_at as string,
          via: null,
        },
        recipients,
      });
    }
    for (const t of OLD_TABLES) this.store.db.exec(`DROP TABLE IF EXISTS ${t}`);
    // repos 重建为 (id, url UNIQUE, created_at)：先拷数据、删旧表，再改名。地址重复的只留最早登记的那个
    const duplicateRepos: string[] = [];
    // 重复的仓库 ID → 留下的那个：挂在重复仓库上的通知改挂过去，否则谁也收不到、也回答不了
    const keptRepo = new Map<string, string>();
    const repoCols = this.columns('repos');
    if (repoCols.size > 0) {
      this.store.db.exec('CREATE TABLE repos_v2 (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)');
      const repos = this.store.all<{ id: string; url: string; created_at: string | null }>(`SELECT id, url, ${col(repoCols, 'created_at')} FROM repos ORDER BY created_at`);
      for (const r of repos) {
        if (this.store.run('INSERT OR IGNORE INTO repos_v2 (id, url, created_at) VALUES (?, ?, ?)', r.id, r.url, r.created_at ?? this.store.now()) === 0) {
          duplicateRepos.push(r.id);
          const first = this.store.get<{ id: string }>('SELECT id FROM repos_v2 WHERE url = ?', r.url);
          if (first) keptRepo.set(r.id, first.id);
        }
      }
      this.store.db.exec('DROP TABLE repos; ALTER TABLE repos_v2 RENAME TO repos;');
    }
    this.store.db.exec(SCHEMA);
    for (const k of kept) {
      k.notice.repo_id = keptRepo.get(k.notice.repo_id) ?? k.notice.repo_id;
      this.store.insertNotice(k.notice, []);
      for (const x of k.recipients) {
        // 旧库里已经送达的（只有提问会带过来）算确认过，不重发
        this.store.run(
          'INSERT INTO recipients (notice_id, member_id, delivered_at, delivered_session, acked_at, attempts) VALUES (?, ?, ?, ?, ?, ?)',
          k.notice.id,
          x.member_id,
          x.delivered_at,
          x.delivered_session,
          x.delivered_at,
          x.delivered_at ? 1 : 0,
        );
      }
    }
    return { kept: kept.length, dropped: total - kept.length, duplicateRepos };
  }
}
