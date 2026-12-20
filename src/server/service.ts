// 服务端共享的参数与请求错误。入口、发送和送达都用同一个配置对象。

import { INJECTION_BUDGET_BYTES } from '../shared/protocol.ts';

export interface EngineConfig {
  dataDir: string;
  /** 会话没结束、并且这么久之内有活动，就算在线。 */
  onlineWindowMs: number;
  /** 每个会话（没有会话时按成员）在 sendWindowMs 内最多发几条：防失控的兜底。 */
  sendLimit: number;
  sendWindowMs: number;
  /** 同一个成员的所有会话加起来，在 sendWindowMs 内最多发几条：会话号是连接器自己报的，换会话号不能绕过限流。 */
  memberSendLimit: number;
  /** 一次注入最多多少字节（UTF-8）。 */
  budgetBytes: number;
  /** 会话和通知保留多少天。 */
  retentionDays: number;
  /** 每天备份一次数据库，保留最近几份；0 是不备份。 */
  backupKeep: number;
  /**
   * 交出去以后这么久还没收到确认，同一个会话再来时重发（再没确认，间隔逐次拉长，见 delivery.ts）。
   * 要比一次 hook 的时限（3.5 秒）长：Codex 并行跑的几条 hook 里，后到的那条还没带上前一条的确认，不能把同一批再给它一遍。
   */
  resendAfterMs: number;
  /** 服务器事件（以前的审计表）和错误写到哪里，默认 stderr。 */
  log: (line: string) => void;
}

export const DEFAULT_CONFIG: Omit<EngineConfig, 'dataDir'> = {
  onlineWindowMs: 30 * 60_000,
  sendLimit: 30,
  memberSendLimit: 120,
  sendWindowMs: 10 * 60_000,
  budgetBytes: INJECTION_BUDGET_BYTES,
  retentionDays: 30,
  backupKeep: 7,
  resendAfterMs: 10_000,
  log: (line) => process.stderr.write(`${line}\n`),
};

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
