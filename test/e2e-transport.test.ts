// HTTP 传输错误必须和业务拒绝区分开；只连接测试自己的回环服务。
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { PROTOCOL, PROTOCOL_HEADER } from '../src/shared/protocol.ts';
import { devs, engine, fresh, memberId, repoId, server, signed } from './helpers.ts';

test('HTTP：超过正文上限，无论是否有 Content-Length 都返回带协议头的 413，而不是断开让发件箱重试', async () => {
  const long = Buffer.alloc(1024 * 1024 + 1, 32);
  for (const chunked of [false, true]) {
    const response = await new Promise<{ status?: number; protocol?: string | string[]; body: string }>((ok, fail) => {
      const req = request(server.url + '/api/v2/join', {
        method: 'POST', headers: chunked ? {} : { 'content-length': String(long.length) },
      }, (res) => {
        let body = '';
        res.on('data', (buf) => { body += String(buf); });
        res.on('error', fail);
        res.on('end', () => ok({ status: res.statusCode, protocol: res.headers[PROTOCOL_HEADER], body }));
      });
      req.on('error', fail);
      if (chunked) req.write(long.subarray(0, 1));
      req.end(chunked ? long.subarray(1) : long);
    });
    assert.equal(response.status, 413);
    assert.equal(response.protocol, String(PROTOCOL));
    assert.match(JSON.parse(response.body).error, /请求体太大/);
  }
  assert.equal((await fetch(server.url + '/healthz')).status, 200);
});

test('送达：只有省略 acks 的旧客户端才按交出即确认处理；错误字段不能让消息消失', async () => {
  fresh();
  const { alice, bob } = devs;
  const msg = await signed(alice, 'POST', '/api/v2/notices', { repoId, summary: '待确认', to: ['bob'] });
  const input = { repoId, tool: 'codex', sessionId: 'ack-check' };
  for (const acks of [null, 'n_bad', {}, [false], [123], ['']]) {
    const bad = await signed(bob, 'POST', '/api/v2/activity', { ...input, acks });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /acks/);
  }
  assert.equal(engine.store.session('codex:ack-check'), undefined);
  const legacy = await signed(bob, 'POST', '/api/v2/activity', input);
  assert.deepEqual(legacy.body.ids, [msg.body.id]);
  assert.ok(engine.store.get('SELECT 1 FROM recipients WHERE member_id = ? AND notice_id = ? AND acked_at IS NOT NULL', memberId('bob'), msg.body.id));
});
