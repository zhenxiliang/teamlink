// 消息、问答和团队事实的命令。只负责把终端参数转换成用例调用，以及呈现结果。

import { parseArgs } from 'node:util';
import { parseBasis, type Basis, type NoticeItem } from '../shared/protocol.ts';
import { parse, parseClaim, replyBasis, takeFlag, takeOption, takeWait, USAGE_OF } from './arguments.ts';
import { call, ClientError, NetworkError } from './client.ts';
import { identityFor, readRepoConfig, REPO_CONFIG, repoRoot, type Identity, type RepoConfig } from './config.ts';
import { factLine, FACTS_DIR, recordFact, relatedFacts, searchFacts } from './facts.ts';
import { confirmAnswers, send, sendNotice, waitForAnswer } from './notify.ts';
import { originOf } from './origin.ts';
import { findItem, latestBatches, NOTICES_FILE, RECEIVED_FILE } from './received.ts';

interface Ctx {
  root: string;
  cfg: RepoConfig;
  identity: Identity;
}

function context(cwd: string): Ctx {
  const root = repoRoot(cwd);
  if (!root) throw new Error('当前目录不在 git 仓库里');
  const cfg = readRepoConfig(root);
  if (!cfg) throw new Error(`仓库根目录没有 ${REPO_CONFIG}，先运行 teamlink link`);
  const identity = identityFor(cfg.server);
  if (!identity) throw new Error(`本机还没有加入 ${cfg.server}，先运行 teamlink setup`);
  return { root, cfg, identity };
}

/**
 * fact --from 的那条消息：先在本机存档（.team/notices.json）里找，沙箱里也能用；找不到再问服务器
 * （别的 worktree、别的电脑上收到的，存档滚掉了的，以及自己发的）。
 */
async function sourceOf(root: string, cfg: RepoConfig, identity: Identity, id: string): Promise<NoticeItem> {
  const local = findItem(root, id);
  if (local) return local;
  const manual = '把事实内容直接写在主题后面，再加 --basis 本人确认 或 查证过';
  try {
    return await call(cfg.server, identity, 'notice', { repoId: cfg.repoId, id }, 8000);
  } catch (e) {
    if (e instanceof NetworkError) throw new Error(`本机存档（${NOTICES_FILE}）里没有 ${id}，又连不上服务器（在 AI 工具的沙箱里这很正常）：${manual}`);
    if (e instanceof ClientError && e.status === 404 && e.message.includes('没有这个接口')) throw new Error(`服务器还不支持按通知号查（请管理员升级服务器）：${manual}`);
    throw e;
  }
}

export async function runMessage(
  cmd: 'notify' | 'ask' | 'reply' | 'fact' | 'facts' | 'inbox',
  rest: string[], cwd: string, out: (s: string) => void, flushed: () => Promise<void>,
): Promise<number> {
  switch (cmd) {
    case 'notify': {
      const { values } = parse(cmd, () =>
        parseArgs({
          args: rest,
          options: {
            to: { type: 'string', multiple: true, default: [] },
            summary: { type: 'string', default: '' },
            claim: { type: 'string', multiple: true, default: [] },
            // 照收、忽略：旧的 AGENTS.md 让 AI 写 --type interface_change 这类
            type: { type: 'string' },
          },
        }),
      );
      const { root, cfg, identity } = context(cwd);
      out(await sendNotice(root, cfg, identity, { type: 'message', summary: values.summary, claims: values.claim.map(parseClaim), to: values.to }));
      return 0;
    }

    case 'ask': {
      const waited = takeWait(rest);
      const { on: anyway, args } = takeFlag(waited.args, 'anyway');
      const { waitSeconds } = waited;
      const [target, ...words] = args;
      const text = words.join(' ').trim();
      if (!target || !text) throw new Error(`用法：${USAGE_OF[cmd]}`);
      const { root, cfg, identity } = context(cwd);
      // 先查团队事实：已经有答案的，不必打断队友。拿不准时（它答不了这个问题、或者要确认它还对不对）加 --anyway 照样问
      const known = anyway ? [] : relatedFacts(root, text);
      if (known.length > 0) {
        out(
          [
            `没有发出：团队事实里已经有相关的记录，先看能不能直接用（全文在对应的文件里）：`,
            ...known.map((f) => `${factLine(f)}\n    ${f.file}`),
            `它答不了你的问题、或者你要确认它现在还对，加 --anyway 再问：teamlink ask ${target} "…" --anyway`,
          ].join('\n'),
        );
        return 0;
      }
      const sent = await send(root, cfg, identity, { type: 'question', summary: text, claims: [], to: [target] });
      // 只在提问真的发出去了、对方又在线时等：暂存进发件箱的（沙箱里连不上服务器）、对方不在线的，回执里已经说了什么时候能收到
      const online = sent.response?.presence?.some((p) => p.online) ?? false;
      if (waitSeconds === 0 || !sent.response || !online) {
        out(sent.text);
        return 0;
      }
      out(`${sent.text}正在等回答（最多 ${waitSeconds} 秒）……`);
      const got = await waitForAnswer(root, cfg, identity, sent.response.id, sent.response.recipients[0] ?? target, waitSeconds * 1000);
      out(got.text);
      if (got.ids.length > 0) {
        // 打印出去了才向服务器确认：命令在这之前被杀、确认没带到，回答会由 hook 再送一次，不会丢
        await flushed();
        await confirmAnswers(cfg, identity, got.ids);
      }
      return 0;
    }

    case 'reply': {
      const { value, args } = takeOption(rest, 'basis', USAGE_OF.reply);
      const [target, ...words] = args;
      const text = words.join(' ').trim();
      if (!target || !text) throw new Error(`用法：${USAGE_OF[cmd]}`);
      const via = originOf();
      const basis = replyBasis(value, via);
      const { root, cfg, identity } = context(cwd);
      out(await sendNotice(root, cfg, identity, { type: 'answer', summary: text, claims: [], to: [], replyTo: target, via, basis }));
      return 0;
    }

    case 'fact': {
      const from = takeOption(rest, 'from', USAGE_OF.fact);
      const basisOpt = takeOption(from.args, 'basis', USAGE_OF.fact);
      const [title, ...words] = basisOpt.args;
      if (!title) throw new Error(`用法：${USAGE_OF.fact}`);
      let basis: Basis | undefined;
      if (basisOpt.value !== undefined) {
        const b = parseBasis(basisOpt.value);
        if (!b) throw new Error(`--basis 只能是 本人确认、查证过，收到：${basisOpt.value}\n用法：${USAGE_OF.fact}`);
        basis = b;
      }
      const { root, cfg, identity } = context(cwd);
      const source = from.value ? await sourceOf(root, cfg, identity, from.value.trim()) : null;
      const r = recordFact(root, { title, body: words.join(' '), from: source, basis, recorder: identity.name });
      const where = `${r.fact.file}（依据：${r.fact.basis}，来源：${r.fact.source.split('，')[0]}）`;
      if (r.action === 'unchanged') out(`团队事实里已经有这一条，内容一样，没有改动：${where}`);
      else {
        out(r.action === 'created' ? `已记进团队事实：${where}` : `已更正团队事实：${where}，原来的内容挪到了“以前”`);
        out('跟着你的改动一起提交；合并以后，队友的 AI 问之前会先查到它。');
      }
      return 0;
    }

    case 'facts': {
      const root = repoRoot(cwd);
      if (!root) throw new Error('当前目录不在 git 仓库里');
      const { exact, facts } = searchFacts(root, rest);
      if (facts.length === 0) {
        out(
          rest.length > 0
            ? `团队事实（${FACTS_DIR}/）里没有和「${rest.join(' ')}」相关的记录。只有队友知道的，用 teamlink ask 问。`
            : `还没有团队事实（${FACTS_DIR}/）。收到本人确认、查证过的长期有效的事实时，用 teamlink fact "主题" --from 通知号 记下来。`,
        );
        return 0;
      }
      const head = rest.length === 0 ? `团队事实（${FACTS_DIR}/，共 ${facts.length} 条）：` : exact ? `团队事实里含「${rest.join(' ')}」的：` : `团队事实里没有含「${rest.join(' ')}」的，可能相关的：`;
      out([head, ...facts.map(factLine), `全文在 ${FACTS_DIR}/<主题>.md。`].join('\n'));
      return 0;
    }

    case 'inbox': {
      const { values } = parse(cmd, () => parseArgs({ args: rest, options: { all: { type: 'boolean' } } }));
      const { root, cfg, identity } = context(cwd);
      const q = { repoId: cfg.repoId, ...(values.all ? { all: '1' } : {}) };
      try {
        out((await call(cfg.server, identity, 'inbox', q, 8000)).text);
      } catch (e) {
        if (!(e instanceof NetworkError)) throw e;
        const batches = latestBatches(root, 2);
        out(`连不上服务器（在 AI 工具的沙箱里这很正常）。消息由 hook 自动送到，已送到的全文在 ${RECEIVED_FILE}。`);
        out(batches.length > 0 ? `以下是最新的 ${batches.length} 批：\n\n${batches.join('\n\n---\n\n')}` : '还没有收到过消息。');
      }
      return 0;
    }
  }
}
