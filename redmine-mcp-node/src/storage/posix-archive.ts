import { createHash } from 'node:crypto';
import { fstatSync, fsyncSync, read, writeSync, type BigIntStats } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { ZipFile as ZipWriter } from 'yazl';
import { RandomAccessReader, fromRandomAccessReaderPromise } from 'yauzl';
import { selectArchiveCrc32 } from './archive-crc.js';
import type { ItemRecord } from './record.js';

const crc32 = selectArchiveCrc32();
const readAt = promisify(read);

const IO_CHUNK = 256 * 1024;

function stamp(s: BigIntStats): string {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}

export function signature(fd: number): string {
  return stamp(fstatSync(fd, { bigint: true }));
}

export function fileSnapshot(fd: number): { size: number; signature: string } {
  const stat = fstatSync(fd, { bigint: true });
  return { size: Number(stat.size), signature: stamp(stat) };
}

export function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const n = writeSync(fd, data, offset, data.length - offset);
    if (!n) throw new Error('No progress writing attachment');
    offset += n;
  }
}

function range(fd: number, start: number, end: number): Readable {
  async function* bytes() {
    let pos = start;
    while (pos < end) {
      const chunk = Buffer.allocUnsafe(Math.min(IO_CHUNK, end - pos));
      const { bytesRead } = await readAt(fd, chunk, 0, chunk.length, pos);
      if (!bytesRead) throw new Error('Attachment changed during read');
      pos += bytesRead;
      yield bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
    }
  }
  return Readable.from(bytes());
}

export async function fingerprint(fd: number) {
  const { signature: before, size } = fileSnapshot(fd);
  const hash = createHash('sha256');
  if (!Number.isSafeInteger(size)) throw new Error('Attachment too large');
  const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK, size));
  let pos = 0;
  while (pos < size) {
    const length = Math.min(buffer.length, size - pos);
    const { bytesRead } = await readAt(fd, buffer, 0, length, pos);
    if (!bytesRead) throw new Error('Attachment changed during read');
    hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    pos += bytesRead;
  }
  if (signature(fd) !== before) throw new Error('Attachment changed during hashing');
  return { size, sha256: hash.digest('hex') };
}

class ArchiveReader extends RandomAccessReader {
  constructor(private readonly fd: number) { super(); }
  _readStreamForRange(start: number, end: number): Readable { return range(this.fd, start, end); }
  close(done: (error: Error | null) => void): void { done(null); }
}

export async function verifyArchive(fd: number, record: ItemRecord): Promise<string> {
  const { signature: stamp, size } = fileSnapshot(fd);
  const zip = await fromRandomAccessReaderPromise(new ArchiveReader(fd), size, {
    lazyEntries: true, autoClose: false, strictFileNames: true,
  });
  try {
    if (zip.entryCount !== 1) throw new Error('Unexpected ZIP entry count');
    let entries = 0;
    for await (const entry of zip.eachEntry()) {
      if (++entries !== 1 || entry.fileName !== record.filename || entry.uncompressedSize !== record.size) {
        throw new Error('ZIP member mismatch');
      }
      const stream = await zip.openReadStreamPromise(entry), hash = createHash('sha256');
      let size = 0, crc = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > record.size) throw new Error('ZIP exceeds recorded size');
        hash.update(chunk);
        crc = crc32(chunk, crc);
      }
      if (size !== record.size || crc !== entry.crc32 || hash.digest('hex') !== record.sha256) {
        throw new Error('ZIP content mismatch');
      }
    }
    if (entries !== 1 || signature(fd) !== stamp) throw new Error('ZIP changed during validation');
    return stamp;
  } finally { zip.close(); }
}

export async function writeArchive(source: number, fd: number, record: ItemRecord): Promise<void> {
  const writer = new ZipWriter();
  const output = writer.outputStream as Readable;
  const input = range(source, 0, record.size);
  input.on('error', error => output.destroy(error));
  writer.on('error', error => output.destroy(error));
  writer.addReadStream(input, record.filename, { size: record.size, forceZip64Format: true });
  writer.end();
  await pipeline(output, new Writable({
    write(chunk, _encoding, done) {
      try { writeAll(fd, chunk); done(); } catch (error) { done(error as Error); }
    },
  }));
  fsyncSync(fd);
  await verifyArchive(fd, record);
}
