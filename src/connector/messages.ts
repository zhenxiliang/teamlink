// 消息、问答和团队事实的命令。只负责把终端参数转换成用例调用，以及呈现结果。

import { parseArgs } from 'node:util';
import { flow } from '../runtime/bridge.ts';
import type { NoticeItem } from '../shared/protocol.ts';
import { parse, USAGE_OF } from './arguments.ts';
import { call, ClientError, NetworkError } from './client.ts';
import { identityFor, readRepoConfig, REPO_CONFIG, repoRoot, worktree, type Worktree, type Identity, type RepoConfig } from './config.ts';
import { factLine, FACTS_DIR, loadFacts, recordFact, relatedFacts, searchFacts } from './facts.ts';
import { confirmAnswers, pollPort, sendPort } from './notify.ts';
import { flushOutbox, outboxCounts } from './outbox.ts';
import { clearBackoff } from './state.ts';
import { originOf } from './origin.ts';
import { findItem, latestBatches, NOTICES_FILE, RECEIVED_FILE } from './received.ts';

interface Ctx extends Worktree {
  cfg: RepoConfig;
  identity: Identity;
}

function context(cwd: string): Ctx {
  const tree = worktree(cwd);
  if (!tree) throw new Error('当前目录不在 git 仓库里');
  const cfg = readRepoConfig(tree.root);
  if (!cfg) throw new Error(`仓库根目录没有 ${REPO_CONFIG}，先运行 teamlink link`);
  const identity = identityFor(cfg.server);
  if (!identity) throw new Error(`本机还没有加入 ${cfg.server}，先运行 teamlink setup`);
  return { ...tree, cfg, identity };
}

/**
 * 回答号锁定原文；提问号指向最新回答。不能用本机碰巧收到的旧回答遮住新更正。
 * 断网时允许读本机历史；拒绝授权或服务器否认记录时不能回落到历史。
 */
async function sourceOf(root: string, cfg: RepoConfig, identity: Identity, id: string): Promise<NoticeItem> {
  const local = findItem(root, id);
  if (local?.id === id) return local;
  const manual = '把事实内容直接写在主题后面，再加 --basis 本人确认 或 查证过';
  try {
    return await call(cfg.server, identity, 'notice', { repoId: cfg.repoId, id }, 8000);
  } catch (e) {
    if (local && e instanceof NetworkError) {
      process.stderr.write('离线：使用本机收到的回答，无法核实是否有更新的更正。\n');
      return local;
    }
    if (e instanceof NetworkError) throw new Error(`本机存档（${NOTICES_FILE}）里没有 ${id}，又连不上服务器（在 AI 工具的沙箱里这很正常）：${manual}`);
    if (e instanceof ClientError && e.status === 404 && e.message.includes('没有这个接口')) throw new Error(`服务器还不支持按通知号查（请管理员升级服务器）：${manual}`);
    throw e;
  }
}

/** An explicit retry must not depend on whether a hook is enabled. */
export async function runRetry(cwd: string, out: (s: string) => void): Promise<number> {
  const { root, cfg, identity, stateDir } = context(cwd);
  const r = await flushOutbox(root, cfg, identity, Date.now() + 30_000, stateDir);
  const { pending } = outboxCounts(root);
  const rejected = r.notes.filter(note => note.kind === 'rejected').length;
  out(`补发成功 ${r.sent} 条，退回 ${rejected} 条，待发 ${pending} 条。`);
  for (const note of r.notes) out(note.text);
  if (r.networkError || r.stopped) throw new Error(r.networkError || r.stopped);
  if (r.sent || rejected) clearBackoff(stateDir);
  if (rejected) throw new Error('请检查 .team/outbox/failed/ 原件。');
  if (pending) throw new Error('仍有消息在队列中，可能正由另一个会话补发。');
  return 0;
}

export async function runMessage(
  cmd: 'notify' | 'ask' | 'reply' | 'fact' | 'facts' | 'inbox' | 'pending' | 'replies' | 'thread',
  rest: string[], cwd: string, out: (s: string) => void, flushed: () => Promise<void>,
): Promise<number> {
  // Node handles the platform's argument grammar. Rattle owns the command
  // sequence, including ask/--wait, reply attribution and fact selection.
  let fields: object = {};
  if ((cmd === 'ask' || cmd === 'reply') && rest.includes('--track')) {
    fields = { track: true };
    rest = rest.filter(arg => arg !== '--track');
  }
  if (cmd === 'notify') {
    fields = parse(cmd, () => parseArgs({ args: rest, options: {
      to: { type: 'string', multiple: true, default: [] },
      summary: { type: 'string', default: '' },
      track: { type: 'boolean' },
      claim: { type: 'string', multiple: true, default: [] },
      type: { type: 'string' }, // old hook instructions used --type
    } }).values);
  } else if (cmd === 'inbox') {
    fields = parse(cmd, () => parseArgs({ args: rest, options: { all: { type: 'boolean' } } }).values);
  }
  let current: Ctx | undefined;
  let sending: ReturnType<typeof sendPort> | undefined;
  let waiting: ReturnType<typeof pollPort> | undefined;
  const via = originOf();
  await flow('command', { ...fields, args: rest, action: cmd, via, dir: FACTS_DIR, received: RECEIVED_FILE, usage: USAGE_OF[cmd] },
    async (effect, value) => {
      if (effect === 'print' && typeof value === 'string') return out(value);
      if (effect === 'fact-sources' && cmd === 'facts') {
        const root = repoRoot(cwd);
        if (!root) throw new Error('当前目录不在 git 仓库里');
        return loadFacts(root).map(({title,source,file})=>({title,source,file})).sort((a,b)=>Buffer.compare(Buffer.from(a.file),Buffer.from(b.file)));
      }
      if (effect === 'facts' && cmd === 'facts') {
        const root = repoRoot(cwd);
        if (!root) throw new Error('当前目录不在 git 仓库里');
        const { exact, facts } = searchFacts(root, rest);
        return { exact, lines: facts.map(factLine) };
      }
      const { root, cfg, identity } = current ??= context(cwd);
      if (effect === 'source-status' && cmd === 'facts' && typeof value === 'string') {
        try {
          return await call(cfg.server, identity, 'sources', { repoId: cfg.repoId, ids: value }, 8000);
        } catch (e) {
          if (e instanceof NetworkError) throw new Error('离线，无法核对最新出处。普通 teamlink facts 仍可读取本机记录。');
          if (e instanceof ClientError && e.status === 404) throw new Error('无法核对出处，请确认仓库和服务器版本。');
          throw e;
        }
      }
      if (effect === 'inspect' && (cmd === 'pending' || cmd === 'replies' || cmd === 'thread') && value.kind === cmd) {
        const repoId = cfg.repoId;
        try {
          return cmd !== 'thread'
            ? await call(cfg.server, identity, cmd, { repoId, direction: value.direction, page: value.page, limit: value.limit }, 8000)
            : await call(cfg.server, identity, cmd, { repoId, id: value.id }, 8000);
        } catch (e) {
          if (e instanceof NetworkError) throw new Error('无法连接服务器，不能确认最新进度；不要把离线当作没有待答问题。');
          if (e instanceof ClientError && e.status === 404 && e.message.includes('没有这个接口')) {
            throw new Error('服务器还不支持对话追踪，请先更新服务器。原有收发仍可用。');
          }
          throw e;
        }
      }
      if (effect === 'known' && cmd === 'ask') {
        return relatedFacts(root, value).map(f => ({ line: factLine(f), file: f.file }));
      }
      if (['snapshot', 'publish', 'enqueue'].includes(effect) && (cmd === 'notify' || cmd === 'ask' || cmd === 'reply')) {
        const expected = ({ notify: 'message', ask: 'question', reply: 'answer' } as const)[cmd];
        sending ??= sendPort(root, cfg, identity, expected, via, current);
        return sending.handle(effect, value);
      }
      const sentId = sending?.response?.id;
      if (effect === 'poll' && cmd === 'ask' && sentId && value.id === sentId && value.ms > 0 && value.ms <= 3600000) {
        waiting ??= pollPort(root, cfg, identity, sentId, value.ms);
        return waiting.poll(value);
      }
      const toAck = waiting?.received;
      if (effect === 'confirm' && cmd === 'ask' && toAck && JSON.stringify(value) === JSON.stringify(toAck)) {
        await flushed();
        await confirmAnswers(cfg, identity, toAck);
        waiting = undefined;
        return;
      }
      if (effect === 'record' && cmd === 'fact') {
        const from = value.from ? await sourceOf(root, cfg, identity, value.from) : null;
        const r = recordFact(root, { title: value.title, body: value.body, from, basis: value.basis ?? undefined, recorder: identity.name });
        return { action: r.action, file: r.fact.file, basis: r.fact.basis, source: r.fact.source };
      }
      if (effect === 'inbox' && cmd === 'inbox') {
        try {
          const q = { repoId: cfg.repoId, ...(value ? { all: '1' } : {}) };
          out((await call(cfg.server, identity, 'inbox', q, 8000)).text);
          return { printed: true };
        } catch (e) {
          if (!(e instanceof NetworkError)) throw e;
          return { batches: latestBatches(root, 2) };
        }
      }
      throw new Error('该命令不支持请求的操作');
    });
  return 0;
}
