// node bench/hot-paths.mjs [待测的 teamlink 目录]。只用内存库；每个场景先预热，建库和还原收件状态不计时。
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const load = (name) => import(pathToFileURL(resolve(root, 'src/server', name + '.ts')).href);
const { Store } = await load('db');
const { Engine, DEFAULT_CONFIG } = await load('engine');
const { repoStats } = await load('stats');
const size = 5000;
const results = {};
const now = Date.parse('2026-11-20T10:00:00Z');

function fixture() {
  const store = new Store(':memory:');
  store.clock = () => now;
  const engine = new Engine(store, { ...DEFAULT_CONFIG, log() {}, dataDir: root });
  const repo = store.addRepo('test://bench');
  const from = store.addMember('alice');
  const to = store.addMember('bob');
  const add = (i, type, summary, sender = from, recipient = to, reply = null) =>
    store.insertNotice({
      id: 'n_' + i.toString(16).padStart(10, '0'), repo_id: repo.id, sender_member_id: sender.id,
      sender_session_id: null, type, summary, claims: [], via: 'ai', to_names: [recipient.name],
      reply_to: reply, client_id: null, created_at: store.now(-60_000 + i),
    }, [recipient.id]);
  return { store, engine, repo, from, to, add };
}

function measure(label, repeat, fn, check, reset = () => {}) {
  const samples = [];
  for (let i = -3; i < repeat; i++) {
    const start = performance.now();
    const output = fn();
    const elapsed = performance.now() - start;
    check(output);
    reset();
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  const quantile = (p) => +samples[Math.ceil(samples.length * p) - 1].toFixed(4);
  results[label] = { runs: repeat, median_ms: quantile(0.5), p95_ms: quantile(0.95) };
}

function queue(n) {
  const { store, engine, repo, from, to, add } = fixture();
  const q = add(0, 'question', '部署时间？', to, from);
  const activity = { kind: 'activity', repoId: repo.id, sessionId: 's', tool: 'codex', acks: [] };
  engine.deliver(to, activity);
  const poll = () => engine.takeAnswers(to, { repoId: repo.id, question: q.id });
  const restore = () => store.run('UPDATE recipients SET delivered_at=NULL, delivered_session=NULL, attempts=0 WHERE delivered_at IS NOT NULL');
  store.transaction(() => {
    for (let i = 1; i <= n; i++) add(i, 'message', '第' + i + '条 ' + '队友同步的进展'.repeat(14));
  });
  measure('poll-empty/' + n, 25, poll, (r) => assert.deepEqual(r.ids, []));
  measure('activity/' + n, 25, () => engine.deliver(to, activity), (r) => {
    assert.ok(Buffer.byteLength(r.text) <= 8000);
    assert.equal(r.ids.length, r.items.length);
    if (n) {
      assert.equal(r.ids[0], 'n_0000000001');
      assert.ok(r.text.includes('另有 ' + (n - r.ids.length) + ' 条消息'));
    } else assert.equal(r.ids.length, 0);
  }, restore);
  if (n) {
    const a = add(n + 1, 'answer', '明天', from, to, q.id);
    measure('poll-hit/' + n, 25, poll, (r) => assert.deepEqual(r.ids, [a.id]), restore);
    measure('mixed/' + n, 15, () => engine.deliver(to, activity), r => {
      assert.equal(r.ids[0], a.id);
      assert.equal(r.ids[1], 'n_0000000001');
      assert.ok(Buffer.byteLength(r.text) <= 8000);
    }, restore);
    engine.deliver(to, activity);
    measure('pending/' + n, 15, () => engine.deliver(to, activity), r => {
      assert.deepEqual(r.ids, [], 'same sender waits for the previous batch');
    });
    restore();
    measure('inbox/' + n, 11, () => engine.inbox(to, repo.id, false), (r) => assert.equal(r.count, n + 1));
  }
  store.db.close();
}

function stats(n, dense) {
  const { store, repo, add } = fixture();
  store.transaction(() => {
    for (let i = 0; i < n; i++) {
      const key = i % 10 === 1 ? i - 1 : i;
      add(i, 'question', (dense ? '接口 service' : 'service') + key + ' module' + key + ' route' + key + ' field' + key + ' 的状态码？');
    }
  });
  measure((dense ? 'stats-dense/' : 'stats-sparse/') + n, 11, () => repoStats(store, repo, 7), (r) => {
    assert.equal(r.questions, n);
    assert.deepEqual(r.repeated.map((g) => g.count), dense ? [n] : [2, 2, 2, 2, 2]);
  });
  store.db.close();
}

queue(0);
queue(size);
stats(2500, false);
stats(2500, true);
console.log(JSON.stringify({ node: process.version, sqlite: process.versions.sqlite, os: process.platform, arch: process.arch, results }, null, 2));
