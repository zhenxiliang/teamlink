// A local integrity check, not a signature. Pin the build inputs, target and
// ABI alongside the binary and the notices which must accompany it.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const TARGET = `${process.platform}-${process.arch}`;
export const TARGETS = ['darwin-arm64', 'linux-x64'] as const;
export const ABI = 1;

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function read(path: string) {
  if (!lstatSync(path).isFile()) throw new Error(`需要常规文件：${path}`);
  return readFileSync(path);
}
export function sourceHash(root: string) {
  const folder = join(root, 'rattle');
  const inputs = readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.rt') || f === 'teamlink.crates').sort()
    .map(p => [p, hash(read(join(folder, p)))]);
  return hash(JSON.stringify(inputs));
}

export function manifestAt(dir: string, target: string, sources: string) {
  return { target, abi: ABI, proved: false, sources,
    sha256: hash(read(join(dir, 'teamlink-core'))), notices: hash(read(join(dir, 'NOTICES.txt'))) };
}

export function verifyArtifact(root = APP_ROOT, target = TARGET, dir = join(root, 'bin/native', target)) {
  if (!TARGETS.some(t => t === target)) throw new Error(`不支持的 Rattle 运行平台：${target}`);
  const actual: Record<string, unknown> = JSON.parse(read(join(dir, 'manifest.json')).toString('utf8'));
  const expected = manifestAt(dir, target, sourceHash(root));
  if (Object.entries(expected).some(([k, v]) => actual?.[k] !== v)) {
    throw new Error(`Rattle 内核、源码或声明文件不一致（${target}），请重新构建`);
  }
  if (!(lstatSync(join(dir, 'teamlink-core')).mode & 0o111)) throw new Error('Rattle 内核缺少执行权限');
  return expected;
}
