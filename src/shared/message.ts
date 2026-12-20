// 消息约束由 Rattle 统一决定。Unicode 属性匹配使用 Node 的正则引擎。
import { core, DomainError } from '../runtime/bridge.ts';
import { claimError, MAX_CLAIMS, type Claim, type NoticeType } from './protocol.ts';

type Invalid = { status: number; error: string };
export interface Content { summary: string; claims: Claim[] }

export function claimChecks(claims: unknown) {
  return Array.isArray(claims) && claims.length <= MAX_CLAIMS ? claims.map(claimError) : [];
}

function preflight<T>(input: unknown): T | Invalid {
  try { return core<T>('message', input); }
  catch (e) {
    if (e instanceof DomainError) return { status: e.status, error: e.message };
    throw e;
  }
}

export function messageContent(type: NoticeType, summary: unknown, claims: unknown) {
  return preflight<Content>({ action: 'content', type, summary, claims, checks: claimChecks(claims) });
}

export function recipientNames(to: string[], own: string, roster: ReadonlySet<string> | null) {
  return preflight<{ names: string[] }>({ action: 'names', to, own, members: roster && Array.from(roster, name => ({ name })) });
}
