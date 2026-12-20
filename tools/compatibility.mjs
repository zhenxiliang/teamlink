// Exercise actual public releases in both directions. Requires a checkout with
// these commits; never fetches code or writes to an existing server or config.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closeCores } from '../src/runtime/bridge.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'teamlink-compat-'));
const history = [
  ['0.1.0', '09d1115d11f93b86145250b40210973ef04b01d8', 2],
  ['0.2.0', '6d7113975316c11154df006cf50f1f81f16b67bd', 3],
  ['0.3.0', '4f208b27ab86e45cc29a307de2d32a406b543de8', 3],
];
const load = (dir, file) => import(pathToFileURL(join(dir, 'src', file + '.ts')).href);
async function release(dir, label) {
  const main = await load(dir, 'server/main');
  const { runHook } = await load(dir, 'connector/hook');
  const { runCli } = await load(dir, 'connector/cli');
  return { main, runHook, runCli, label };
}

function checkout(version, sha) {
  const dir = join(scratch, version);
  mkdirSync(dir);
  const tree = execFileSync('git', ['archive', '--format=tar', sha, 'bin', 'src', 'package.json'], { cwd: root });
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: tree });
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).version, version);
  return release(dir, version);
}

async function scenario(host, client, data) {
  const engine = host.main.openEngine(data, { log() {}, backupKeep: 0 });
  const repo = engine.addRepo('https://example.invalid/teamlink');
  const server = await host.main.startServer({ engine, host: '127.0.0.1', port: 0 });
  try {
    const members = ['alice', 'bob'];
    const dir = name => join(data, 'worktree-' + name);
    function use(name) { process.env.TEAMLINK_HOME = join(data, 'home-' + name); }
    async function cli(name, ...args) {
      use(name);
      let output = '';
      const code = await client.runCli(args, dir(name), s => { output += s; });
      assert.equal(code, 0);
      return output;
    }
    async function hook(name, event) {
      use(name);
      const data = { cwd: dir(name), session_id: name + '-compat' };
      const text = await client.runHook(event, 'codex', JSON.stringify(data), data.cwd);
      return text ? JSON.parse(text).hookSpecificOutput.additionalContext : '';
    }
    for (const name of members) {
      mkdirSync(dir(name));
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir(name) });
      await cli(name, 'join', server.url, '--invite', engine.store.createInvite(), '--name', name);
      writeFileSync(join(dir(name), '.teamlink.json'), JSON.stringify({ server: server.url, repoId: repo.id }));
    }
    // A session caches the roster as of its start. Join both members first.
    for (const name of members) await hook(name, 'session-start');
    assert.match(await cli('alice', 'notify', '--to', 'bob', '--summary', '兼容测试：首次送达'), /已发给 bob/);
    assert.match(await hook('bob', 'post-tool'), /首次送达/);
    assert.doesNotMatch(await hook('bob', 'post-tool'), /首次送达/);
    assert.match(await cli('alice', 'ask', 'bob', '什么时候发布？'), /已发给 bob/);
    const question = await hook('bob', 'prompt');
    assert.match(question, /什么时候发布/);
    if (client.label === '0.1.0' || client.label === '0.2.0') assert.doesNotMatch(question, /--basis/);
    const q = engine.store.get("SELECT id FROM notices WHERE type='question'");
    const flags = ['0.1.0', '0.2.0'].includes(client.label) ? [] : ['--basis', '查证过'];
    assert.match(await cli('bob', 'reply', q.id, '下周三', ...flags), /已发给 alice/);
    assert.match(await hook('alice', 'post-tool'), /下周三/);
    assert.doesNotMatch(await hook('alice', 'post-tool'), /下周三/);
    await hook('bob', 'post-tool');
    assert.match(await cli('bob', 'inbox', '--all'), /首次送达/);
    const version = engine.store.get('PRAGMA user_version').user_version;
    const column = version === 2 ? 'delivered_at' : 'acked_at';
    assert.equal(engine.store.get(`SELECT count(*) AS n FROM recipients WHERE ${column} IS NOT NULL`).n, 3);
    await cli('alice', 'notify', '--to', 'bob', '--summary', '升级后仍需送达');
    assert.equal(engine.store.get('SELECT count(*) AS n FROM notices').n, 4);
    console.log(`PASS client=${client.label} server=${host.label} protocol=2 schema=${version} join, send, ask, reply, hook, ack, inbox`);
    return version;
  } finally {
    await server.close();
    engine.store.db.close();
  }
}

function checkUpgrade(current, old, data) {
  const engine = current.main.openEngine(data, { log() {}, backupKeep: 0 });
  try {
    const db = engine.store;
    assert.equal(db.get('PRAGMA user_version').user_version, 3);
    assert.equal(db.get('PRAGMA integrity_check').integrity_check, 'ok');
    assert.equal(db.get('SELECT count(*) AS n FROM members').n, 2);
    assert.equal(db.get('SELECT count(*) AS n FROM notices').n, 4);
    assert.equal(db.get('SELECT count(*) AS n FROM recipients WHERE acked_at IS NOT NULL').n, 3);
    const bob = db.memberByName('bob');
    const repo = db.repos()[0].id;
    const inbox = engine.inbox(bob, repo, false);
    assert.equal(inbox.count, 1);
    assert.match(inbox.text, /升级后仍需送达/);
    assert.equal(engine.inbox(bob, repo, true).count, 3);
  } finally { engine.store.db.close(); }
  console.log(`PASS database upgrade ${old.label} → Rattle: integrity, 2 members, 3 delivered, 1 pending`);
  if (old.label === '0.3.0') {
    const back = old.main.openEngine(data, { log() {}, backupKeep: 0 });
    try {
      const inbox = back.inbox(back.store.memberByName('bob'), back.store.repos()[0].id, false);
      assert.equal(inbox.count, 1);
      assert.match(inbox.text, /升级后仍需送达/);
      assert.equal(back.store.get('PRAGMA integrity_check').integrity_check, 'ok');
    } finally { back.store.db.close(); }
    console.log('PASS 0.3.0 reads the Rattle-upgraded database without conversion');
  }
}

// Compare two independently populated stores, not the new code against
// itself. Model ties, pending receipts, unknown/ended sessions, corrections,
// legacy clients and alternate budget cutoffs. Only random nonces may differ.
function differential(current, old) {
  const engines = [old, current].map(({ main, label }) =>
    main.openEngine(join(scratch, 'oracle-' + label), { log() {}, backupKeep: 0 }));
  const member = { id: 'm_me', name: 'me' };
  const repoId = 'r_team';
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  try {
    for (const { store: db } of engines) {
      db.clock = () => now;
      db.addRepo('test://fixture', repoId);
      for (const name of ['me', 'a', 'b', 'c', 'd']) {
        db.run('INSERT INTO members(id,name,created_at) VALUES (?,?,?)', 'm_' + name, name, db.now());
      }
      db.startSession('codex:here', member.id, repoId, 'codex');
      db.startSession('claude:other', member.id, repoId, 'claude');
      db.startSession('codex:ended', member.id, repoId, 'codex');
      db.endSession('codex:ended');
    }
    function exercise(engine, seed) {
      let state = seed;
      const rand = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 5) % n;
      const pick = values => values[rand(values.length)];
      const db = engine.store;
      const count = 40 + rand(140);
      const owners = ['codex:here', 'claude:other', 'codex:ended', 'codex:missing', null, 'cli'];
      const acks = [];
      db.transaction(() => {
        db.run('DELETE FROM recipients');
        db.run('DELETE FROM notices');
        for (let i = 0; i < count; i++) {
          const from = pick(['a', 'b', 'c', 'd']);
          const type = pick(['message', 'question', 'answer', 'message']);
          const id = 'n_' + i;
          const row = { id, type, repo_id: repoId, sender_member_id:'m_' + from, sender_session_id: null, via: pick(['ai', 'person', null]),
            summary: pick(['周五上线', '中文🙂\\n[2] x', '末尾', '多行\n[4] 控制\u0000', 'x💡'.repeat(70)]) + i,
            claims: rand(8) ? [] : [{ file:'path.ts', symbol:'run', change:'added' }],
            to_names:['me'], reply_to: null, client_id:null, created_at:db.now(-1000 + Math.floor(i / 3)) };
          if (type === 'answer') {
            row.reply_to = 'q_' + i;
            row.basis = pick(['checked', 'confirmed', 'guess', null]);
            db.insertNotice({ ...row, id:row.reply_to, reply_to:null, sender_session_id:pick(owners), sender_member_id:member.id,
              summary:'问题' + i, type:'question', to_names:[from], basis:null }, ['m_' + from]);
          }
          db.insertNotice(row, [member.id]);
          if (rand(3) === 0) {
            const age = pick([100, 9999, 10000, 59999, 60000, 600000, 30000000]);
            db.run('UPDATE recipients SET delivered_at=?, delivered_session=?, attempts=? WHERE notice_id=?',
              db.now(-age), pick(owners), 1 + rand(6), id);
            if (!rand(5)) acks.push(id);
          }
        }
      });
      engine.config.budgetBytes = pick([1024, 4096, 8000, 12000]);
      const res = engine.deliver(member, { repoId, tool:'codex', sessionId:'here', kind:pick(['start','stop','activity']),
        basisHints:!!rand(2), acks: rand(5) ? acks : undefined });
      const normalize = s => s.replaceAll(/team-notices-[0-9a-f]{8}/g, 'team-notices-NONCE');
      const ledger = db.all('SELECT notice_id,delivered_session,attempts,acked_at FROM recipients WHERE member_id=? ORDER BY notice_id',member.id);
      return { ...res, text:normalize(res.text), messagesText:normalize(res.messagesText), ledger };
    }
    for (let seed = 1; seed <= 64; seed++) {
      const [baseline, result] = engines.map(engine => exercise(engine, seed));
      for (const key of Object.keys(baseline)) assert.deepEqual(result[key], baseline[key], `seed=${seed} field=${key}`);
    }
    console.log('PASS 64 seeded differential delivery queues vs 0.3.0: order, text, metadata and resulting receipts');
  } finally { for (const engine of engines) engine.store.db.close(); }
}

const saved = process.env.TEAMLINK_HOME;
try {
  const current = await release(root, 'Rattle');
  const mac = process.argv.includes('--mac') ? await import('../native/test/host.mjs') : null;
  for (const [version, sha, schema] of history) {
    const old = await checkout(version, sha);
    const data = join(scratch, 'server-' + version);
    assert.equal(await scenario(old, current, data), schema);
    if (mac) {
      mac.checkUpgrade(data,version,join(scratch,'upgrade-mac-'+version));
      const nativeData = join(scratch,'native-server-'+version);
      const nativeHost = {
        label:'Mac-native',
        main:{ openEngine:current.main.openEngine, startServer:()=>mac.standaloneServer(nativeData) },
      };
      assert.equal(await scenario(old,mac.client,join(scratch,'native-client-'+version)),schema);
      assert.equal(await scenario(nativeHost,old,nativeData),3);
    }
    checkUpgrade(current, old, data);
    if (version === '0.3.0') differential(current, old);
    await scenario(current, old, join(scratch, 'client-' + version));
  }
} finally {
  if (saved === undefined) delete process.env.TEAMLINK_HOME;
  else process.env.TEAMLINK_HOME = saved;
  closeCores();
  rmSync(scratch, { force: true, recursive: true });
}
