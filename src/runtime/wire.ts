// A single in-flight frame per child. No inherited terminal, session keys or repository cwd.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';

export const MAX_FRAME = 64 * 1024 * 1024;
export type Packet = { line: string } | { failure: string };
const DEFAULT_CORE = fileURLToPath(new URL(`../../bin/native/${process.platform}-${process.arch}/teamlink-core`, import.meta.url));

function launch() {
  const runner = process.env.TEAMLINK_RATTLE_BIN;
  const binary = runner || DEFAULT_CORE;
  if (!isAbsolute(binary)) throw new Error('TEAMLINK_RATTLE_BIN 必须是绝对路径');
  const env: NodeJS.ProcessEnv = {};
  if (runner) {
    for (const key of ['PATH', 'DOCKER_HOST', 'TEAMLINK_RATTLE_IMAGE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  // On macOS also deny writes, network access, forks and reading other user files.
  const mac = !runner && process.platform === 'darwin';
  const profile = `(version 1)(allow default)(deny network*)(deny process-fork)(deny file-write*)
(deny file-read* (subpath "/Users"))(allow file-read-metadata)
(allow file-read* file-map-executable (literal ${JSON.stringify(binary)}))`;
  return spawn(mac ? '/usr/bin/sandbox-exec' : binary, mac ? ['-p', profile, binary] : [], {
    env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export class Pipe {
  child: ChildProcessWithoutNullStreams;
  private failure?: string;
  private pending?: (packet: Packet) => void;
  private size = 0;
  private parts: Buffer[] = [];

  constructor() {
    const child = this.child = launch();
    child.on('error', (e: NodeJS.ErrnoException) => this.close(`Rattle 启动失败（${e.code}），请运行 npm run build 并检查 bin/native 与运行平台`));
    child.on('close', (code, by) => this.close(`Rattle 已退出（${by ?? code}）`));
    child.stdin.on('error', () => this.close('写入 Rattle 管道失败'));
    child.stdout.on('error', () => this.close('读取 Rattle 管道失败'));
    child.stderr.resume(); // diagnostics can contain inputs; never forward to a hook
    child.stdout.on('data', (chunk: Buffer) => {
      if (!this.pending || this.failure || (this.size += chunk.length) > MAX_FRAME) return this.close('Rattle 通道异常');
      const end = chunk.indexOf(10);
      this.parts.push(chunk);
      if (end < 0) return;
      if (end !== chunk.length - 1) return this.close('Rattle 返回了多余的数据');
      const line = Buffer.concat(this.parts, this.size).toString('utf8', 0, this.size - 1);
      this.parts = [];
      this.size = 0;
      const accept = this.pending;
      this.pending = undefined;
      accept({ line });
    });
  }

  send(line: string, reply: (packet: Packet) => void) {
    if (this.failure) return reply({ failure: this.failure });
    if (this.pending) throw new Error('Rattle 通道忙');
    this.pending = reply;
    this.child.stdin.write(line + '\n');
  }

  close(reason = 'Rattle 通道已关闭') {
    if (this.failure) return;
    this.failure = reason;
    this.child.kill();
    const accept = this.pending;
    this.pending = undefined;
    accept?.({ failure: reason });
  }
}
