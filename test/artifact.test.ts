import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { APP_ROOT, TARGET, verifyArtifact } from '../src/runtime/artifact.ts';
import { connectorPackage, packageReader } from '../src/server/package.ts';

test('下载：并发读取只生成一次，清单绑定源码、目标、程序和随附声明', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'teamlink-bundle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = packageReader();
  const first = read();
  assert.equal(first, read());
  const data = await first;
  // Inspect the ustar header before extraction: the local uid/gid after
  // extracting as a non-root user would not tell us what was distributed.
  const tar = gunzipSync(data);
  assert.equal(tar.subarray(0, 12).toString(), 'package.json');
  assert.equal(parseInt(tar.subarray(108, 116).toString(), 8), 0);
  assert.equal(parseInt(tar.subarray(116, 124).toString(), 8), 0);
  assert.ok(['', 'root'].includes(tar.subarray(265, 297).toString().split('\0')[0]));
  assert.equal(tar.includes(Buffer.from('LIBARCHIVE.xattr.')), false);
  execFileSync('tar', ['-xzf', '-', '-C', dir], { input: data });
  assert.deepEqual(verifyArtifact(dir), verifyArtifact(APP_ROOT));
  const native = join(dir, 'bin/native', TARGET);
  const executable = readFileSync(join(native, 'teamlink-core'));
  assert.equal(executable.includes(Buffer.from(join(APP_ROOT, 'rattle/src/'))), false, '不能把本机构建目录编入发行程序');
  if (TARGET === 'darwin-arm64') assert.equal(executable.includes(Buffer.from('/Users/')), false, '不能泄露 Mac 账户路径');
  for (const path of ['rattle/src/main.rt', 'rattle/teamlink.crates', 'NOTICES.txt', 'teamlink-core', 'manifest.json']) {
    const file = path.startsWith('rattle/') ? join(dir, path) : join(native, path);
    const original = readFileSync(file);
    if (path === 'manifest.json') writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString()), target: 'unsupported' }));
    else appendFileSync(file, 'changed');
    assert.throws(() => verifyArtifact(dir), /不一致/);
    await assert.rejects(connectorPackage(dir), /不一致/);
    writeFileSync(file, original);
  }
  verifyArtifact(dir);
  assert.equal(existsSync(join(dir, 'node_modules')), false);
  assert.equal(existsSync(join(dir, 'tools')), false);
});

test('本地安装模拟：残缺包、清单损坏、切换中断都保留旧版，未改写用户启动文件', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'install/app');
  const stage = join(dir, 'fixture');
  const fake = join(dir, 'commands');
  for (const path of [app, stage, fake]) mkdirSync(path, { recursive: true });
  const pack = join(dir, 'fixture.tgz');
  writeFileSync(join(app, 'sentinel'), '原安装');
  writeFileSync(join(fake, 'curl'), '#!/bin/sh\nexec cat "$FIXTURE"\n', { mode: 0o755 });
  writeFileSync(join(fake, 'mv'), `#!/bin/sh
case "$1" in
  */.teamlink-stage.*/app)
    if [ "$STOP" = signal ]; then kill -TERM "$PPID"; exit 1; fi
    if [ "$STOP" = error ]; then exit 1; fi ;;
esac
exec /bin/mv "$@"
`, { mode: 0o755 });
  const check = (stop: string, expected?: RegExp) => {
    const result = spawnSync('/bin/bash', [join(APP_ROOT, 'src/server/install.sh')], {
      cwd: dir, encoding: 'utf8', timeout: 10000, env: {
        PATH: `${fake}:${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: dir, SHELL: '/bin/zsh', TEAMLINK_HOME: dirname(app), FIXTURE: pack, STOP: stop,
      },
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0, result.stdout);
    if (expected) assert.match(result.stderr, expected);
    assert.equal(readFileSync(join(app, 'sentinel'), 'utf8'), '原安装');
    assert.deepEqual(readdirSync(dirname(app)), ['app']);
    assert.equal(existsSync(join(dir, '.zshrc')), false);
  };
  const repack = () => execFileSync('tar', ['-czf', pack, '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  repack();
  check('none', /缺少内核检查程序/);
  const archive = await connectorPackage();
  execFileSync('tar', ['-xzf', '-', '-C', stage], { input: archive });
  appendFileSync(join(stage, 'rattle/src/main.rt'), 'changed');
  repack();
  check('none', /内核、源码或声明文件不一致/);
  writeFileSync(pack, archive);
  check('error', /无法切换/);
  check('signal');
});
