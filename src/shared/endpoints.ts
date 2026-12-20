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
  replies: Operations['pending'];
  sources: [{ repoId: string; ids: string }, Record<string, unknown>];
  thread: [{ repoId: string; id: string }, Record<string, unknown>];
  inbox: [{ repoId: string; all?: string }, InboxResponse];
}

export type Endpoint = keyof Operations;
export type RequestOf<K extends Endpoint> = Operations[K][0];
export type ResponseOf<K extends Endpoint> = Operations[K][1];
export type DeliveryEndpoint = 'start' | 'activity' | 'stopCheck';

import routes from './contracts/routes.json' with { type: 'json' };

function endpoints(data: Record<Endpoint, string[]>) {
  const seen = new Set<string>();
  for (const [key, pair] of Object.entries(data)) {
    const [method, path] = pair;
    if (pair.length !== 2 || !['GET','POST'].includes(method) || !/^\/[a-zA-Z0-9/-]+$/.test(path) || seen.has(pair.join(' '))) {
      throw new Error(`接口登记有误：${key}`);
    }
    seen.add(pair.join(' '));
  }
  return data as Record<Endpoint, ['GET'|'POST', string]>;
}
export const ENDPOINTS = endpoints(routes);
