import { createRequire } from 'node:module';
import zlib from 'node:zlib';

// Node 22.0 and 22.1 use the same incremental checksum via the JS implementation.
export function selectArchiveCrc32(): typeof zlib.crc32 {
  return zlib.crc32 ?? createRequire(import.meta.url)('buffer-crc32').unsigned;
}
