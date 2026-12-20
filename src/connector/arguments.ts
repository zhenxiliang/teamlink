// 纯参数处理。这里不读工作区、不联网，命令行和单元测试共用。

import { core } from '../runtime/bridge.ts';
import type { Basis, Claim } from '../shared/protocol.ts';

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
  pending: 'teamlink pending [--to-me|--waiting] [--limit N] [--page N] [--json]',
  thread: 'teamlink thread <通知号> [--json]',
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

export function parseClaim(text: string): Claim {
  return core('command', { action: 'claim', text });
}

export function takeWait(args: string[]): { waitSeconds: number; args: string[] } {
  return core('command', { action: 'wait', args, usage: USAGE_OF.ask });
}

export function takeOption(args: string[], name: string, usage: string): { value: string | undefined; args: string[] } {
  const o = core<{ value: string | null; args: string[] }>('command', { action: 'option', args, name, usage });
  return { value: o.value ?? undefined, args: o.args };
}

/** 从参数里拿掉一个开关（--名字），返回有没有写。 */
export function takeFlag(args: string[], name: string): { on: boolean; args: string[] } {
  const others = args.filter((a) => a !== `--${name}`);
  return { on: others.length !== args.length, args: others };
}

/** reply 的 --basis：写了就要认得；AI 回答必须写（本人在终端里写的就是最强的依据，可以不写）。 */
export function replyBasis(word: string | undefined, via: 'ai' | 'person'): Basis | undefined {
  return core<Basis | null>('command', { action: 'replyBasis', word, via, usage: USAGE_OF.reply }) ?? undefined;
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
