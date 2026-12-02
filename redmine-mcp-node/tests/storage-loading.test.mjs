import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('foreground attachment stores load ZIP dependencies only for the requested lifecycle operation', async () => {
  const require = createRequire(import.meta.url);
  const reader = require.resolve('yauzl'), writer = require.resolve('yazl');
  await import('../dist/storage/windows-store.js');
  await import('../dist/storage/posix-store.js');
  assert.ok(!require.cache[reader], 'loaded the archive reader for a foreground operation');
  assert.ok(!require.cache[writer], 'loaded the archive writer for a foreground operation');

  // A one-entry stored ZIP created with Python zipfile, containing the three bytes "abc".
  const packed = Buffer.from('UEsDBBQAAAAAAAAAIVLCQSQ1AwAAAAMAAAAHAAAAYWJjLnR4dGFiY1BLAQIUABQAAAAAAAAAIVLCQSQ1AwAAAAMAAAAHAAAAAAAAAAAAAACAAQAAAABhYmMudHh0UEsFBgAAAAABAAEANQAAACgAAAAAAA==', 'base64');
  const dir = await mkdtemp(join(tmpdir(), 'rm-zip-load-'));
  const path = join(dir, 'prior.zip');
  try {
    await writeFile(path, packed);
    const handle = await open(path, 'r');
    try {
      const { verifyArchive } = await import('../dist/storage/posix-archive.js');
      await verifyArchive(handle.fd, {
        filename: 'abc.txt', size: 3, sha256: createHash('sha256').update('abc').digest('hex'),
      });
      assert.ok(require.cache[reader]);
      assert.ok(!require.cache[writer], 'recovery verification loaded the archive writer');
    } finally { await handle.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
