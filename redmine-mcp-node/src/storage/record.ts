/** Validated subset of the Python attachment storage schema v1. No filesystem access. */
export interface ItemRecord {
  site_key: string; item_id: string; filename: string;
  created_at: string; last_used_at: string;
  state: 'active' | 'archive_published' | 'archived';
  size: number; sha256: string; archived_at: string | null; schema_version: 1;
}

// Python records microseconds. Round up before comparing with the millisecond clock.
function ceilTimestamp(value: string): number {
  const fraction = /\.(\d+)\+00:00$/.exec(value)?.[1] ?? '';
  return Date.parse(value) + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
}

export function isSweepDue(record: ItemRecord, now: number): boolean {
  const day = 86_400_000;
  if (record.state === 'archived') {
    const origin = record.archived_at ?? record.created_at;
    if (!(now - ceilTimestamp(origin) >= 30 * day)) return false;
    if (record.last_used_at !== origin && ceilTimestamp(record.last_used_at) > now) return false;
    return record.created_at === origin || record.created_at === record.last_used_at || !(ceilTimestamp(record.created_at) > now);
  }
  const used = ceilTimestamp(record.last_used_at);
  if (used > now || (record.state === 'active' && !(now - used >= 7 * day))) return false;
  const created = record.created_at === record.last_used_at ? used : ceilTimestamp(record.created_at);
  if (created > now) return false;
  let archived = created;
  if (record.archived_at != null && record.archived_at !== record.created_at) {
    archived = record.archived_at === record.last_used_at ? used : ceilTimestamp(record.archived_at);
  }
  return !(archived > now);
}

// Records are reopened while verifying and publishing an attachment.
const validTimestamps = new Set<string>();
function utcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 25 || value.length > 32) return false;
  if (validTimestamps.has(value)) return true;
  // Python's isoformat() emits this form. Keep the original microseconds intact.
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\+00:00$/.exec(value);
  if (!m) return false;
  const [, yy, mm, dd, hh, mi, ss] = m;
  const y = Number(yy), month = Number(mm), day = Number(dd);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const valid = y >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
    && Number(hh) <= 23 && Number(mi) <= 59 && Number(ss) <= 59;
  if (valid) {
    if (validTimestamps.size === 32) validTimestamps.delete(validTimestamps.values().next().value!);
    validTimestamps.add(value);
  }
  return valid;
}

export function parseItemRecord(input: unknown): ItemRecord {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid attachment record');
  const r = input as Record<string, unknown>;
  const bad = () => { throw new Error('Invalid attachment record'); };
  if (typeof r.site_key !== 'string' || !/^[0-9a-f]{64}$/.test(r.site_key)
      || typeof r.item_id !== 'string' || !/^[0-9a-f]{32}$/.test(r.item_id)
      || typeof r.filename !== 'string' || !r.filename || ['.', '..', '.download.part'].includes(r.filename)
      || /[/\\\0:]/.test(r.filename)
      || !utcTimestamp(r.created_at) || (r.last_used_at !== r.created_at && !utcTimestamp(r.last_used_at))
      || (r.state !== 'active' && r.state !== 'archive_published' && r.state !== 'archived')
      || !Number.isSafeInteger(r.size) || (r.size as number) < 0
      || typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256)
      || r.schema_version !== 1
      || (r.archived_at != null && r.archived_at !== r.created_at && r.archived_at !== r.last_used_at && !utcTimestamp(r.archived_at))
      || (r.state !== 'active' && r.archived_at == null)) bad();
  return {
    site_key: r.site_key as string, item_id: r.item_id as string, filename: r.filename as string,
    created_at: r.created_at as string, last_used_at: r.last_used_at as string,
    state: r.state as ItemRecord['state'], size: r.size as number, sha256: r.sha256 as string,
    archived_at: (r.archived_at ?? null) as string | null, schema_version: 1,
  };
}

// Both records have been normalized to the complete v1 schema by parseItemRecord.
export function sameRecord(a: ItemRecord, b: ItemRecord): boolean {
  for (const key in a) {
    const field = key as keyof ItemRecord;
    if (Object.hasOwn(a, field) && a[field] !== b[field]) return false;
  }
  return true;
}
