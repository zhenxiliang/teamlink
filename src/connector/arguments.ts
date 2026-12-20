// 纯参数处理。这里不读工作区、不联网，命令行和单元测试共用。

import { BASIS_LABEL, BASES, CHANGE_TYPES, parseBasis, type Basis, type Claim } from '../shared/protocol.ts';

/** --wait 不写秒数时等这么久：比 Claude Code 给一条命令的默认时限（2 分钟）短。 */
export const WAIT_DEFAULT_S = 90;
export const WAIT_MAX_S = 3600;

export const USAGE_OF: Record<string, string> = {
  notify: 'teamlink notify --to <成员名> --summary "<说明>" [--claim 文件#符号:变更类型]',
  ask: 'teamlink ask <成员名> "<问题>" [--wait | --wait=秒数] [--anyway]',
  fact: 'teamlink fact "<主题>" ["<事实>"] [--from <通知号>] [--basis 本人确认|查证过]',
  facts: 'teamlink facts [关键词…]',
  reply: 'teamlink reply <通知号> "<回答>" --basis 本人确认|查证过|推测',
  setup: 'teamlink setup --server <服务器地址> --invite <邀请码> --name <名字> [--claude]',
  join: 'teamlink join <服务器地址> --invite <邀请码> --name <名字>',
  link: 'teamlink link [--repo-id <仓库 ID>] [--server <服务器地址>]',
  install: 'teamlink install [codex|claude]',
  inbox: 'teamlink inbox [--all]',
};

/**
 * parseArgs 是严格模式：参数名写错时报中文，其余的错（比如 --summary 的值以 - 开头）照原文报，原文里写了正确的写法；
 * 都附上这个命令的用法。
 */
export function parse<T>(cmd: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const option = (e as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? /'(-[^']*)'/.exec(detail)?.[1] : undefined;
    throw new Error(`${option ? `不认识的参数 ${option}` : detail}\n用法：${USAGE_OF[cmd] ?? `teamlink ${cmd}`}`);
  }
}

/** --claim 文件#符号:变更类型。格式细节（路径、符号名、变更类型）发送前统一用 claimError 再查一遍。 */
export function parseClaim(s: string): Claim {
  const hash = s.indexOf('#');
  const colon = s.lastIndexOf(':');
  if (hash <= 0 || colon <= hash + 1) throw new Error(`--claim 格式应为 文件#符号:变更类型，收到：${s}`);
  const change = s.slice(colon + 1) as Claim['change'];
  if (!CHANGE_TYPES.includes(change)) throw new Error(`变更类型必须是 ${CHANGE_TYPES.join('、')} 之一，收到：${change}`);
  return { file: s.slice(0, hash), symbol: s.slice(hash + 1, colon), change };
}

/**
 * ask 的 --wait：单独一个参数，写成 --wait（等默认的秒数）或 --wait=秒数；从参数里拿掉，其余的照旧是成员名和问题。
 * 返回 0 表示不等。
 */
export function takeWait(args: string[]): { waitSeconds: number; args: string[] } {
  let waitSeconds = 0;
  const others: string[] = [];
  for (const a of args) {
    const m = /^--wait(?:=(.*))?$/.exec(a);
    if (!m) {
      others.push(a);
      continue;
    }
    const n = m[1] === undefined ? WAIT_DEFAULT_S : Number(m[1]);
    if (!Number.isInteger(n) || n < 1 || n > WAIT_MAX_S) throw new Error(`--wait 的秒数要是 1 到 ${WAIT_MAX_S} 之间的整数，收到：${m[1]}\n用法：${USAGE_OF.ask}`);
    waitSeconds = n;
  }
  return { waitSeconds, args: others };
}

/** 从参数里拿掉 --名字 值 或 --名字=值（问题、回答是自由文字，不能整个交给 parseArgs），返回值和剩下的参数。 */
export function takeOption(args: string[], name: string, usage: string): { value: string | undefined; args: string[] } {
  let value: string | undefined;
  const others: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const m = new RegExp(`^--${name}(?:=(.*))?$`).exec(args[i]);
    if (!m) {
      others.push(args[i]);
      continue;
    }
    value = m[1] ?? args[++i];
    if (value === undefined || value.trim() === '') throw new Error(`--${name} 后面要写值\n用法：${usage}`);
  }
  return { value, args: others };
}

/** 从参数里拿掉一个开关（--名字），返回有没有写。 */
export function takeFlag(args: string[], name: string): { on: boolean; args: string[] } {
  const others = args.filter((a) => a !== `--${name}`);
  return { on: others.length !== args.length, args: others };
}

/** reply 的 --basis：写了就要认得；AI 回答必须写（本人在终端里写的就是最强的依据，可以不写）。 */
export function replyBasis(word: string | undefined, via: 'ai' | 'person'): Basis | undefined {
  const choices = BASES.map((b) => BASIS_LABEL[b]).join('、');
  if (word === undefined) {
    if (via === 'person') return undefined;
    throw new Error(
      `回答要写明依据：加 --basis ${choices} 之一。本人确认＝你的用户亲口说的，查证过＝你在本机或系统里查到的，推测＝你猜的。只有你的用户知道的，先在对话里问他，不要替他猜。\n用法：${USAGE_OF.reply}`,
    );
  }
  const basis = parseBasis(word);
  if (!basis) throw new Error(`--basis 只能是 ${choices}，收到：${word}\n用法：${USAGE_OF.reply}`);
  return basis;
}

/** 把各种写法的 git 地址规范成 “主机/路径”，用来判断是不是同一个仓库。 */
export function normalizeGitUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(u); // git@host:team/repo
  if (scp && !u.includes('://')) return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, '')}`;
  try {
    const p = new URL(u);
    if (p.protocol === 'file:') return p.pathname;
    return `${p.hostname.toLowerCase()}${p.pathname}`.replace(/\/+$/, '');
  } catch {
    return u; // 本地路径
  }
}
