// 直发、离线入箱与服务器接收共用的格式规则。连接器只做预检；服务器仍须亲自校验。
// 受信任的发送人、收件权限、限流和团队策略不在这里决定。

import { claimError, MAX_CLAIMS, MAX_SUMMARY_CHARS, type Claim, type NoticeType } from './protocol.ts';
import { normalizeText } from './render.ts';

type Invalid = { status: 400 | 413; error: string };

export function messageContent(type: NoticeType, rawSummary: unknown, rawClaims: unknown): { summary: string; claims: Claim[] } | Invalid {
  const value = rawSummary ?? '';
  if (typeof value !== 'string') return { status: 400, error: 'summary 必须是字符串' };
  const summary = value.trimEnd();
  const length = [...summary].length;
  if (length > MAX_SUMMARY_CHARS) return { status: 413, error: `说明最多 ${MAX_SUMMARY_CHARS} 字，这条有 ${length} 字：请精简后重发` };
  const list = rawClaims ?? [];
  if (!Array.isArray(list)) return { status: 400, error: 'claims 必须是数组' };
  if (list.length > MAX_CLAIMS) return { status: 413, error: `声明最多 ${MAX_CLAIMS} 条，这条有 ${list.length} 条：只列最要紧的` };
  const claims: Claim[] = [];
  for (const entry of list) {
    const error = claimError(entry);
    if (error) return { status: 400, error };
    const { file, symbol, change } = entry as Claim;
    claims.push({ file, symbol, change });
  }
  if (!summary && (type !== 'message' || claims.length === 0)) {
    return { status: 400, error: type === 'message' ? '缺少说明：--summary "改了什么、为什么"' : '缺少内容' };
  }
  return { summary, claims };
}

/** 名单为空（null）表示本机尚未缓存，交给服务器确认；只去重，不打乱点名顺序。 */
export function recipientNames(names: string[], self: string, roster: ReadonlySet<string> | null): { names: string[] } | Invalid {
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (!wanted.length) return { status: 400, error: '没写发给谁：用 --to 成员名 点名（可以写多次）' };
  if (roster) {
    const missing = wanted.filter((n) => !roster.has(n));
    const list = (xs: string[]) => xs.map((x) => normalizeText(x, true)).join('、');
    if (missing.length) return { status: 400, error: `找不到成员：${list(missing)}。现有成员：${list([...roster])}` };
  }
  const to = wanted.filter((n) => n !== self);
  if (!to.length) return { status: 400, error: '不能只发给你自己' };
  return { names: to };
}
