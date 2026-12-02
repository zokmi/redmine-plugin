import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const jsCrc = createRequire(import.meta.url)('buffer-crc32');
for (const mode of ['native', 'fallback']) {
  test('POSIX archive validates the full member using ' + mode + ' CRC32', {
    skip: mode === 'native' && !zlib.crc32,
  }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'rm-crc-'));
    const source = join(dir, 'source'), archive = join(dir, 'archive.zip');
    const bytes = Buffer.alloc(300000, 42);
    await writeFile(source, bytes);
    const input = await open(source, 'r'), output = await open(archive, 'w+');
    t.after(async () => { await input.close(); await output.close(); await rm(dir, {recursive: true, force: true}); });
    const check = mode === 'native' ? zlib.crc32 : jsCrc.unsigned;
    const seeds = [];
    const counted = (chunk, seed) => { seeds.push(seed); return check(chunk, seed); };
    const original = zlib.crc32;
    zlib.crc32 = mode === 'native' ? counted : undefined;
    t.after(() => { zlib.crc32 = original; });
    if (mode === 'fallback') t.mock.method(jsCrc, 'unsigned', counted);
    const { writeArchive, verifyArchive } = await import('../dist/storage/posix-archive.js?crc=' + mode);
    const record = {filename: 'payload.dat', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')};
    await writeArchive(input.fd, output.fd, record);
    seeds.length = 0;
    await verifyArchive(output.fd, record);
    assert.ok(seeds.some(seed => seed > 0), 'incrementally verified the complete member');
    const zip = await readFile(archive);
    const header = zip.lastIndexOf(Buffer.from('504b0102', 'hex'));
    assert.ok(header >= 0);
    zip[header + 16] ^= 1;
    await output.write(zip, 0, zip.length, 0);
    await assert.rejects(verifyArchive(output.fd, record), /ZIP content mismatch/);
  });
}
