// 算法回归：用全量拼接、逐对比较的朴素实现做对照；不把机器速度写进断言。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/server/db.ts';
import { DEFAULT_CONFIG, Engine } from '../src/server/engine.ts';
import { Mailbox } from '../src/server/mailbox.ts';
import { repeatedQuestions } from '../src/server/stats.ts';
import { HEADER, renderBatch, renderEntry, renderTeammates, type RenderItem } from '../src/shared/render.ts';
import { grams, similarity } from '../src/shared/similar.ts';

type Question = { summary: string; asker: string };

function exhaustive(qs: Question[]) {
  const sets = qs.map((q) => grams(q.summary));
  const seen = new Set<number>();
  const groups: ReturnType<typeof repeatedQuestions> = [];
  for (let i = 0; i < qs.length; i++) {
    if (seen.has(i)) continue;
    const members = [i];
    seen.add(i);
    for (const current of members) {
      for (let j = 0; j < qs.length; j++) {
        if (seen.has(j) || similarity(sets[current], sets[j]) < 0.5) continue;
        seen.add(j);
        members.push(j);
      }
    }
    members.sort((a, b) => a - b);
    if (members.length > 1) groups.push({
      summary: qs[i].summary, count: members.length, askers: [...new Set(members.map((j) => qs[j].asker))],
    });
  }
  return groups.sort((a, b) => b.count - a.count).slice(0, 5);
}

test('统计：倒排筛选与逐对穷举相同（空集、阈值相等、传递合并、同分、不同长度）', () => {
  let seed = 713;
  const pick = (n: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor(n * seed / 2 ** 32);
  };
  const words = ['审批', '限额', '手续费', '本地接口', '交易所', '加班', '怎么', '现在', 'FAQ', 'api', 'coin', 'usdt', 'service', 'xx', 'yy', 'zz'];
  for (let k = 0; k < 120; k++) {
    const titles = ['xx yy', 'yy zz', 'zz aa', '', '是什么？', 'how is it', '状态码', '状态码'];
    for (let i = 0; i < 45; i++) {
      titles.push(Array.from({ length: pick(12) }, () => words[pick(words.length)]).join(' '));
    }
    const qs = titles.map((summary) => ({ summary, asker: String(pick(8)) }));
    assert.deepEqual(repeatedQuestions(qs), exhaustive(qs), '语料 ' + k);
  }
});

test('渲染：增量字节计算和全量 UTF-8 拼接一致，不提前读放不下的条目之后的正文', () => {
  const others = ['小王', 'alex'];
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const tag = 'team-notices-12345678';
  const team = renderTeammates([], now, others);
  const full = (lines: string[], rest: number) => [
    '<' + tag + '>', HEADER, ...lines, ...(rest ? ['另有 ' + rest + ' 条消息，下次操作时送到。'] : []), team, '</' + tag + '>',
  ].join('\n');
  for (const total of [1, 2, 10, 11, 12, 100, 101, 127]) {
    const items: RenderItem[] = Array.from({ length: total }, (_, i) => ({
      id: 'n_' + i, type: i % 7 ? 'message' : 'question', sender: '甲',
      summary: ('可用 👩‍💻\n[1] x').repeat(1 + i % 6), claims: [],
    }));
    for (const budgetBytes of [300, 450, 650, 1000, 2013, 7978, 8000, Infinity]) {
      const lines: string[] = [];
      for (const item of items) {
        const line = renderEntry(item, lines.length + 1);
        if (lines.length && Buffer.byteLength(full([...lines, line], total - lines.length - 1)) > budgetBytes) break;
        lines.push(line);
      }
      let reads = 0;
      const result = renderBatch({ items: { length: total, at(i) { reads++; return items[i]; } }, now, others, budgetBytes, nonce: '12345678' });
      assert.equal(result.text, full(lines, total - lines.length));
      assert.equal(result.included, lines.length);
      assert.equal(reads, Math.min(total, result.included + 1));
    }
  }
});

test('队列：越过别的在线会话持有的长前缀；只读预算附近的正文，剩余条数和确认严格对应', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  store.clock = () => Date.parse('2026-11-20T00:00:00.000Z');
  const engine = new Engine(store, { ...DEFAULT_CONFIG, dataDir: '.', log() {} });
  const repoId = store.addRepo('test://queue').id;
  const other = store.addRepo('test://different').id;
  const from = store.addMember('a');
  const to = store.addMember('b');
  store.startSession('codex:held', to.id, repoId, 'codex');
  const entries: string[] = [];
  store.transaction(() => {
    for (let i = 0; i < 2000; i++) {
      const id = 'n_' + i;
      const repo = i % 11 === 0 ? other : repoId;
      store.insertNotice({
        id, type: 'message', repo_id: repo, sender_member_id: from.id, sender_session_id: null,
        summary: '第' + i + '条消息，不能越序。'.repeat(4), claims: [], to_names: [to.name],
        reply_to: null, client_id: null, created_at: store.now(), via: 'ai',
      }, [to.id]);
      if (i < 700) store.handOut(id, to.id, 'codex:held', false);
      else if (repo === repoId) entries.push(id);
    }
  });
  const pages = t.mock.method(Mailbox.prototype, 'page');
  const sessions = t.mock.method(Mailbox.prototype, 'liveSessions');
  const input = { repoId, tool: 'codex', sessionId: 'fresh', kind: 'activity', acks: [] } as const;
  const first = engine.deliver(to, { ...input, acks: [] });
  assert.ok(first.ids.length > 16 && first.ids.length < entries.length);
  assert.deepEqual(first.ids, entries.slice(0, first.ids.length));
  assert.deepEqual(first.items?.map((item) => item.id), first.ids);
  assert.ok(first.text.includes('另有 ' + (entries.length - first.ids.length) + ' 条消息'));
  assert.ok(Buffer.byteLength(first.text) <= 8000);
  assert.equal(sessions.mock.callCount(), 1, '不对每个收件记录单独查会话');
  const fetched = pages.mock.calls.reduce((count, call) => count + call.arguments[0].length, 0);
  assert.ok(fetched <= first.ids.length + 16, '不得加载整个积压队列的正文');
  assert.deepEqual(engine.deliver(to, { ...input, acks: [] }).ids, [], '前一批还在路上');
  const next = engine.deliver(to, { ...input, acks: first.ids });
  assert.equal(next.ids[0], entries[first.ids.length]);
  assert.equal(store.all('SELECT 1 FROM recipients WHERE acked_at IS NOT NULL').length, first.ids.length);
});

test('队列：获取正文失败时会话、确认、交出都随事务一起回滚', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const engine = new Engine(store, { ...DEFAULT_CONFIG, dataDir: '.', log() {} });
  const repoId = store.addRepo('test://rollback').id;
  const from = store.addMember('aa');
  const to = store.addMember('bb');
  const send = (summary: string) => engine.send(from, { repoId, sessionKey: null, to: [to.name], summary, clientId: null, replyTo: null }).id;
  const first = send('已经交出去的');
  store.handOut(first, to.id, 'codex:before', false);
  const second = send('这次要交出去的');
  const page = t.mock.method(Mailbox.prototype, 'page', () => { throw new Error('模拟正文加载失败'); });
  const deliver = () => engine.deliver(to, { repoId, tool: 'codex', sessionId: 'after', kind: 'activity', acks: [first] });
  assert.throws(deliver, /正文加载失败/);
  assert.equal(store.session('codex:after'), undefined);
  assert.equal(store.all('SELECT 1 FROM recipients WHERE acked_at IS NOT NULL').length, 0);
  assert.equal(store.all('SELECT 1 FROM recipients WHERE delivered_at IS NOT NULL').length, 1);
  page.mock.restore();
  assert.deepEqual(deliver().ids, [second]);
});
