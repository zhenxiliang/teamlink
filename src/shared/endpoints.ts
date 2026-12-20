// 两端共用的 HTTP 方法、路径和收发类型。改接口只登记一次。
// 这是编译期约定，不代替服务器对不受信任的请求和连接器对回执的运行时校验。
import type {
  DeliveryResponse, HealthResponse, InboxResponse, JoinResponse, NoticeItem, RepoInfo,
  SendResponse, SessionRef, TakeAnswersResponse, WhoamiResponse,
} from './protocol.ts';

type Ok = { ok: true };
type Delivery = [SessionRef, DeliveryResponse];

interface Operations {
  health: [undefined, HealthResponse];
  join: [{ invite: string; name: string; publicKey: string; deviceName: string }, JoinResponse];
  whoami: [undefined, WhoamiResponse];
  repos: [undefined, RepoInfo[]];
  start: Delivery;
  activity: Delivery;
  stopCheck: Delivery;
  end: [Omit<SessionRef, 'repoId'>, Ok];
  acks: [{ acks: string[] }, Ok];
  // 未升级的发件箱可能包含旧字段，不能假设它已按新版检查过。
  send: [object, SendResponse];
  takeAnswers: [{ repoId: string; question: string }, TakeAnswersResponse];
  notice: [{ repoId: string; id: string }, NoticeItem];
  pending: [{ repoId: string; page: string; limit: string; direction: string }, Record<string, unknown>];
  thread: [{ repoId: string; id: string }, Record<string, unknown>];
  inbox: [{ repoId: string; all?: string }, InboxResponse];
}

export type Endpoint = keyof Operations;
export type RequestOf<K extends Endpoint> = Operations[K][0];
export type ResponseOf<K extends Endpoint> = Operations[K][1];
export type DeliveryEndpoint = 'start' | 'activity' | 'stopCheck';

export const ENDPOINTS = {
  health: ['GET', '/healthz'],
  join: ['POST', '/api/v2/join'],
  whoami: ['GET', '/api/v2/whoami'],
  repos: ['GET', '/api/v2/repos'],
  start: ['POST', '/api/v2/sessions/start'],
  activity: ['POST', '/api/v2/activity'],
  stopCheck: ['POST', '/api/v2/sessions/stop-check'],
  end: ['POST', '/api/v2/sessions/end'],
  acks: ['POST', '/api/v2/acks'],
  send: ['POST', '/api/v2/notices'],
  takeAnswers: ['POST', '/api/v2/answers/take'],
  notice: ['GET', '/api/v2/notice'],
  pending: ['GET', '/api/v2/pending'],
  thread: ['GET', '/api/v2/thread'],
  inbox: ['GET', '/api/v2/inbox'],
} as const satisfies Record<Endpoint, readonly ['GET' | 'POST', string]>;
