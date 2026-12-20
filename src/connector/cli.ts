// 入口只分发命令和管理终端 I/O。hook 每次单独起进程，不加载安装、诊断、事实检索等其他命令。

import { parseArgs } from 'node:util';
import type { Tool } from '../shared/protocol.ts';
import { WAIT_DEFAULT_S } from './arguments.ts';
import { FACTS_DIR, REPO_CONFIG } from './config.ts';
import type { HookEvent } from './hook.ts';

export { normalizeGitUrl, parseClaim, replyBasis, takeFlag, takeOption, takeWait } from './arguments.ts';

const USAGE = `teamlink —— 团队成员各自的 AI 之间互相传话

AI 常用
  teamlink notify --to <成员名> --summary "<改了什么、为什么>" [--claim 文件#符号:变更类型]
        告诉队友他用得上、又读不到的东西。--to 必填、可写多次；--claim 可选、可写多次，
        变更类型是 added、removed、signature_changed、behavior_changed
  teamlink ask <成员名> "<问题>" [--wait]   问队友只有他知道的事，回答会自动送回。--wait：对方在线时就在这条命令里等回答
        （默认最多 ${WAIT_DEFAULT_S} 秒，--wait=300 改成 300 秒），到了直接打印；没等到的照常自动送回。
        问的就是某条团队事实的主题时先不发、把它打印出来；它答不了你的问题时加 --anyway 再发
  teamlink reply <通知号> "<回答>" --basis 本人确认|查证过|推测
        回答收到的提问（可以再答一次来更正）。--basis 是依据：本人确认＝你的用户亲口说的，
        查证过＝你在本机或系统里查到的，推测＝你猜的；AI 回答必须写，本人在终端里回答可以不写
  teamlink pending [--to-me|--waiting] [--limit N] [--page N] [--json]
        查未答提问，包括已确认送达但还没有回答的。--to-me 只看等我回答的，--waiting 只看我在等的
  teamlink replies [--needs-check] [--limit N] [--page N] [--json]  我的提问收到的最新回答，哪些还需核实
  teamlink thread <通知号> [--json]       只读查看送达状态、原问题和更正。ask、reply、notify 加 --track 可拿到追踪命令
  teamlink facts --check [--json]    已经记进仓库的回答有没有后续版本？只查，不修改文件
  teamlink facts [关键词…]                 查团队事实（${FACTS_DIR}/）：问队友之前先查，有了就不用问
  teamlink fact "<主题>" ["<事实>"] [--from <通知号>] [--basis 本人确认|查证过]
        把长期有效的事实（限额、口径、错误码、环境约定）记进团队事实，跟着改动一起提交。--from：从哪条回答或消息记，
        事实不写就用它的原文，依据和来源都以它为准（推测的回答不能当出处）。--basis：你自己确认或查证过的才写，
        不带 --from、或者那条消息没写依据时用。同一个主题再记一次就是更正。推测不记，临时进度和代码里读得到的不记

人用
  teamlink setup --server <服务器地址> --invite <邀请码> --name <名字> [--claude]
        一键接入：加入团队、关联当前仓库、装 Codex 的 hook（用 Claude Code 的加 --claude，两个都要写 --codex --claude）
  teamlink join <服务器地址> --invite <邀请码> --name <名字>
  teamlink link [--repo-id <仓库 ID>] [--server <服务器地址>]   在仓库根目录写 ${REPO_CONFIG}（团队共用，可以提交）
  teamlink install [codex|claude]          装 hook 和 AGENTS.md 里的说明；不写就两个都装
  teamlink inbox [--all]                   看还没送到的消息；--all 看最近 7 天的全部（只看，不算送达）
  teamlink retry                            按队列顺序手动补发，不依赖 hook
  teamlink status                          检查身份、服务器、hook、node、发件箱`;

/** 等标准输出里排着的内容都写出去。 */
function flushed(): Promise<void> {
  return new Promise((ok, fail) => process.stdout.write('', error => error ? fail(error) : ok()));
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv: string[], cwd = process.cwd(), print: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const out = (s: string) => print(s.endsWith('\n') ? s : `${s}\n`);

  switch (cmd) {
    case 'hook': {
      // 永远以 0 退出、不报错：旧版本装的 hook 命令也走这里，出了问题也不能打断 AI
      try {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, strict: false, options: { tool: { type: 'string' } } });
        const event = String(positionals[0] ?? '') as HookEvent;
        const tool = (typeof values.tool === 'string' ? values.tool : 'claude') as Tool;
        const { runHook } = await import('./hook.ts');
        await runHook(event, tool, await readStdin(), cwd, async (s) => {
          print(s);
          await flushed();
        });
      } catch {
        // runHook 自己会记错误日志
      }
      return 0;
    }

    case 'notify':
    case 'ask':
    case 'reply':
    case 'fact':
    case 'facts':
    case 'pending':
    case 'replies':
    case 'thread':
    case 'inbox': {
      const { runMessage } = await import('./messages.ts');
      return runMessage(cmd, rest, cwd, out, flushed);
    }
    case 'join':
    case 'link':
    case 'setup':
    case 'install': {
      const { runSetup } = await import('./setup.ts');
      return runSetup(cmd, rest, cwd, out);
    }
    case 'retry': {
      if (rest.length) throw new Error('用法：teamlink retry');
      const { runRetry } = await import('./messages.ts');
      return runRetry(cwd, out);
    }
    case 'status': {
      const { status } = await import('./status.ts');
      await status(cwd, out);
      return 0;
    }

    default:
      out(USAGE);
      return cmd && cmd !== 'help' && cmd !== '--help' && cmd !== '-h' ? 1 : 0;
  }
}
