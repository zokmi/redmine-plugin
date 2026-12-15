import { flattenRef, isObject, object, wrapUntrusted, type JsonObject } from './formatting.js';
import { fanOut, requestObject, type Site } from './sites.js';
import { ToolError } from './tool-registry.js';
import { TransportError } from './transport.js';

const buckets = ['overdue', 'today', 'future', 'no_due_date', 'unknown'] as const;
type Bucket = typeof buckets[number];

export function briefDate(zone?: string | null, now = new Date()) {
  try {
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone ?? undefined, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    return { time_zone: fmt.resolvedOptions().timeZone, date: fmt.format(now) };
  } catch {
    throw new ToolError('time_zone 必須是有效時區，例如 Asia/Taipei');
  }
}

function bucket(value: unknown, today: string): Bucket {
  if (value === null || value === '') return 'no_due_date';
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith('0000') ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) return 'unknown';
  return value < today ? 'overdue' : value === today ? 'today' : 'future';
}

interface Item {
  site: string;
  id: number;
  subject: string;
  status: string | null;
  due_date: string | null;
  bucket: Bucket;
  pending_verification: boolean | null;
}
interface Progress {
  rows: Map<number, Item>;
  warnings: Set<string>;
  total: number | null;
}

async function collect(site: Site, name: string, state: Progress, today: string,
  verification: Set<number> | undefined, signal: AbortSignal) {
  let offset = 0;
  const {rows, warnings} = state;
  for (;;) {
    signal.throwIfAborted();
    const page = await requestObject(site, 'GET', '/issues.json', {signal, query:{
      assigned_to_id:'me', status_id:'open', sort:'id:desc', limit:100, offset,
    }});
    signal.throwIfAborted();
    if (page.offset !== offset || !Array.isArray(page.issues)) {
      warnings.add('清單或分頁位置異常');
      break;
    }
    const count = page.total_count;
    const known = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
    if (!known) warnings.add('缺少有效總筆數');
    else {
      if (state.total !== null && state.total !== count) warnings.add('查詢期間總筆數變動');
      state.total = count;
    }
    const missing: Item[] = [];
    const previous = rows.size;
    for (const row of page.issues) {
      if (!isObject(row) || typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0) {
        warnings.add('已略過無法辨識的工單');
        continue;
      }
      if (rows.has(row.id)) { warnings.add('分頁工單重複，已去重'); continue; }
      const statusId = object(row.status).id;
      const group = bucket(row.due_date, today);
      const item: Item = {
        site:name, id:row.id, subject:wrapUntrusted(row.subject), status:flattenRef(row.status),
        due_date:group === 'unknown' ? null : String(row.due_date || '') || null, bucket:group,
        pending_verification: verification && typeof statusId === 'number' ? verification.has(statusId) : null,
      };
      if (verification && item.pending_verification === null) warnings.add('部分工單缺少狀態 ID');
      rows.set(row.id,item);
      if (!Object.hasOwn(row,'due_date')) missing.push(item);
    }
    // Retain all rows already received even if a detail request or later page times out.
    let next = 0;
    let challenge: TransportError | undefined;
    async function fillDates() {
      while (!challenge && next < missing.length) {
        signal.throwIfAborted();
        const item = missing[next++];
        try {
          const detail = object((await requestObject(site,'GET','/issues/' + item.id + '.json',{signal})).issue);
          signal.throwIfAborted();
          if (detail.id !== item.id) continue;
          item.bucket = bucket(detail.due_date,today);
          if (item.bucket !== 'unknown') item.due_date = String(detail.due_date || '') || null;
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof TransportError && error.code === 'challenge') challenge ??= error;
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(site.settings.maxConcurrentQueries ?? 1,missing.length)},fillDates));
    if (challenge) throw challenge;
    offset += page.issues.length;
    if (!known || offset >= count) break;
    if (previous === rows.size) { warnings.add('分頁未前進'); break; }
  }
  if (rows.size !== state.total) warnings.add('可辨識工單數與清單總數不符');
  return true;
}

export async function dailyBrief(targets: ReadonlyMap<string,Site>, zone: string | null,
  mapping: Record<string,number[]> | null, signal: AbortSignal, timeoutMs?: number) {
  const day = briefDate(zone);
  const verification = new Map<string,Set<number>>();
  for (const [name,ids] of Object.entries(mapping ?? {})) {
    if (!targets.has(name) || !ids.length) throw new ToolError('verification_status_ids 須指定查詢中的站台與非空狀態清單');
    verification.set(name,new Set(ids));
  }
  const progress = new Map<string,Progress>();
  for (const name of targets.keys()) progress.set(name,{rows:new Map(),warnings:new Set(),total:null});
  const result = await fanOut(targets, async (site,inner) => {
    const name = site.settings.name;
    return collect(site,name,progress.get(name)!,day.date,verification.get(name),inner);
  },{signal,timeoutMs});
  const counts = {overdue:0,today:0,future:0,no_due_date:0,unknown:0};
  const issues: Item[] = [];
  let complete = targets.size > 0;
  const sites = Object.fromEntries([...progress].map(([name,{rows,warnings,total}]) => {
    const {error,error_code,http_status} = object(result.payload[name]);
    if (typeof error === 'string') warnings.add(error);
    let pending: number | null = verification.has(name) ? 0 : null;
    for (const item of rows.values()) {
      if (item.bucket === 'unknown') warnings.add('部分到期日無法確認');
      if (item.pending_verification === null) pending = null;
      else if (pending !== null && item.pending_verification) pending++;
      counts[item.bucket]++;
      issues.push(item);
    }
    if (warnings.size) complete = false;
    return [name,{received:rows.size,total_count:total,complete:!warnings.size,warnings:[...warnings],
      ...(error_code === 'challenge' ? {error_code,http_status} : {}),
      pending_verification:error && !rows.size ? null : pending}];
  }));
  issues.sort((a,b) => buckets.indexOf(a.bucket) - buckets.indexOf(b.bucket) ||
    (a.due_date ?? '').localeCompare(b.due_date ?? '') || a.site.localeCompare(b.site) || a.id - b.id);
  return {...day,complete,total:issues.length,counts,sites,issues};
}
