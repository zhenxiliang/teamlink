import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { recordFact } from '../src/connector/facts.ts';
import { tryLock, withLock } from '../src/connector/state.ts';
import { saveToOutbox } from '../src/connector/outbox.ts';

function local(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tl-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('文件锁：没有拿到锁不能继续改写；旧的释放函数不能删掉新锁', t => {
  const path = join(local(t), 'write.lock');
  const release = tryLock(path, 5000)!;
  assert.ok(release);
  let changed = false;
  assert.throws(() => withLock(path, () => { changed = true; }, 0), /锁/);
  assert.equal(changed, false);
  release();
  const second = tryLock(path, 5000)!;
  assert.ok(second);
  release();
  assert.equal(tryLock(path, 5000), null);
  second();
});

test('文件锁：活着的写入者不能只靠超时被抢走，进程崩溃留下的空目录可以恢复', t => {
  const path = join(local(t), 'write.lock');
  const release = tryLock(path, 5000)!;
  utimesSync(path, new Date(0), new Date(0));
  assert.equal(tryLock(path, 5000), null);
  release();
  mkdirSync(path);
  utimesSync(path, new Date(0), new Date(0));
  const recovered = tryLock(path, 5000);
  assert.ok(recovered);
  recovered();
});

test('团队事实：不同标题规整成同一文件名时保留原文，不把它当成更正', t => {
  const root = local(t);
  const record = (title: string, body: string) => recordFact(root, { title, body, recorder:'alice', basis:'checked' });
  const { fact } = record('接口/错误码', '404 表示不存在');
  const path = join(root, fact.file);
  const before = readFileSync(path);
  assert.throws(() => record('接口:错误码', '配置已变更'), /同名|文件名/);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(record('接口/错误码', '410 表示已删除').action, 'updated');
});

test('发件箱：同一毫秒连发和时钟回拨也按落盘顺序排队，暂存文件仅当前用户可读', t => {
  const root = local(t);
  let now = 1800000000000;
  t.mock.method(Date, 'now', () => now);
  const names: string[] = [];
  for (let i=0; i<12; i++) {
    if (i === 8) now -= 30_000;
    const path = saveToOutbox(root, { repoId: 'r', summary: String(i), to:['b'] });
    names.push(path);
  }
  assert.deepEqual([...names].sort(), names);
  assert.equal(statSync(names[0]).mode & 0o777, 0o600);
  assert.equal(readdirSync(join(root, '.team/outbox')).filter(f => f.endsWith('.json')).length, names.length);
});

test('多进程同一工作区：同时保存身份、离线消息和回看记录，不丢失或覆盖其他进程', async t => {
  const dir = local(t);
  const api = (name: string) => JSON.stringify(new URL(`../src/connector/${name}.ts`, import.meta.url).href);
  const body = `
    import { saveIdentity } from ${api('config')};
    import { saveToOutbox } from ${api('outbox')};
    import { saveItems } from ${api('received')};
    const id = process.argv[1];
    const server = 'https://node-' + id + '.invalid';
    saveIdentity({server, name:id, memberId:'m'+id, deviceId:'d'+id, privateKey:'fixture'});
    for (let i=0; i<3; i++) {
      const key = id + '-' + i;
      saveToOutbox(process.cwd(), {summary:key}, undefined, '.git');
      saveItems(process.cwd(), [{id:key, sender:id, summary:key, type:'message', createdAt:new Date().toISOString()}]);
    }
  `;
  const tasks = Array.from({ length: 8 }, (_, i) => promisify(execFile)(
    process.execPath, ['--input-type=module', '-e', body, String(i)],
    { cwd: dir, env: { ...process.env, HOME: dir, TEAMLINK_HOME: dir }, timeout: 30000 },
  ));
  const results = await Promise.allSettled(tasks);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const read = (path: string) => JSON.parse(readFileSync(join(dir, path), 'utf8'));
  assert.equal(Object.keys(read('identities.json')).length, tasks.length);
  const files = readdirSync(join(dir, '.team/outbox')).filter(f => f.endsWith('.json')).sort();
  assert.equal(files.length, tasks.length * 3);
  assert.equal(new Set(files.map(f => f.split('-')[0])).size, files.length);
  const summaries = files.map(f => read('.team/outbox/' + f).summary);
  const ids: string[] = read('.team/notices.json').map((v: { id: string }) => v.id);
  assert.equal(new Set(ids).size, files.length);
  assert.deepEqual([...summaries].sort(), ids.sort());
  for (let i = 0; i < tasks.length; i++) {
    assert.deepEqual(summaries.filter(s => s.startsWith(i + '-')), [i + '-0', i + '-1', i + '-2']);
  }
});
