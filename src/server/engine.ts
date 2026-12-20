// 核心流程：发消息（校验、审核、入库，只发给发送方点名的人），按成员排队；
// hook 请求时在同一个同步调用、同一个事务里收确认、选条目、渲染整段注入文字、记成已交出。服务器不读仓库。
// 送达要连接器确认：交出去以后一直没确认的会重发（见 deliver）。

import * as admin from './administration.ts';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DeliveryResponse,
  InboxResponse,
  JoinResponse,
  NoticeItem,
  SendResponse,
  SessionRef,
  TakeAnswersResponse,
  Tool,
} from '../shared/protocol.ts';
import { tryLock } from '../shared/files.ts';
import { DEFAULT_POLICY, type Policy } from '../shared/rules.ts';
import type { DeviceInfo, MemberRow, RepoRow, Store } from './db.ts';
import * as delivery from './delivery.ts';
import { loadPolicy } from './policy.ts';
import { dispatch, type SendInput } from './dispatch.ts';
import { ApiError, type EngineConfig } from './service.ts';

export { ApiError, DEFAULT_CONFIG, type EngineConfig } from './service.ts';
export type { SendInput } from './dispatch.ts';

const DAY = 24 * 3600_000;
/** 每天的备份文件名。 */
const BACKUP_FILE = /^teamlink-\d{4}-\d\d-\d\d\.db$/;
/** 送达类请求：开工、prompt 和 post-tool、收尾检查。 */
export interface DeliverInput extends SessionRef {
  kind: 'start' | 'activity' | 'stop';
  /** 连接器认不认得 reply --basis 和 teamlink fact（接口层按功能版本头算）：决定注入里附哪一版的写法。不写当作认得。 */
  basisHints?: boolean;
}

export class Engine {
  readonly store: Store;
  readonly config: EngineConfig;

  constructor(store: Store, config: EngineConfig) {
    this.store = store;
    this.config = config;
  }

  /** 记一行服务器事件（以前写进审计表，现在打到 stderr）。 */
  event(kind: string, data: Record<string, unknown>): void {
    this.config.log(`${this.store.now()} ${kind} ${JSON.stringify(data)}`);
  }

  /** 每次请求时读，管理员改了立即生效；policy.json 坏了就按默认策略，并记一行。 */
  policy(): Policy {
    try {
      return loadPolicy(this.config.dataDir);
    } catch (e) {
      this.event('policy_unreadable', { error: String(e) });
      return { ...DEFAULT_POLICY, allowDomains: [...DEFAULT_POLICY.allowDomains] };
    }
  }

  requireRepo(repoId: string): RepoRow {
    const repo = this.store.repo(repoId);
    if (!repo) throw new ApiError(404, `没有这个仓库：${repoId}`);
    return repo;
  }

  /** 登记仓库（只登记，不 clone）；同一个地址登记过就返回原来的。 */
  addRepo(url: string): RepoRow {
    const u = url.trim();
    if (!u) throw new Error('需要仓库地址');
    const { repo, created } = this.store.transaction(() => {
      const prior = this.store.repoByUrl(u);
      return { repo: prior ?? this.store.addRepo(u), created: !prior };
    });
    if (created) this.event('repo_added', { id: repo.id, url: u });
    return repo;
  }

  join(input: admin.Registration): JoinResponse {
    const { event, result } = admin.register(this.store, input);
    this.event(event, { member: result.memberId, name: input.name, device: result.deviceId });
    return result;
  }

  // —— 成员和设备管理（只有服务器上的管理命令能调，接口里没有）——

  memberNamed(name: string): MemberRow {
    return admin.memberNamed(this.store, name);
  }

  renameMember(name: string, to: string): MemberRow {
    const member = admin.rename(this.store, name, to);
    if (to !== member.name) this.event('member_renamed', { member: member.id, from: member.name, to });
    return { ...member, name: to };
  }

  removeMember(name: string): { member: MemberRow; devices: number; told: number } {
    const res = admin.remove(this.store, name);
    this.event('member_removed', { member: res.member.id, name: res.member.name, devices: res.devices, told: res.told });
    return res;
  }

  revokeDevice(deviceId: string): { device: DeviceInfo; member: MemberRow | undefined; left: number } {
    const res = admin.revoke(this.store, deviceId);
    this.event('device_revoked', { device: res.device.id, member: res.device.member_id, name: res.member?.name });
    return res;
  }

  // —— 送达 ——

  /** 连接器确认这些已经输出给 AI 了：只认发给这个成员、已经交出去的，别的忽略。 */
  /** 只收确认、不送消息：收尾检查拦过一次以后的那次结束不能再输出，但上一批的确认要及时带回来。 */
  ack(member: MemberRow, acks: string[] | undefined): void {
    this.store.transaction(() => delivery.confirm(this.store, member, acks));
  }

  /**
   * 开工、prompt/post-tool、收尾检查共用：建会话或更新活动时间，收确认，按预算选条目、渲染、记成已交出。
   * 全程同步、在一个事务里（Codex 会并行跑几条 hook，不能两条都拿到同一批）。
   *
   * 送达确认：交出去的条目要等连接器在之后的请求里确认（acks）才算送到。还没确认的：
   * - 交给的就是这个会话：过了 resendAfterMs 它再来、还是没确认，说明那一批没到 AI 手里（hook 超时被杀、响应丢了），重发；
   *   再没确认，间隔逐次拉长，一直发到确认为止（30 天后和别的通知一起清掉）；
   * - 交给的是这个成员的另一个会话：那个会话还在线就继续等它，结束或下线了才交给现在这个。
   * 先后：同一个发送人前面有一条交给了这个会话、还没确认时，他后面的不能先到（更正不能比原文先到）——
   * 那一条刚交出去（可能还在路上）就等它；已经在等下一次重发了，就把它提前、和后面的一起发。
   * 请求里没有 acks 字段的是旧连接器，不会回确认：照旧交出时就算送到。
   */
  deliver(member: MemberRow, p: DeliverInput): DeliveryResponse {
    this.requireRepo(p.repoId);
    return delivery.deliver(this, member, p);
  }

  /** 会话结束。顺带收确认：最后一批是在收尾时交给 AI 的话，确认只能跟着这个请求来。没确认的，这个成员的下一个会话会收到。 */
  endSession(member: MemberRow, tool: Tool, sessionId: string, acks?: string[]): void {
    const key = `${tool}:${sessionId}`;
    this.store.transaction(() => {
      delivery.confirm(this.store, member, acks);
      const s = this.store.session(key);
      if (!s) return;
      if (s.member_id !== member.id) throw new ApiError(403, '不能结束别人的会话');
      this.store.endSession(key);
    });
  }

  /**
   * ask --wait 用：取走某条提问已经到了的回答。和 hook 一样要确认：命令行打印出来以后回 /api/v2/acks，这才算送到；
   * 响应丢了、命令在打印前被杀了，下一次轮询还能再拿到，一直没确认的由 hook 重发。
   * 只拿没交出去过的和上次 --wait 拿走还没确认的：已经交给 hook 的那一份由 hook 负责。提问必须是这个成员自己发的。
   */
  takeAnswers(member: MemberRow, p: { repoId: string; question: string; basisHints?: boolean }): TakeAnswersResponse {
    this.requireRepo(p.repoId);
    return delivery.takeAnswers(this, member, p.repoId, p.question, p.basisHints);
  }

  // —— 发消息 ——

  /**
   * notify、ask、reply 和发件箱补发。只发给点名的人；回答发给提问的人。
   * 同一个 clientId 重发时返回已有的那条，不重复创建，也不占发送限额。
   */
  send(member: MemberRow, input: SendInput): SendResponse {
    this.requireRepo(input.repoId);
    return dispatch(this, member, input);
  }

  // —— 查看 ——

  /**
   * teamlink fact --from 在本机存档里找不到时来查：一条自己发的或者收到的通知。
   * 是自己发的提问时返回它最新的一条回答（同一条提问可以回答多次来更正，以最新的为准）。
   */
  lookup(member: MemberRow, repoId: string, id: string): NoticeItem {
    this.requireRepo(repoId);
    return delivery.lookup(this.store, member, repoId, id);
  }

  /**
   * teamlink inbox：只看，不记送达，不受注入预算限制。默认看还没交给过 AI 会话的
   * （交出去了、还在等确认的不算：多半已经在 AI 手里，没到的会自动重发），all 看最近 7 天的全部。
   */
  inbox(member: MemberRow, repoId: string, all: boolean, basisHints = true): InboxResponse {
    this.requireRepo(repoId);
    return delivery.inbox(this.store, member, repoId, all, basisHints);
  }

  // —— 备份 ——

  /**
   * 每天备份一次数据库：<数据目录>/backups/teamlink-年-月-日.db（按 UTC 的日期），保留最近 backupKeep 份。
   * 服务器不用停（VACUUM INTO 写出的是一份一致的快照）。今天的已经有了就不做。返回新备份的路径，没做返回 null。
   */
  backup(): string | null {
    if (this.config.backupKeep <= 0 || this.store.path === ':memory:') return null;
    const dir = join(this.config.dataDir, 'backups');
    const target = join(dir, `teamlink-${this.store.now().slice(0, 10)}.db`);
    if (existsSync(target)) return null;
    mkdirSync(dir, { recursive: true });
    // One lock for the whole retention set: crossing midnight must not
    // let a second writer remove the first writer's unfinished snapshot.
    const release = tryLock(join(dir, '.daily.lock'), 60_000);
    if (!release) return null;
    try {
      if (existsSync(target)) return null;
      // 先写临时文件再改名：备份到一半断了（磁盘满、进程被杀），不会留下一个看着完整、其实只有半截的备份
      const tmp = `${target}.tmp`;
      rmSync(tmp, { force: true });
      try {
        this.store.backupTo(tmp);
        renameSync(tmp, target);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      const files = readdirSync(dir);
      const all = files.filter((f) => BACKUP_FILE.test(f)).sort();
      // 以前哪天做到一半被杀掉留下的临时文件也删：已经持有跨进程的备份锁
      const stale = files.filter((f) => f.endsWith('.tmp') && BACKUP_FILE.test(f.slice(0, -4)));
      for (const f of [...all.slice(0, -this.config.backupKeep), ...stale]) rmSync(join(dir, f), { force: true });
      return target;
    } finally {
      release();
    }
  }

  // —— 清理 ——

  /**
   * 清掉 30 天没活动的会话、30 天前的通知（连同收件记录，同一个事务）、过期没用的邀请码。返回删掉的条数。
   * 要删的通知里还有人没收到的，先给发送人留一条系统消息（told：留了几条）：不然消息悄悄没了，发送人一直以为对方看到了。
   */
  prune(): { sessions: number; notices: number; told: number } {
    const cutoff = this.store.now(-this.config.retentionDays * DAY);
    return this.store.transaction(() => {
      const sessions = this.store.run('DELETE FROM sessions WHERE last_seen_at < ?', cutoff);
      const told = admin.tellSenders(this.store, this.store.undelivered('expired', cutoff), `超过 ${this.config.retentionDays} 天`);
      this.store.run('DELETE FROM recipients WHERE notice_id IN (SELECT id FROM notices WHERE created_at < ?)', cutoff);
      const notices = this.store.run('DELETE FROM notices WHERE created_at < ?', cutoff);
      this.store.run('DELETE FROM invites WHERE used_by IS NULL AND expires_at < ?', this.store.now());
      return { sessions, notices, told };
    });
  }
}
