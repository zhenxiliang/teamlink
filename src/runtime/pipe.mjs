// Synchronous SQLite transactions alone need a worker; CLI flows use Pipe directly.
import { workerData } from 'node:worker_threads';
import { Pipe } from './wire.ts';

const { port, signal } = workerData;
function notify(packet) {
  port.postMessage(packet);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

try {
  const pipe = new Pipe();
  port.on('message', line => pipe.send(line, notify));
  port.on('close', () => pipe.close());
} catch (e) {
  port.on('message', () => notify({ failure: e.message }));
}
