// 发件箱、回执和盯住一个问题等回答的边界。假服务器只监听回环地址。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runHook } from '../src/connector/hook.ts';
import { identityFor } from '../src/connector/config.ts';
import { confirmAnswers, waitForAnswer } from '../src/connector/notify.ts';
import { saveToOutbox } from '../src/connector/outbox.ts';
import { findItem, saveItems } from '../src/connector/received.ts';
import { claimNotes, pendingAcks, saveAcks, saveNotes } from '../src/connector/state.ts';
import { MAX_ACKS, type NoticeItem } from '../src/shared/protocol.ts';
import { as, devAt, devs, fails, hook, offline, received, stop, engine, fresh, hookLog, memberId, outbox, postTool, reply, repoId, server, startStub, stateDir, tmp } from './helpers.ts';

test('补发：HTTP 200 但没有有效回执时保留原件和 clientId；拿到回执才删除', async (t) => {
  const stub = await startStub();
  t.after(() => stub.close());
  const d = devAt('broken-receipt', stub.url);
  const path = saveToOutbox(d.dir, { repoId, to: ['bob'], summary: '合并时间' });
  const before = readFileSync(path, 'utf8');
  const empty = { text: '', messagesText: '', ids: [], types: [], hasMessages: false };
  for (const body of [{}, null, { id: '', recipients: ['bob'], presence: [] }, { id: 'n_test', recipients: [3] }]) {
    stub.respond = (res, hit) => reply(res, 200, hit.endsWith('/notices') ? body : empty);
    await postTool(d, 'bad-receipt');
    assert.equal(outbox(d).length, 1);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
  assert.match(hookLog(d), /回执/);
  stub.respond = (res, hit) => reply(res, 200, hit.endsWith('/notices') ? { id: 'n_test', recipients: ['bob'], presence: [] } : empty);
  await postTool(d, 'bad-receipt');
  assert.deepEqual(outbox(d), []);
});

test('hook：成功状态码但响应残缺时，不清空本地等待确认的 ID，也不确认没有输出的消息', async (t) => {
  const stub = await startStub();
  t.after(() => stub.close());
  const d = devAt('broken-delivery', stub.url);
  const dir = stateDir(d);
  saveAcks(dir, ['n_kept']);
  for (const body of [{}, { text: '', hasMessages: true, ids: ['n_new'], types: ['message'] }]) {
    stub.respond = (res) => reply(res, 200, body);
    assert.equal(await postTool(d, 'bad-response'), '');
    assert.deepEqual(pendingAcks(dir).ids, ['n_kept']);
  }
  stub.respond = (res) => reply(res, 200, { text: '', messagesText: '', ids: [], types: [], hasMessages: false });
  await postTool(d, 'bad-response');
  assert.deepEqual(pendingAcks(dir).ids, []);
});

test('等回答：每个请求只拿剩余时间，到期不再发起一次完整的请求', async (t) => {
  const stub = await startStub();
  t.after(() => stub.close());
  const d = devAt('slow-answer', stub.url);
  process.env.TEAMLINK_HOME = d.home;
  stub.respond = (res) => reply(res, 200, { ids: [], text: '', online: true });
  const real = AbortSignal.timeout.bind(AbortSignal);
  const limits: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    limits.push(ms);
    return real(ms);
  });
  const result = await waitForAnswer(d.dir, { repoId, server: stub.url }, identityFor(stub.url)!, 'n_question', 'bob', 150);
  assert.match(result.text, /还没回答/);
  assert.equal(stub.hits.length, 1);
  assert.ok(limits.length > 0 && limits.every((ms) => ms > 0 && ms <= 150), JSON.stringify(limits));
});

test('等回答：一批超过单请求确认上限，输出后全部确认，下一轮 hook 不重发尾巴', async () => {
  fresh();
  process.env.TEAMLINK_HOME = devs.alice.home;
  const member = engine.store.member(memberId('alice'))!;
  const other = memberId('bob');
  const question = engine.send(member, { repoId, sessionKey: null, type: 'question', summary: '确认时间？', to: ['bob'], clientId: null, replyTo: null });
  engine.store.transaction(() => {
    for (let i = 0; i <= MAX_ACKS; i++) {
      engine.store.insertNotice({
        id: 'n_answer_' + i, repo_id: repoId, sender_member_id: other, sender_session_id: null,
        type: 'answer', summary: '回复' + i, claims: [], to_names: ['alice'], reply_to: question.id,
        client_id: null, created_at: engine.store.now(), via: 'ai',
      }, [member.id]);
    }
  });
  const got = engine.takeAnswers(member, { repoId, question: question.id });
  assert.equal(got.ids.length, MAX_ACKS + 1);
  await confirmAnswers({ repoId, server: server.url }, identityFor(server.url)!, got.ids);
  assert.deepEqual(engine.takeAnswers(member, { repoId, question: question.id }).ids, []);
});

test('存档：同一毫秒内原回答和更正一起到，按提问号找的结果与服务器一致；旧回答重发不能盖过更正', () => {
  const root = join(tmp, 'same-ms');
  const first: NoticeItem = {
    id: 'n_first', sender: 'alice', type: 'answer', summary: '原回答', replyTo: { id: 'n_q', question: '时间？' },
    via: 'ai', basis: 'checked', createdAt: '2026-11-21T00:00:00.000Z',
  };
  const correction = { ...first, id: 'n_last', summary: '更正' };
  saveItems(root, [first, correction]);
  assert.equal(findItem(root, 'n_q')?.id, 'n_last');
  saveItems(root, [first]);
  assert.equal(findItem(root, 'n_q')?.id, 'n_last');
  assert.equal(findItem(root, 'n_first')?.id, 'n_first');
});

test('补发结果：活的领取者互斥、异常退出可回收、终端写入失败不吞掉退回说明', async t => {
  const stub = await startStub();
  t.after(() => stub.close());
  const d = devAt('dropped-output', stub.url);
  process.env.TEAMLINK_HOME = d.home;
  const dir = stateDir(d);
  const notes = [{ kind: 'rejected' as const, text: '退回说明仅应成功交付一次' }];
  saveNotes(dir, notes);
  const claim = claimNotes(dir);
  assert.deepEqual(claim.notes, notes);
  assert.deepEqual(claimNotes(dir).notes, []);
  claim.release();
  const sub = join(dir, 'results');
  const path = join(sub, readdirSync(sub)[0]);
  renameSync(path, path + '.taking-99999999');
  const batch = { text: '已送达的正文', messagesText: '正文', ids: ['n_to_ack'], types: ['message'], hasMessages: true };
  stub.respond = res => reply(res, 200, batch);
  const input = JSON.stringify({ session_id: 'note-output', cwd: d.dir });
  await assert.rejects(runHook('post-tool', 'codex', input, d.dir, text => {
    assert.match(text, /退回说明/);
    throw new Error('终端断开');
  }), /终端断开/);
  assert.deepEqual(pendingAcks(dir).ids, []);
  const out = await runHook('post-tool', 'codex', input, d.dir);
  assert.match(out, /退回说明/);
  assert.match(out, /已送达的正文/);
  assert.deepEqual(pendingAcks(dir).ids, batch.ids);
  assert.deepEqual(readdirSync(sub), []);
  assert.doesNotMatch(await runHook('post-tool', 'codex', input, d.dir), /退回说明/);
});

test('工作区改连另一地址：不转发旧身份的正文或本地元数据，切回后原编号仍能补发', async t => {
  const origin = await startStub();
  const other = await startStub();
  t.after(async () => { await origin.close(); await other.close(); });
  const d = devAt('scope-switch', origin.url);
  const empty = { text: '', messagesText: '', ids: [], types: [], hasMessages: false };
  other.respond = res => reply(res, 200, empty);
  const bodies: Record<string, unknown>[] = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/notices')) bodies.push(JSON.parse(String(init.body)));
    return original(url, init);
  });
  await offline(() => as(d, 'notify', '--to', 'bob', '--summary', '只应在原团队出现'));
  const file = join(d.dir, '.team/outbox', outbox(d)[0]);
  const before = readFileSync(file, 'utf8');
  devAt(d.name, other.url);
  const output = await postTool(d, 'switch');
  assert.doesNotMatch(output, /只应在原团队/);
  assert.deepEqual(other.hits, ['POST /api/v2/activity']);
  assert.equal(readFileSync(file, 'utf8'), before);
  devAt(d.name, origin.url);
  origin.respond = (res, hit) => reply(res, 200, hit.endsWith('/notices') ? { id:'n_ok', recipients:['bob'], presence:[] } : empty);
  await postTool(d, 'switch');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].clientId, JSON.parse(before).clientId);
  assert.equal(bodies[0].summary, '只应在原团队出现');
  assert.equal(Object.hasOwn(bodies[0], '_local'), false);
  assert.deepEqual(outbox(d), []);
});

test('无协议头的模拟旧服务：只访问 v2，不降级重发、不保存身份或送达结果', async t => {
  const stub = await startStub();
  t.after(() => stub.close());
  stub.respond = res => reply(res, 404, { error: '旧版没有此路径' }, false);
  const d = devAt('legacy-route', stub.url);
  const dir = stateDir(d);
  saveAcks(dir, ['n_keep']);
  assert.equal(await hook(d, 'session-start', 'claude', { session_id: 'legacy-test' }), '');
  assert.equal(await postTool(d, 'legacy-test'), '');
  assert.equal(await stop(d, 'claude', 'legacy-test'), null);
  assert.equal(received(d), '');
  assert.deepEqual(pendingAcks(dir).ids, ['n_keep']);
  for (const args of [['inbox'], ['inbox', '--all']]) assert.match(await fails(d, ...args), /没有返回协议版本/);
  const other = { name: 'unknown', dir: tmp, home: join(tmp, 'no-legacy-login') };
  assert.match(await fails(other, 'join', stub.url, '--invite', 'test', '--name', 'unknown'), /没有返回协议版本/);
  assert.equal(existsSync(join(other.home, 'identities.json')), false);
  assert.deepEqual(stub.hits, [
    'POST /api/v2/sessions/start', 'POST /api/v2/activity', 'POST /api/v2/sessions/stop-check',
    'GET /api/v2/inbox', 'GET /api/v2/inbox', 'POST /api/v2/join',
  ]);
});
