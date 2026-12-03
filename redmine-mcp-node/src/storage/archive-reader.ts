import type { Readable } from 'node:stream';
import { RandomAccessReader, fromRandomAccessReaderPromise } from 'yauzl';

type ReadRange = (start: number, end: number) => Readable;
type ReadInto = (buffer: Buffer, offset: number, length: number, position: number) => number | Promise<number>;

class HandleReader extends RandomAccessReader {
  constructor(private readonly readRange: ReadRange, private readonly readInto: ReadInto) { super(); }
  _readStreamForRange(start: number, end: number): Readable { return this.readRange(start, end); }
  // yauzl supplies a destination for directory/header reads. Only the compressed
  // member needs a stream. Complete short reads before exposing the buffer.
  read(buffer: Buffer, offset: number, length: number, position: number, done: (error: Error | null) => void): void {
    const fill = async () => {
      let filled = 0;
      while (filled < length) {
        const count = await this.readInto(buffer, offset + filled, length - filled, position + filled);
        if (!count) throw new Error('Unexpected end of archive');
        filled += count;
      }
    };
    void fill().then(() => done(null), done);
  }
  // The store owns the fd or native handle for the entire lifecycle operation.
  close(done: (error: Error | null) => void): void { done(null); }
}

export function openArchive(size: number, readRange: ReadRange, readInto: ReadInto) {
  return fromRandomAccessReaderPromise(new HandleReader(readRange, readInto), size, {
    lazyEntries: true, autoClose: false, strictFileNames: true,
  });
}
