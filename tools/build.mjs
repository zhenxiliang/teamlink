// Build on the target machine. No implicit downloads, installs or containers.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { APP_ROOT, TARGET, manifestAt, sourceHash, verifyArtifact } from '../src/runtime/artifact.ts';

process.chdir(APP_ROOT);
const target = process.argv[2] ?? TARGET;
const mac = resolve(process.env.RATTLE_MAC_HOME ?? 'build/rattle-mac');
const linux = resolve('build/rattle-linux');
const source = target === 'darwin-arm64' ? join(mac, 'mac-toolchain/rattle') :
  resolve(process.env.RATTLE_ROOT || join(linux, 'sources/rattle'));
const compiler = process.env.RATTLE_COMPILER || (process.env.RATTLE_ROOT ? join(source, 'build/rattle') : join(linux, 'rattle'));
const run = (cmd, args, env) => execFileSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
if (target !== TARGET || !['darwin-arm64', 'linux-x64'].includes(target)) throw new Error(`不支持的构建：${TARGET} → ${target}`);

const dir = join('bin/native', target);
mkdirSync('build', { recursive: true });
mkdirSync('bin/native', { recursive: true });
const tmp = mkdtempSync(resolve('build/core-'));
const stage = join(tmp, target);
const previous = join(tmp, 'previous');
const out = join(stage, 'teamlink-core');
let keep = false;
try {
  const sources = sourceHash(APP_ROOT);
  mkdirSync(stage);
  if (target === 'darwin-arm64') run('tools/rattle-mac', ['-o', out]);
  else {
    if (!process.env.RATTLE_ROOT) run('tools/prepare-linux.sh', ['--check']);
    run('tools/build-rattle.sh', [], { RATTLE_ROOT: source, RATTLE_COMPILER: compiler, TEAMLINK_OUTPUT: out });
  }

  // Include standard library notices, never the compiler, caches or tool sources.
  const notices = ['LICENSE', 'NOTICE', ...readdirSync(join(source, 'library'), { recursive: true })
    .filter(p => /(^|\/)(LICENSE|LICENCE|COPYING|NOTICE)([-.].*)?$/i.test(p))
    .map(p => 'library/' + p).sort()];
  const bundle = notices.map(name => `--- Rattle/${name} ---\n${readFileSync(join(source, name), 'utf8')}`);
  writeFileSync(join(stage, 'NOTICES.txt'), 'Rattle · Copyright 2026 Anthropic PBC. See individual notices below.\n\n' + bundle.join('\n'));
  const manifest = manifestAt(stage, target, sources);
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  verifyArtifact(APP_ROOT, target, stage);
  const replacing = existsSync(dir);
  if (replacing) renameSync(dir, previous);
  let swapped = false;
  try {
    renameSync(stage, dir);
    swapped = true;
    run(process.execPath, ['bin/check-core.js'], { TEAMLINK_RATTLE_BIN: '' });
  } catch (error) {
    keep = true;
    if (swapped) renameSync(dir, stage);
    if (replacing) renameSync(previous, dir);
    keep = false;
    throw error;
  }
  console.log(manifest);
} finally {
  if (!keep) rmSync(tmp, { recursive: true, force: true });
  else console.error(`切换失败：请保留 ${tmp} 中原版本的副本`);
}
