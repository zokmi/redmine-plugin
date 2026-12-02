import type { Readable } from 'node:stream';
import { RandomAccessReader, fromRandomAccessReaderPromise } from 'yauzl';

type ReadRange = (start: number, end: number) => Readable;

class HandleReader extends RandomAccessReader {
  constructor(private readonly readRange: ReadRange) { super(); }
  _readStreamForRange(start: number, end: number): Readable { return this.readRange(start, end); }
  // The store owns the fd or native handle for the entire lifecycle operation.
  close(done: (error: Error | null) => void): void { done(null); }
}

export function openArchive(size: number, readRange: ReadRange) {
  return fromRandomAccessReaderPromise(new HandleReader(readRange), size, {
    lazyEntries: true, autoClose: false, strictFileNames: true,
  });
}
