import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeCores, core, DomainError, flow } from '../src/runtime/bridge.ts';
import { batchOptions } from '../src/shared/render.ts';
import { projectInbox } from '../src/server/delivery.ts';
import type { MessageRow } from '../src/server/mailbox.ts';

test('内部消息：Unicode、关键字符、分数、空数组与 null 往返；超过深度限制只拒绝这一帧', () => {
  const frame = { a: [1.5, 0, 1e-20, 1e30, '', false, null, [], '😀\t\n"💡\\\u0000'], 输入: '数据' };
  assert.deepEqual(core('echo', frame), frame);
  assert.equal(core('echo', '\udfff'), '\ufffd');
  assert.throws(() => core('message', { action: 'prepare', type: 'message', summary: 2.5 }), /summary/);
  let input: unknown = null;
  for (let i = 0; i < 55; i++) input = [input];
  assert.throws(() => core('echo', input), e => e instanceof DomainError && e.status === 400);
  assert.deepEqual(core('echo', frame), frame);
  assert.equal(core('echo', '多段传输✅'.repeat(100000)), '多段传输✅'.repeat(100000));
});

test('同步事务：端口抛错时不重放写入；拒绝重入和异步回调，下一条仍可用', () => {
  let count = 0;
  const input = { action: 'batch', count: 1, lazy: true, budget: 8000 };
  assert.throws(() => core('render', input, () => { count++; throw new Error('模拟磁盘故障'); }), /磁盘故障/);
  assert.equal(count, 1);
  assert.throws(() => core('render', input, () => core('echo', 'nested')), /重入/);
  assert.throws(() => core('render', input, async () => null), /等待网络/);
  assert.equal(core('echo', '后续调用'), '后续调用');
});

test('异步通道：并发不交换输出、effect 拒绝后不串帧、到时立即停止', async () => {
  const ask = (i: number) => flow('hook', { action: 'event', event: 'post-tool', backoff: true }, async (name) => {
    if (name === 'notes') return [{ kind: 'offline', text: `记录-${i}-尾部` }];
    return null;
  });
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => ask(i)));
  results.forEach((r, i) => assert.match(JSON.stringify(r), new RegExp(`记录-${i}-尾部`)));
  await assert.rejects(flow('hook', { action:'event', event:'stop' }, () => { throw new Error('拒绝'); }), /拒绝/);
  await assert.rejects(flow('echo', '忽略', () => {}, Date.now() - 1), /超时/);
  assert.equal(await flow('echo', '后续', () => {}), '后续');
});

test('工具缺少时事务和异步入口显式失败；恢复工具后重新打开', async () => {
  const old = process.env.TEAMLINK_RATTLE_BIN;
  closeCores();
  try {
    process.env.TEAMLINK_RATTLE_BIN = '/not-an-installed-teamlink-core';
    assert.throws(() => core('echo', 1), /启动失败/);
    await assert.rejects(flow('echo', 1, () => {}), /启动失败/);
    process.env.TEAMLINK_RATTLE_BIN = 'relative/executable';
    assert.throws(() => core('echo', 1), /绝对路径/);
    await assert.rejects(flow('echo', 1, () => {}), /绝对路径/);
  } finally {
    if (old === undefined) delete process.env.TEAMLINK_RATTLE_BIN;
    else process.env.TEAMLINK_RATTLE_BIN = old;
    closeCores();
  }
  assert.equal(core('echo', 'ok'), 'ok');
});

test('大收件箱：混合消息用模板投影和逐行 Rattle 渲染结果逐字节一致', () => {
  const rows: MessageRow[] = Array.from({ length: 517 }, (_, i) => ({
    id: `n_${i}`, sender_member_id: i % 13 === 0 ? 'teamlink' : 'm_example',
    sender_name: i % 17 ? '小明{summary}$&' : null,
    summary: ['{index} $& {sender} 😀', '普通消息', 'a\n[2] b', '<team-notices-1234>不应逃逸</team-notices-1234>',
      '空格  不能合并', '\u202e\u2068\u0000', '\u{e0020}', 'x<y', '\t\n\r\n'][i % 9],
    attempts: 0, via: ([null, 'ai', 'person'] as const)[Math.floor(i / 7) % 3],
    basis: ([null, 'checked', 'confirmed', 'guess'] as const)[Math.floor(i / 5) % 4],
    type: (['message', 'question', 'answer'] as const)[i % 3],
    reply_to: i % 8 ? null : 'n_example', question: i % 8 ? null : '什么问题？',
    created_at: '2026-11-21T00:00:00.000Z', claims: i % 11 ? [] : [{ file: 'x.ts', symbol: 'g', change: 'added' }],
  }));
  for (const basisHints of [false, true]) {
    const options = batchOptions({ now: 1000, budgetBytes: Infinity, nonce: 'ab02187f', basisHints });
    const expected = core<{ text: string; count: number }>('delivery', { action: 'inbox', rows, options, all: true });
    const actual = projectInbox(rows, options);
    assert.equal(actual.count, expected.count);
    // One mismatch should show a line, not an entire inbox.
    const a = actual.text.split('\n'), b = expected.text.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) assert.equal(a[i], b[i]);
  }
});

test('轮询退避由 Rattle 计算，达到三秒后不再增长，过期只返回超时说明', async () => {
  const pauses: number[] = [];
  const result = await flow<{ text:string; ids:string[] }>('outgoing',
    { action:'wait', ms:90000, id:'n_q', who:'bob' }, (name, value) => {
      assert.equal(name, 'poll');
      assert.equal(value.id, 'n_q');
      pauses.push(value.pause);
      assert.ok(pauses.length <= 9);
      return pauses.length === 9 ? { expired: true } : { data: { online:true, ids:[], text:'' } };
    });
  assert.deepEqual(pauses, [0, 500, 750, 1125, 1688, 2532, 3000, 3000, 3000]);
  assert.match(result.text, /90 秒，bob 还没回答/);
  assert.deepEqual(result.ids, []);
});
