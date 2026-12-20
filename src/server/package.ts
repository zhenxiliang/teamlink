// A running release serves one immutable connector snapshot. Do not expose
// caches, test files, build tools, dotfiles or arbitrary files in bin/native.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT, TARGET, TARGETS, verifyArtifact } from '../runtime/artifact.ts';

const run = promisify(execFile);
// Do not publish the builder's user, group, extended attributes or ACLs.
// macOS ships bsdtar, Linux builders and servers use GNU tar.
export const TAR_OPTIONS = process.platform === 'darwin'
  ? ['--format=ustar', '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root',
     '--no-xattrs', '--no-acls', '--no-fflags', '--no-mac-metadata']
  : ['--format=ustar', '--owner=0', '--group=0', '--numeric-owner'];

export async function connectorPackage(root = APP_ROOT) {
  const paths = ['package.json', 'LICENSE', 'bin/check-core.js', 'bin/teamlink.js', 'bin/teamlink-server.js', 'rattle/teamlink.crates'];
  for (const dir of ['src', 'rattle/src']) {
    const sources = readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
      .filter(f => !f.split('/').some(part => part.startsWith('.')) && (/\.(ts|mjs|rt|sh|sql)$/.test(f) || /^shared\/contracts\/[a-z-]+\.(json|md)$/.test(f))).sort();
    paths.push(...sources.map(f => join(dir, f)));
  }
  for (const platform of TARGETS) {
    const dir = join('bin/native', platform);
    if (platform !== TARGET && !existsSync(join(root, dir))) continue;
    verifyArtifact(root, platform);
    for (const name of ['manifest.json', 'teamlink-core', 'NOTICES.txt']) paths.push(join(dir, name));
  }
  const { stdout } = await run('tar', ['-czf', '-', ...TAR_OPTIONS, ...paths], {
    cwd: root, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 60_000,
    env: { PATH: process.env.PATH, COPYFILE_DISABLE: '1' },
  });
  return stdout;
}

// Concurrent downloads share a single tar process. Do not cache failures.
export function packageReader() {
  let cache: Promise<Buffer> | undefined;
  return () => cache ??= connectorPackage().catch(e => { cache = undefined; throw e; });
}
