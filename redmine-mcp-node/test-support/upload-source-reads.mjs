import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, truncateSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { mock } from 'node:test';
import * as handles from '../dist/storage/windows-handles.js';

let sourceHandle, beforeRead, shortRead, requests = [];
mock.module(new URL('../dist/storage/windows-handles.js', import.meta.url), { namedExports: {
  ...handles,
  openFile(parent, name, ...args) {
    const h = handles.openFile(parent, name, ...args);
    if (name === 'source.bin') sourceHandle = h;
    return h;
  },
  readHandle(h, length) {
    if (h !== sourceHandle) return handles.readHandle(h, length);
    requests.push(length);
    const change = beforeRead;
    beforeRead = undefined;
    change?.();
    return handles.readHandle(h, Math.min(length, shortRead ?? length));
  },
}});
const { createWindowsAttachmentStore } = await import('../dist/storage/windows-store.js');
const base = await mkdtemp(join(tmpdir(), 'rm-upload-reads-'));
const parent = handles.openDirectory(base);
const allowed = handles.createPrivateDirectory(parent, 'allowed');
try {
  handles.closeHandle(handles.createPrivateDirectory(parent, 'managed'));
  let now = new Date('2026-01-01T00:00:00Z');
  const store = createWindowsAttachmentStore({root: join(base, 'managed'), clock: () => now});
  const uploadRoot = join(base, 'allowed'), source = join(uploadRoot, 'source.bin');
  const put = data => {
    const h = handles.openFile(allowed, 'source.bin', 'create');
    try { handles.writeHandle(h, data); } finally { handles.closeHandle(h); }
  };
  const fixture = Buffer.alloc(512 * 1024, 157);
  put(fixture);
  const stage = await store.stageDownload('https://example.test', 'source.bin');
  stage.writer.end(fixture); await once(stage.writer, 'finish');
  const managed = await store.publish(stage);
  now = new Date('2026-01-02T00:00:00Z');
  for (const [path, root] of [[source, uploadRoot], [managed, null]]) {
    requests = [];
    assert.deepEqual(await store.borrowSource(path, fixture.length, root), fixture);
    assert.equal(requests.length, 2, 'one payload read and one EOF check on a stable source');
    assert.equal(requests[1], 1);
  }
  const item = dirname(managed);
  const record = join(dirname(dirname(item)), 'records', basename(item) + '.json');
  assert.equal(Date.parse(JSON.parse(await readFile(record)).last_used_at), now.getTime());

  // Alter the real file after measurement but just before the first native read.
  truncateSync(source, 5);
  beforeRead = () => appendFileSync(source, 'ab');
  assert.deepEqual(await store.borrowSource(source, 7, uploadRoot), Buffer.concat([fixture.subarray(0, 5), Buffer.from('ab')]));
  beforeRead = () => appendFileSync(source, 'c');
  await assert.rejects(store.borrowSource(source, 7, uploadRoot), /File exceeds size limit/);
  beforeRead = () => truncateSync(source, 3);
  assert.deepEqual(await store.borrowSource(source, 3, uploadRoot), fixture.subarray(0, 3));
  shortRead = 1;
  assert.deepEqual(await store.borrowSource(source, 3, uploadRoot), fixture.subarray(0, 3));
  shortRead = undefined;
  await assert.rejects(store.borrowSource(source, 0, uploadRoot), /File exceeds size limit/);
  truncateSync(source, 0);
  assert.equal((await store.borrowSource(source, 0, uploadRoot)).length, 0);

  const large = Buffer.alloc(16 * 1024 * 1024 + 1, 193);
  await rm(source); put(large); requests = [];
  assert.deepEqual(await store.borrowSource(source, large.length, uploadRoot), large);
  assert.ok(Math.max(...requests) <= 65536, 'large sources must keep bounded read allocations');
} finally {
  handles.closeHandle(allowed); handles.closeHandle(parent);
  await rm(base, {recursive: true, force: true});
}
