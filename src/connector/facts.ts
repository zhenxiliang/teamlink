// 团队事实：队友之间问出来的、长期有效的事实（限额、口径、错误码、环境约定），记进仓库里的 docs/team-facts/。
//
// 为什么记在仓库里、不记在服务器上：
// - 跟着改动一起提交，经过 PR 审查才进主干：AI 记错的、过期的，有人把关；
// - 合并以后谁的 AI 都能直接读到，不需要 teamlink，也不用联网；服务器照旧不读仓库，消息照旧 30 天删掉。
// 为什么一条一个文件、文件名就是主题：
// - 几个人的 AI 在各自的分支上同时记，互不冲突；同一个主题再记一次就是更正，原来的内容挪到“以前”；
// - ls 一下就是目录，grep 一下就能搜。
// 只收本人写的、本人确认的、查证过的：推测进了团队事实，之后每个 AI 都会把它当真。

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Basis, NoticeItem } from '../shared/protocol.ts';
import { BASIS_LABEL, MAX_SUMMARY_CHARS } from '../shared/protocol.ts';
import { withLock, writeAtomic } from '../shared/files.ts';
import { excerpt, normalizeText } from '../shared/render.ts';
import { reviewFact } from '../shared/review.ts';
import { core } from '../runtime/bridge.ts';
import { vocabulary } from '../shared/similar.ts';

import { FACTS_DIR } from './config.ts';

export { FACTS_DIR } from './config.ts';
const README = 'README.md';
export const MAX_TITLE_CHARS = 40;
export const MAX_FACT_CHARS = MAX_SUMMARY_CHARS;
/** 文件末尾的几行出处；正文里恰好以这样开头的行会被改写，免得读回来时被当成出处。 */
const META = /^- (依据|来源|记录|以前)：(.*)$/;

/** 团队事实的依据：本人写的（对方本人在终端里写的），或者回答时的依据。 */
export type FactBasis = 'person' | Basis;
export const FACT_BASIS_LABEL: Record<FactBasis, string> = { person: '本人写的', ...BASIS_LABEL };

export interface Fact {
  title: string;
  body: string;
  /** 依据的文字（本人写的、本人确认、查证过；手写的文件可能是空串）。 */
  basis: string;
  /** 来源：谁说的，什么时候，哪条消息。 */
  source: string;
  /** 记录：谁记的，哪天。 */
  recorded: string;
  /** 更正以前的内容，新的在前。 */
  history: string[];
  /** 相对仓库根目录的路径。 */
  file: string;
}

const README_TEXT = `# 团队事实

这里每个文件是一条团队事实：队友之间问出来的、长期有效、读代码读不到的事实（限额、口径、错误码、环境约定）。
文件名就是主题，正文是事实，最后几行是出处：依据（本人写的、本人确认、查证过）、来源（谁说的、哪条消息）、谁记的。

- AI 问队友之前先查这里（\`teamlink facts 关键词\`），有了就不用问。
- 用 \`teamlink fact "主题" --from 通知号\` 记，跟着改动一起提交、一起审查。推测不记，临时进度不记，代码里读得到的不记。
- 同一个主题再记一次就是更正，原来的内容挪到“以前”。过期了直接删掉文件（git 里有历史）。可以直接编辑。
`;

const today = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** 主题当文件名：去掉路径和 shell 里麻烦的字符，空白换成 -。 */
export function factFileName(title: string): string {
  return core('facts', { action: 'filename', title });
}

export function factTitleError(title: string): string | null {
  return core('facts', { action: 'title', title });
}

/** 读一个事实文件：第一行 # 主题，最后一段是出处，中间是正文。手写的、没有出处的也能读。 */
export function parseFact(text: string, file: string): Fact {
  const lines = text.replace(/\r\n|\r/g, '\n').trimEnd().split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  const title = first >= 0 && lines[first].startsWith('# ') ? lines[first].slice(2).trim() : '';
  let end = lines.length;
  while (end > 0 && META.test(lines[end - 1])) end--;
  const meta = lines.slice(end).map((l) => META.exec(l) as RegExpExecArray);
  const field = (k: string) => meta.find((m) => m[1] === k)?.[2].trim() ?? '';
  const body = lines
    .slice(title ? first + 1 : 0, end)
    .join('\n')
    .trim();
  return {
    title: title || file.replace(/^.*\//, '').replace(/\.md$/, ''),
    body,
    basis: field('依据'),
    source: field('来源'),
    recorded: field('记录'),
    history: meta.filter((m) => m[1] === '以前').map((m) => m[2].trim()),
    file,
  };
}

export function renderFact(f: Omit<Fact, 'file'>): string {
  const meta = [`- 依据：${f.basis}`, `- 来源：${f.source}`, `- 记录：${f.recorded}`, ...f.history.map((h) => `- 以前：${h}`)];
  return `# ${f.title}\n\n${f.body}\n\n${meta.join('\n')}\n`;
}

export interface FactInput {
  title: string;
  /** 事实本身；不写就用 from 那条消息的原文。 */
  body?: string;
  /** 从哪条消息记的（回答或者消息）。 */
  from?: NoticeItem | null;
  /** 记录的人自己的依据：不带 from、或者 from 没写依据时才用得上；from 自己带着依据的以它为准，写得不一样会报错。 */
  basis?: Basis;
  /** 记录人（本机的成员名）。 */
  recorder: string;
  now?: Date;
}

export interface Recorded {
  action: 'created' | 'updated' | 'unchanged';
  fact: Fact;
}

// 内核决定内容、依据和更正历史；宿主负责正则审核、同文件串行化、Markdown 与文件系统。
export function recordFact(root: string, input: FactInput): Recorded {
  const { stem, fact } = core<{ stem: string; fact: Omit<Fact, 'file'> }>('facts', {
    ...input, action: 'prepare', date: today(input.now ?? new Date()), now: undefined,
  });
  if (!stem || stem.includes('/') || stem.includes('\\') || stem.startsWith('.')) throw new Error('无效的事实文件名');
  const reasons = reviewFact([fact.title, fact.body]);
  if (reasons.length > 0) throw new Error(`没有记：里面有${reasons.join('、')}。团队事实会提交进仓库、之后每个 AI 都会读，这类内容不能放进去`);
  const dir = join(root, FACTS_DIR);
  const file = `${FACTS_DIR}/${stem}.md`;
  const path = join(root, file);
  return withLock(path + '.lock', () => {
    let action: Recorded['action'] = 'created';
    if (existsSync(path)) {
      const old = parseFact(readFileSync(path, 'utf8'), file);
      const history = core<string[] | null>('facts', { action: 'revise', old, fact });
      if (!history) return { action: 'unchanged', fact: old };
      fact.history = history;
      action = 'updated';
    }
    try { writeFileSync(join(dir, README), README_TEXT, { flag: 'wx' }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    writeAtomic(path, renderFact(fact), 0o644, true);
    return { action, fact: { ...fact, file } };
  });
}

/** 仓库里全部团队事实，按主题排序。 */
export function loadFacts(root: string): Fact[] {
  const dir = join(root, FACTS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== README)
    .map((f) => parseFact(readFileSync(join(dir, f), 'utf8'), `${FACTS_DIR}/${f}`))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh'));
}

/** 列表里的一行：主题、摘录、依据 · 谁说的 · 哪天记的。 */
export function factLine(f: Fact): string {
  const who = f.source.split('，')[0];
  const day = f.recorded.split('，')[1] ?? '';
  const meta = [f.basis, who, day].filter(Boolean).join(' · ');
  const name = `${FACTS_DIR}/${factFileName(f.title)}.md` === f.file ? '' : `（${f.file}）`;
  return `- ${normalizeText(f.title, true)}${name}：${excerpt(f.body, 80)}${meta ? `（${meta}）` : ''}`;
}

function ranked(facts: Fact[], query: string, action: 'related' | 'search') {
  if (!facts.length) return [];
  const encode = vocabulary();
  const question = encode(query);
  const docs = facts.map(f => ({ title: encode(f.title), all: action === 'search' ? encode(f.title + ' ' + f.body) : undefined }));
  const ids = core<number[]>('knowledge', { action, question, docs });
  return ids.map(id => facts[id]);
}

/**
 * ask 之前查：问的就是某条团队事实的主题时，把它拦下来。最像的在前，最多 3 条。
 * 两个条件都要满足：主题几乎都出现在问题里，而且问题里说的主要就是这个主题。只看前一条会乱拦：
 * 有一条“下单限额”，“你那边下单限额的接口改完了吗”“用户说下单限额要改成按子账户算，你同意吗”就都发不出去，
 * 而问进度、问对方的决定正是该问的。问题里别的内容一多就放行：漏了顶多多问一次，拦错了会挡住该问的问题。
 */
export function relatedFacts(root: string, question: string): Fact[] {
  return ranked(loadFacts(root), question, 'related');
}

/**
 * teamlink facts 关键词：先按字面找（每个关键词都要出现在主题或正文里，不分大小写）；
 * 一条都没有时，再按意思相近找（AI 常把整句问题当关键词），并说明是“可能相关”。
 */
export function searchFacts(root: string, keywords: string[]): { exact: boolean; facts: Fact[] } {
  const all = loadFacts(root);
  const words = keywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) return { exact: true, facts: all };
  const hay = (f: Fact) => `${f.title}\n${f.body}`.toLowerCase();
  const exact = all.filter((f) => words.every((w) => hay(f).includes(w)));
  if (exact.length > 0) return { exact: true, facts: exact };
  return { exact: false, facts: ranked(all, words.join(' '), 'search') };
}
