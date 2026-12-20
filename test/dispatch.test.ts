// 两个独立 SQLite 连接：精确地把另一条提交排在本次 BEGIN IMMEDIATE 之前，不依赖机器速度。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ApiError, type SendInput } from '../src/server/engine.ts';
import { openEngine } from '../src/server/main.ts';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'teamlink-dispatch-'));
  const log: string[] = [];
  const config = { log: (s: string) => log.push(s), sendLimit: 1 };
  const one = openEngine(dir, config);
  const two = openEngine(dir, config);
  t.after(() => {
    one.store.db.close();
    two.store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const from = one.store.addMember('alice');
  const bob = one.store.addMember('bob');
  const repoId = one.addRepo('test://repo').id;
  const msg: SendInput = { repoId, sessionKey: null, to: ['bob'], replyTo: null, summary: '明天合并', clientId: '11111111' };
  const beforeLock = (fn: () => void) => {
    const begin = one.store.transaction.bind(one.store);
    one.store.transaction = (action) => {
      one.store.transaction = begin;
      fn();
      return begin(action);
    };
  };
  return { one, two, from, bob, msg, log, beforeLock };
}

test('发送：另一连接先提交了同一个 clientId，本次应返回同一个回执；不占第二次限额', (t) => {
  const { one, two, from, msg, log, beforeLock } = setup(t);
  let first = '';
  beforeLock(() => { first = two.send(from, msg).id; });
  const second = one.send(from, msg);
  assert.equal(second.id, first);
  assert.deepEqual(second.recipients, ['bob']);
  assert.equal(one.store.all('SELECT id FROM notices').length, 1);
  assert.equal(log.filter((s) => s.includes(' notice_sent ')).length, 1);
});

test('发送：另一连接在这次拿写锁前用完限额，不能多写一条', (t) => {
  const { one, two, from, msg, beforeLock } = setup(t);
  beforeLock(() => { two.send(from, { ...msg, clientId: '22222222' }); });
  assert.throws(() => one.send(from, msg), (e) => e instanceof ApiError && e.status === 429);
  assert.equal(one.store.all('SELECT * FROM recipients').length, 1);
});

test('发送：另一连接在写入前移走了收件人，不能留下无人可收的通知', (t) => {
  const { one, two, from, msg, beforeLock } = setup(t);
  beforeLock(() => { two.removeMember('bob'); });
  assert.throws(() => one.send(from, msg), /找不到成员/);
  assert.equal(one.store.all('SELECT id FROM notices').length, 0);
});

test('发送：收件记录失败时整个事务回滚，不记成功日志、不消耗 clientId', (t) => {
  const { one, from, msg, log } = setup(t);
  one.store.db.exec("CREATE TEMP TRIGGER fail_delivery BEFORE INSERT ON recipients BEGIN SELECT RAISE(ABORT, '写入失败'); END");
  assert.throws(() => one.send(from, msg), /写入失败/);
  assert.equal(one.store.all('SELECT id FROM notices').length, 0);
  assert.ok(!log.some((s) => s.includes(' notice_sent ')));
  one.store.db.exec('DROP TRIGGER fail_delivery');
  assert.deepEqual(one.send(from, msg).recipients, ['bob']);
});

test('发送：跨仓库误用同一个 clientId，不拿另一个仓库的回执冒充成功', (t) => {
  const { one, from, msg } = setup(t);
  one.send(from, msg);
  const repoId = one.addRepo('test://other').id;
  assert.throws(() => one.send(from, { ...msg, repoId }), (e) => e instanceof ApiError && e.status === 400);
  assert.equal(one.store.all('SELECT id FROM notices').length, 1);
});
