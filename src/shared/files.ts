// 本机文件适配器：普通读改写只短暂持锁；补发与备份使用独立的非等待锁。
// 写入与替换在同一目录。敏感内容从创建临时文件的那一刻起就是 0600。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export function writeAtomic(path: string, data: string, mode = 0o600, flush = false): void {
  ensureDir(dirname(path));
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode, flush });
    renameSync(tmp, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
      try { unlinkSync(tmp); } catch { /* preserve original error */ }
    }
    throw e;
  }
}

export function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch { return null; }
}

export function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// 首先在自己的临时目录里写好唯一的属主令牌。rename 不能覆盖非空目录。
// 释放时只删除自己的令牌；从不递归删除锁，避免旧进程删掉后来者。
export function tryLock(path: string, staleMs: number): (() => void) | null {
  ensureDir(dirname(path));
  const token = `owner-${process.pid}-${randomUUID()}`;
  const temp = `${path}.pending-${token}`;
  const marker = join(path, token);
  if (existsSync(path)) {
    try {
      if (Date.now() - statSync(path).mtimeMs <= staleMs) return null;
      const files = readdirSync(path);
      if (files.length) {
        const m = /^owner-(\d+)-[a-f0-9-]{36}$/.exec(files[0]);
        if (!m || files.length !== 1 || alive(Number(m[1]))) return null;
        unlinkSync(join(path, files[0]));
      }
      rmdirSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  mkdirSync(temp, { mode: 0o700 });
  try {
    writeFileSync(join(temp, token), '', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } catch (e) {
    try { unlinkSync(join(temp, token)); } catch { /* not created */ }
    try { rmdirSync(temp); } catch { /* never delete foreign entries */ }
    if (['ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code ?? '')) return null;
    throw e;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { unlinkSync(marker); rmdirSync(path); }
    catch (e) {
      if (!['ENOTEMPTY', 'ENOENT'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    }
  };
}

export function withLock<T>(path: string, fn: () => T, waitMs = 300): T {
  const deadline = performance.now() + waitMs;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  let release = tryLock(path, 5000);
  while (!release) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('本地文件锁正被使用，未覆盖其他进程的写入');
    Atomics.wait(sleep, 0, 0, Math.min(10, remaining));
    release = tryLock(path, 5000);
  }
  try { return fn(); } finally { release(); }
}
