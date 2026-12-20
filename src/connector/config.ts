// 本地配置：成员身份（含设备私钥）存在 $TEAMLINK_HOME（默认 ~/.teamlink），仓库配置存在仓库根目录的 .teamlink.json。

import { spawnSync } from 'node:child_process';
import { writeAtomic, withLock } from '../shared/files.ts';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export interface Identity {
  server: string;
  memberId: string;
  deviceId: string;
  name: string;
  privateKey: string;
}

export interface RepoConfig {
  server: string;
  repoId: string;
}

export const REPO_CONFIG = '.teamlink.json';
export const FACTS_DIR = 'docs/team-facts';

/** 本机的 teamlink 目录：身份、启动脚本、装好的连接器、hook-errors.log 都在这里。 */
export function teamlinkHome(): string {
  return resolve(process.env.TEAMLINK_HOME || join(homedir(), '.teamlink'));
}

const normServer = (s: string) => s.replace(/\/+$/, '');

function identitiesPath() {
  return join(teamlinkHome(), 'identities.json');
}

export function loadIdentities(): Record<string, Identity> {
  const p = identitiesPath();
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Record<string, Identity>) : {};
}

export function saveIdentity(id: Identity): void {
  mkdirSync(teamlinkHome(), { recursive: true, mode: 0o700 });
  withLock(identitiesPath() + '.lock', () => {
    const all = loadIdentities();
    all[normServer(id.server)] = { ...id, server: normServer(id.server) };
    writeAtomic(identitiesPath(), JSON.stringify(all, null, 2), 0o600, true);
  });
}

export function identityFor(server: string): Identity | undefined {
  return loadIdentities()[normServer(server)];
}

/** 跑一条 git 命令，失败返回 null；输出去掉首尾空白。 */
export function git(cwd: string, args: string[]): string | null {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 ? r.stdout.trim() : null;
}

export interface Worktree {
  root: string;
  stateDir: string;
  commonDir: string;
}

// Resolve all git paths together. A linked worktree has its own session files
// but shares info/exclude with the primary checkout.
export function worktree(cwd: string): Worktree | null {
  const paths = git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'])?.split('\n');
  if (!paths) return null;
  if (paths.length === 3 && paths.every(isAbsolute)) {
    return { root: paths[0], stateDir: join(paths[1], 'teamlink'), commonDir: paths[2] };
  }
  // Older Git versions echo unrecognised options.
  const root = repoRoot(cwd);
  const dir = root && git(root, ['rev-parse', '--absolute-git-dir']);
  const common = root && git(root, ['rev-parse', '--git-common-dir']);
  return root && dir && common ? { root, stateDir: join(dir, 'teamlink'), commonDir: resolve(root, common) } : null;
}

export function repoRoot(cwd: string): string | null {
  return git(cwd, ['rev-parse', '--show-toplevel']);
}

export function readRepoConfig(root: string): RepoConfig | null {
  const p = join(root, REPO_CONFIG);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as RepoConfig) : null;
}

export function writeRepoConfig(root: string, cfg: RepoConfig): void {
  writeAtomic(join(root, REPO_CONFIG), JSON.stringify({ ...cfg, server: normServer(cfg.server) }, null, 2) + '\n', 0o644);
}

/** 把一行加进 .git/info/exclude（各 worktree 共用），让本机生成的文件不出现在 git status 里。 */
export function excludeLocally(root: string, pattern: string, commonDir?: string): void {
  const gitDir = commonDir ?? git(root, ['rev-parse', '--git-common-dir']) ?? '.git';
  const infoDir = join(isAbsolute(gitDir) ? gitDir : resolve(root, gitDir), 'info');
  const p = join(infoDir, 'exclude');
  const cur = existsSync(p) ? readFileSync(p, 'utf8') : '';
  if (cur.split('\n').includes(pattern)) return;
  mkdirSync(infoDir, { recursive: true });
  appendFileSync(p, `${cur && !cur.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}
