import {createInterface} from 'node:readline';
import { loadSettings } from './config.js';
import { startRuntimeStorage } from './runtime-storage.js';
import { createWorkerHttp } from './worker-http.js';

async function main() {
  const input = createInterface({input: process.stdin});
  const {value: token} = await input[Symbol.asyncIterator]().next();
  if (!token) throw new Error('Missing worker token');
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error('Invalid worker token');
  const settings = await loadSettings(process.env);
  const storage = await startRuntimeStorage();
  const service = createWorkerHttp(settings, token, {attachmentStore: storage.store});
  const shutdown = () => { storage.close(); void service.close().finally(() => process.exit(0)); };
  if (process.stdin.readableEnded) return shutdown();
  process.stdin.once('end', shutdown);
  console.log(await service.listen());
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Worker startup failed'); process.exitCode = 1; });
