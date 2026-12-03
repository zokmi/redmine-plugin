import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
// Keys depend solely on the validated URL. Bound both entry count and retained text.
const recent = new Map<string, string>();
/** Python-compatible subset for ordinary ASCII site URLs. */
export function siteStorageKey(input: string): string {
  const cached = recent.get(input);
  if (cached !== undefined) return cached;
  const invalid = () => { throw new Error('Invalid site URL'); };
  if (typeof input !== 'string' || /[^\x20-\x7e]/.test(input) || /[?#]/.test(input)) return invalid();
  const match = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(input.trim());
  if (!match || match[2].includes('@')) return invalid();
  const scheme = match[1].toLowerCase(), authority = match[2];
  let host: string, portText: string | undefined;
  if (authority.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::([0-9]*))?$/.exec(authority);
    if (!m || isIP(m[1]) !== 6) return invalid();
    host = `[${m[1].toLowerCase()}]`; portText = m[2];
  } else {
    const m = /^([^:\[\]\\\s]+)(?::([0-9]*))?$/.exec(authority);
    if (!m) return invalid();
    host = m[1].toLowerCase(); portText = m[2];
  }
  const port = portText ? Number(portText) : undefined;
  if (port !== undefined && (!Number.isSafeInteger(port) || port > 65535)) return invalid();
  const suffix = port === undefined || port === (scheme === 'http' ? 80 : 443) ? '' : `:${port}`;
  const path = match[3] ?? '';
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  const normalized = `${scheme}://${host}${suffix}${path.slice(0, end)}`;
  const key = createHash('sha256').update(normalized, 'utf8').digest('hex');
  if (input.length <= 2048) {
    if (recent.size >= 32) recent.delete(recent.keys().next().value!);
    recent.set(input, key);
  }
  return key;
}
