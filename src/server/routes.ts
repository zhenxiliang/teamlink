// v2 业务路由。只在鉴权、协议检查之后执行；路由回调必须同步完成。
// URL 和响应类型与连接器共用；对传入的 JSON 仍从 unknown 开始校验。
import { ENDPOINTS, type Endpoint, type ResponseOf } from '../shared/endpoints.ts';
import { core } from '../runtime/bridge.ts';
import type { SessionRef } from '../shared/protocol.ts';
import type { SendInput } from './dispatch.ts';
import type { MemberRow } from './db.ts';
import type { Engine } from './engine.ts';
import { inspect } from './conversations.ts';
import { ApiError } from './service.ts';

interface Ctx {
  member: MemberRow;
  body: Record<string, unknown>;
  query: URLSearchParams;
  /** 这个连接器认不认得 reply --basis 和 teamlink fact（按它报的功能版本）：不认得的，注入里按 0.2 的写法提示。 */
  basisHints: boolean;
}

const str = (v: unknown, name: string): string => {
  if (v === undefined || v === null || v === '') throw new ApiError(400, `缺少 ${name}`);
  if (typeof v !== 'string') throw new ApiError(400, `${name} 必须是字符串`);
  return v;
};

const optStr = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

// Parse only the signed operation's known fields. A malformed explicit acks
// must not be mistaken for a legacy connector which does not send any.
const sessionOf = ({ repoId, tool, sessionId, acks }: Ctx['body']) =>
  core<SessionRef>('service', { action: 'delivery', data: { repoId, tool, sessionId, acks } });

export function jsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    throw new ApiError(400, '请求体不是合法的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, '请求体必须是 JSON 对象');
  return parsed as Record<string, unknown>;
}

export function join(engine: Engine, body: Record<string, unknown>): ResponseOf<'join'> {
  return engine.join({
    invite: str(body.invite, 'invite'), name: str(body.name, 'name'),
    publicKey: str(body.publicKey, 'publicKey'), deviceName: optStr(body.deviceName),
  });
}

type Signed = Exclude<Endpoint, 'health' | 'join'>;

export function createRoutes(engine: Engine) {
  const routes: { [K in Signed]: (ctx: Ctx) => ResponseOf<K> } = {
    whoami: ({ member }) => ({ member: { id: member.id, name: member.name } }),

    repos: () => engine.store.repos().map(({ id, url }) => ({ id, url })),

    start: ({ member, body, basisHints }) => engine.deliver(member, { ...sessionOf(body), kind: 'start', basisHints }),

    activity: ({ member, body, basisHints }) => engine.deliver(member, { ...sessionOf(body), kind: 'activity', basisHints }),

    stopCheck: ({ member, body, basisHints }) => engine.deliver(member, { ...sessionOf(body), kind: 'stop', basisHints }),

    acks: ({ member, body }) => {
      const { acks } = core<Pick<SessionRef, 'acks'>>('service', { action: 'acks', data: { acks: body.acks } });
      engine.ack(member, acks);
      return { ok: true };
    },

    end: ({ member, body }) => {
      const { tool, sessionId, acks } = core<Omit<SessionRef, 'repoId'>>('service', {
        action: 'end', data: { tool: body.tool, sessionId: body.sessionId, acks: body.acks },
      });
      engine.endSession(member, tool, sessionId, acks);
      return { ok: true };
    },

    // 旧发件箱里的 payload 也走这里：branch、base、head 这些多出来的字段不读
    send: ({ member, body }) => {
      const { repoId, tool, sessionId, to, replyTo, clientId, type, summary, claims, via, basis } = body;
      const route = core<Pick<SendInput, 'repoId' | 'sessionKey' | 'to' | 'replyTo' | 'clientId'>>('service', {
        action: 'send', data: { repoId, tool, sessionId, to, replyTo, clientId },
      });
      return engine.send(member, { ...route, type, summary, claims, via, basis });
    },

    takeAnswers: ({ member, body, basisHints }) => {
      const route = core<{ repoId: string; question: string }>('service', {
        action: 'answers', data: { repoId: body.repoId, question: body.question },
      });
      return engine.takeAnswers(member, { ...route, basisHints });
    },

    notice: ({ member, query }) => engine.lookup(member, str(query.get('repoId'), 'repoId'), str(query.get('id'), 'id')),

    pending: ({ member, query }) => inspect(engine, member.id, str(query.get('repoId'), 'repoId'), 'pending', query),
    replies: ({ member, query }) => inspect(engine, member.id, str(query.get('repoId'), 'repoId'), 'replies', query),
    sources: ({ member, query }) => inspect(engine, member.id, str(query.get('repoId'), 'repoId'), 'sources', query),
    thread: ({ member, query }) => inspect(engine, member.id, str(query.get('repoId'), 'repoId'), 'thread', query),

    inbox: ({ member, query, basisHints }) => engine.inbox(member, str(query.get('repoId'), 'repoId'), ['1', 'true'].includes(query.get('all') ?? ''), basisHints),
  };

  return new Map((Object.keys(routes) as Signed[]).map((key) => [ENDPOINTS[key].join(' '), routes[key]]));
}
