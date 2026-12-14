// Runs the app's own engine worker (vendor/engine/worker.js) unchanged inside a Node
// worker_thread: `self` is mapped onto parentPort, and fetch() of a file: URL (the
// kernel.wasm next to kernel.js) is served from disk.
import { parentPort } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const s = String(url);
  if (s.startsWith('file:')) return new Response(await readFile(new URL(s)), { status: 200 });
  return realFetch(url, options);
};
const self = { postMessage: (message, transfer) => parentPort.postMessage(message, transfer), onmessage: null };
globalThis.self = self;
parentPort.on('message', (data) => self.onmessage && self.onmessage({ data }));
await import('../../vendor/engine/worker.js');
