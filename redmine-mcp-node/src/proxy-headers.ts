import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade']);

export function forwardedHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const connection = headers.connection?.toLowerCase().trim();
  const named = connection?.includes(',') ? new Set(connection.split(',').map(name => name.trim())) : undefined;
  const forwarded: IncomingHttpHeaders = Object.create(null);
  for (const name of Object.keys(headers)) {
    if (!hopByHop.has(name) && name !== connection && !named?.has(name)) forwarded[name] = headers[name];
  }
  return forwarded;
}

export function hasBearer(values: string[] | undefined, expected: Buffer): boolean {
  if (values?.length !== 1) return false;
  const value = values[0];
  if (value.length > expected.length || (value.length < expected.length && Buffer.byteLength(value) !== expected.length)) return false;
  const supplied = Buffer.from(value);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
