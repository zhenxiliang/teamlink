// 发件箱、回执和盯住一个问题等回答的边界。假服务器只监听回环地址。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { identityFor } from '../src/connector/config.ts';
import { confirmAnswers, waitForAnswer } from '../src/connector/notify.ts';
import { saveToOutbox } from '../src/connector/outbox.ts';
import { findItem, saveItems } from '../src/connector/received.ts';
import { pendingAcks, saveAcks } from '../src/connector/state.ts';
import { MAX_ACKS, type NoticeItem } from '../src/shared/protocol.ts';
import { devAt, devs, engine, fresh, hookLog, memberId, outbox, postTool, reply, repoId, server, startStub, stateDir, tmp } from './helpers.ts';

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
