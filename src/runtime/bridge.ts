// TeamLink 的 Rattle 进程只通过两根管道交换数据，不继承调用者的环境、仓库或密钥。
// SQLite 的事务同步完成：独立的 worker 等待管道，主线程的调用栈持有事务。
// 连接器长时间等待网络时走异步接口，不阻塞服务器。一个请求不能插进另一个请求的 effect 序列。
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import { MAX_FRAME, Pipe, type Packet } from './wire.ts';

const TIMEOUT = 15_000;
type ValueFrame = { value: unknown } | { error: string; status: number } | { effect: string; input: unknown };
export type Effects = (name: string, input: any) => unknown;

export class DomainError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function encode(frame: unknown) {
  const line = JSON.stringify(frame);
  if (Buffer.byteLength(line) >= MAX_FRAME) throw new Error('TeamLink 内部传输超过单帧上限');
  return line;
}

function decode(packet?: Packet): ValueFrame {
  if (!packet) throw new Error('Rattle 没有返回数据');
  if ('failure' in packet) throw new Error(packet.failure);
  const msg = JSON.parse(packet.line);
  if (msg && typeof msg === 'object') {
    if (Object.hasOwn(msg, 'value')) return { value: msg.value };
    if (typeof msg.effect === 'string' && Object.hasOwn(msg, 'input')) return { effect: msg.effect, input: msg.input };
    if (typeof msg.error === 'string' && Number.isInteger(msg.status)) return { error: msg.error, status: msg.status };
  }
  throw new Error('Rattle 响应格式不对');
}

class Channel {
  port: MessagePort;
  signal = new Int32Array(new SharedArrayBuffer(4));
  worker: Worker;
  failed = false;
  constructor() {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL('./pipe.mjs', import.meta.url), {
      workerData: { port: port2, signal: this.signal },
      transferList: [port2], execArgv: [],
    });
    this.worker.on('error', () => { this.failed = true; });
    this.worker.unref();
    this.port.unref();
  }
  send(frame: unknown) {
    if (this.failed) throw new Error('Rattle 进程不可用');
    Atomics.store(this.signal, 0, 0);
    this.port.postMessage(encode(frame));
  }
  sync(frame: unknown) {
    this.send(frame);
    if (Atomics.wait(this.signal, 0, 0, TIMEOUT) === 'timed-out') throw new Error('Rattle 响应超时');
    return decode(receiveMessageOnPort(this.port)?.message);
  }
  close() {
    this.failed = true;
    this.port.close();
    void this.worker.terminate();
  }
}

function result<T>(response: Exclude<ValueFrame, { effect: string }>): T {
  if ('error' in response) throw new DomainError(response.status, response.error);
  return response.value as T;
}

let primary: Channel | undefined;
let busy = false;

// 仅用于本地同步计算和事务。effect 抛错时丢弃该进程，不重放写请求。
export function core<T>(op: string, input: unknown, handle?: Effects): T {
  if (busy) throw new Error('不能重入 Rattle 事务');
  if (primary?.failed) { primary.close(); primary = undefined; }
  const channel = primary ??= new Channel();
  busy = true;
  let response: ValueFrame;
  try {
    response = channel.sync({ op, input });
    while ('effect' in response) {
      if (!handle) throw new Error('未开放该 I/O 操作');
      const value = handle(response.effect, response.input);
      if (value instanceof Promise) throw new Error('事务中不能等待网络');
      response = channel.sync({ value: value ?? null });
    }
  } catch (e) {
    channel.close();
    primary = undefined;
    throw e;
  } finally {
    busy = false;
  }
  return result<T>(response);
}

// Long-running operations may wait on network I/O or the terminal. Give each
// flow its own short-lived pipe and never count an effect against the core timeout.
export async function flow<T>(op: string, input: unknown, handle: Effects, deadline = Infinity): Promise<T> {
  const channel = new Pipe();
  const exchange = async (frame: unknown) => {
    const line = encode(frame);
    const remaining = Math.min(TIMEOUT, deadline - Date.now());
    if (remaining < 1) throw new Error('Rattle 响应超时');
    const packet = await new Promise<Packet>(resolve => {
      const timer = setTimeout(() => channel.close('Rattle 响应超时'), remaining);
      channel.send(line, msg => { clearTimeout(timer); resolve(msg); });
    });
    return decode(packet);
  };
  try {
    let response = await exchange({ op, input });
    while ('effect' in response) {
      const value = await handle(response.effect, response.input);
      response = await exchange({ value: value ?? null });
    }
    return result<T>(response);
  } finally {
    channel.close();
  }
}

export function closeCores() {
  primary?.close();
  primary = undefined;
}

export function checkCore(): void {
  const reply = core<{ core: string; abi: number }>('version', {});
  if (reply?.core !== 'teamlink' || reply.abi !== 1) throw new Error('TeamLink 的 Rattle 内核与当前适配器版本不匹配，请重新构建');
}
