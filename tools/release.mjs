// Produce a relocatable directory from a single commit. The ignored binaries
// are admitted only when both manifests match the source in that commit.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TAR_OPTIONS } from '../src/server/package.ts';
import { APP_ROOT, TARGETS, verifyArtifact } from '../src/runtime/artifact.ts';

if (!process.argv[2]) throw new Error('node tools/release.mjs <新文件.tar.gz>');
const out = resolve(process.argv[2]);
if (existsSync(out)) throw new Error('输出文件已存在，不覆盖');
const stage = mkdtempSync(join(tmpdir(), 'teamlink-dist-'));
const root = join(stage, 'TeamLink');
try {
  const git = (...args) => execFileSync('git', args, { cwd: APP_ROOT, maxBuffer: 32 * 1024 * 1024 });
  const rev = git('rev-parse', 'HEAD').toString().trim();
  mkdirSync(root);
  execFileSync('tar', ['-xf', '-', '-C', root], { input: git('archive', '--format=tar', rev) });
  for (const platform of TARGETS) {
    const relative = join('bin/native', platform);
    const dir = join(root, relative);
    const from = join(APP_ROOT, relative);
    verifyArtifact(root, platform, from);
    mkdirSync(dir, { recursive: true });
    for (const file of ['teamlink-core', 'manifest.json', 'NOTICES.txt']) copyFileSync(join(from, file), join(dir, file));
    verifyArtifact(root, platform, dir);
  }
  execFileSync(process.execPath, ['bin/check-core.js'], { cwd: root, stdio: 'inherit', env: { ...process.env, TEAMLINK_RATTLE_BIN: '' } });
  const data = execFileSync('tar', ['-czf', '-', ...TAR_OPTIONS, '-C', stage, 'TeamLink'], {
    maxBuffer: 64 * 1024 * 1024, env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  writeFileSync(out, data, { flag: 'wx' });
  console.log(`${rev}  ${data.length} bytes  ${out}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
