// v2 业务路由。只在鉴权、协议检查之后执行；路由回调必须同步完成。
// URL 和响应类型与连接器共用；对传入的 JSON 仍从 unknown 开始校验。
import { ENDPOINTS, type Endpoint, type ResponseOf } from '../shared/endpoints.ts';
import { TOOLS, type Tool } from '../shared/protocol.ts';
import type { MemberRow } from './db.ts';
import type { Engine } from './engine.ts';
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

const tool = (v: unknown): Tool => {
  if (!TOOLS.includes(v as Tool)) throw new ApiError(400, `tool 必须是 ${TOOLS.join(' / ')}`);
  return v as Tool;
};

/** 会话号来自 AI 工具（一般是 UUID），会存成会话表的主键。 */
const sessionId = (v: unknown): string => {
  const s = str(v, 'sessionId');
  if (s.length > 256) throw new ApiError(400, 'sessionId 太长');
  return s;
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : []);

// 只有确实没带 acks 才是旧客户端，不能把坏掉的确认字段按“无需确认”处理。
function acksOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)) {
    throw new ApiError(400, 'acks 必须是通知号数组');
  }
  return value;
}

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
  /** 送达类请求的会话标识，和连接器带来的送达确认。 */
  const sessionOf = (body: Record<string, unknown>) => ({
    repoId: str(body.repoId, 'repoId'),
    tool: tool(body.tool),
    sessionId: sessionId(body.sessionId),
    acks: acksOf(body.acks),
  });

  /** 发消息、取回答时带的会话（可选）：没带、工具不认识（旧版的 generic）就返回 null。 */
  const sessionKeyOf = (body: Record<string, unknown>): string | null => {
    const sid = optStr(body.sessionId);
    return TOOLS.includes(body.tool as Tool) && sid && sid.length <= 256 ? `${body.tool as Tool}:${sid}` : null;
  };

  const routes: { [K in Signed]: (ctx: Ctx) => ResponseOf<K> } = {
    whoami: ({ member }) => ({ member: { id: member.id, name: member.name } }),

    repos: () => engine.store.repos().map(({ id, url }) => ({ id, url })),

    start: ({ member, body, basisHints }) => engine.deliver(member, { ...sessionOf(body), kind: 'start', basisHints }),

    activity: ({ member, body, basisHints }) => engine.deliver(member, { ...sessionOf(body), kind: 'activity', basisHints }),

    stopCheck: ({ member, body, basisHints }) => engine.deliver(member, { ...sessionOf(body), kind: 'stop', basisHints }),

    acks: ({ member, body }) => {
      engine.ack(member, acksOf(body.acks));
      return { ok: true };
    },

    end: ({ member, body }) => {
      engine.endSession(member, tool(body.tool), sessionId(body.sessionId), acksOf(body.acks));
      return { ok: true };
    },

    // 旧发件箱里的 payload 也走这里：branch、base、head 这些多出来的字段不读
    send: ({ member, body }) =>
      engine.send(member, {
        repoId: str(body.repoId, 'repoId'),
        // 会话用来限流、把回答留给提问的会话：没带就按成员限流
        sessionKey: sessionKeyOf(body),
        type: body.type,
        summary: body.summary,
        claims: body.claims,
        to: strings(body.to),
        replyTo: optStr(body.replyTo),
        clientId: optStr(body.clientId),
        via: body.via,
        basis: body.basis,
      }),

    takeAnswers: ({ member, body, basisHints }) =>
      engine.takeAnswers(member, { repoId: str(body.repoId, 'repoId'), question: str(body.question, 'question'), basisHints }),

    notice: ({ member, query }) => engine.lookup(member, str(query.get('repoId'), 'repoId'), str(query.get('id'), 'id')),

    inbox: ({ member, query, basisHints }) => engine.inbox(member, str(query.get('repoId'), 'repoId'), ['1', 'true'].includes(query.get('all') ?? ''), basisHints),
  };

  return new Map((Object.keys(routes) as Signed[]).map((key) => [ENDPOINTS[key].join(' '), routes[key]]));
}
