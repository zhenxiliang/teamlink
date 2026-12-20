// Alternating independently spawned runs, identical fixtures and assertions.
// node bench/compare.mjs ../original [rounds=3] > comparison.json
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
if (!process.argv[2]) throw new Error('请传入原版源码目录');
const parent = resolve(process.argv[2]);
const rounds = Number(process.argv[3] ?? 3);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) throw new Error('轮数应在 1～20 之间');
const run = (script, location) => JSON.parse(execFileSync(process.execPath,
  [resolve(root, 'bench', script), location], { encoding: 'utf8' }));
function sample(dir) {
  const engine = run('hot-paths.mjs', dir);
  const cli = run('connector.mjs', dir);
  return { ...engine.results, ...cli.results };
}

const samples = [];
for (let i = 0; i < rounds; i++) {
  if (i % 2) samples.push({ candidate: sample(root), parent: sample(parent) });
  else samples.push({ parent: sample(parent), candidate: sample(root) });
}
const mid = values => {
  const a = [...values].sort((x, y) => x - y);
  return +((a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2).toFixed(4);
};
const metrics = {};
for (const [name, { runs }] of Object.entries(samples[0].parent)) {
  const aggregate = which => ({
    median_ms: mid(samples.map(s => s[which][name].median_ms)),
    p95_ms: mid(samples.map(s => s[which][name].p95_ms)),
  });
  metrics[name] = { runs, parent: aggregate('parent'), candidate: aggregate('candidate') };
}
console.log(JSON.stringify({
  node: process.version, sqlite: process.versions.sqlite, os: process.platform, arch: process.arch,
  rounds, aggregate: 'median of per-run medians and median of per-run p95 values (ms)', metrics, samples,
}, null, 2));
