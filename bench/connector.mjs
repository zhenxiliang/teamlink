// node bench/connector.mjs [待测的 teamlink 目录]。真实 CLI 子进程，临时本地仓库，退避中不联网。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const bin = join(root, 'bin/teamlink.js');
const dir = mkdtempSync(join(tmpdir(), 'teamlink-bench-'));
const home = join(dir, 'home');
const server = 'http://127.0.0.1:1';
const env = { ...process.env, TEAMLINK_HOME: home };
const state = join(dir, '.git', 'teamlink');
const write = (path, body) => writeFileSync(path, JSON.stringify(body));
function measure(args, input, check) {
  const samples = [];
  for (let i = -3; i < 21; i++) {
    write(join(state, 'backoff.json'), { until: Date.now() + 55_000 });
    const start = performance.now();
    const output = execFileSync(process.execPath, [bin, ...args], { input, cwd: dir, env, encoding: 'utf8' });
    const elapsed = performance.now() - start;
    check(output);
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  return { runs: samples.length, median_ms: +samples[10].toFixed(3), p95_ms: +samples[19].toFixed(3) };
}
try {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  mkdirSync(state);
  mkdirSync(home);
  write(join(home, 'identities.json'), { [server]: { name: 'alice', server, memberId: 'm_test', deviceId: 'd_test' } });
  write(join(dir, '.teamlink.json'), { server, repoId: 'r_test' });
  const hook = measure(['hook', 'post-tool', '--tool', 'codex'], JSON.stringify({ cwd: dir, session_id: 'bench' }), (output) => assert.equal(output, ''));
  const notify = measure(['notify', '--to', 'bob', '--summary', '明天发版'], '', (output) => assert.match(output, /已暂存/));
  assert.equal(readdirSync(join(dir, '.team', 'outbox')).filter((f) => f.endsWith('.json')).length, 24);
  console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch, results: { hook, notify } }, null, 2));
} finally {
  rmSync(dir, { force: true, recursive: true });
}
