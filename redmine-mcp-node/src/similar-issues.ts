import { flattenRef, isObject, object, records, wrapUntrusted, type JsonObject } from './formatting.js';
import { requestObject, type Site } from './sites.js';
import { TransportError } from './transport.js';

const pageLimit = 5;
const pageSize = 100;

// Keep error codes separate so a common code cannot outrank a matching feature on its own.
function features(subject: string) {
  const text = subject.normalize('NFKC').toLowerCase().replace(/登錄/g, '登入')
    .replace(/匯出/g, '導出').replace(/無法|失敗|不能|異常/g, '錯誤');
  const codes = new Set<string>();
  const words = new Set<string>();
  for (const [part] of text.matchAll(/[a-z]+[-_]?\d+[a-z0-9_-]*|[a-z]+|\d+|[\p{Script=Han}]+/gu)) {
    if (/^(?:[a-z]+[-_]?\d|[45]\d\d$)/.test(part)) codes.add(part);
    else if (/^[a-z0-9]/.test(part)) words.add(part);
    else {
      const chars = Array.from(part);
      for (let i = 1; i < chars.length; i++) words.add(chars[i-1] + chars[i]);
    }
  }
  return { text: text.trim(), codes, words };
}

function compare(query: ReturnType<typeof features>, subject: string) {
  const candidate = features(subject);
  const exact = query.text === candidate.text;
  const common = [...query.words].filter(w => candidate.words.has(w));
  const codes = [...query.codes].filter(w => candidate.codes.has(w));
  const mismatch = query.codes.size && candidate.codes.size && !codes.length;
  const overlap = 2 * common.length / Math.max(1, query.words.size + candidate.words.size);
  if (!exact && !codes.length && (overlap < 0.2 || !common.some(w => w !== '錯誤'))) return;
  const score = exact ? 1 : Math.max(0, overlap * 0.75 + (codes.length ? 0.24 : 0) - (mismatch ? 0.15 : 0));
  const reasons: string[] = [], differences: string[] = [];
  if (exact) reasons.push('主旨正規化後一致');
  if (codes.length) reasons.push('相同代碼 ' + codes.slice(0,3).join('、'));
  if (common.length) reasons.push('共同詞組 ' + common.slice(0,5).join('、'));
  if (mismatch) differences.push('代碼不同');
  if (!exact) {
    const extra = [...candidate.words, ...candidate.codes].filter(w => !query.words.has(w) && !query.codes.has(w));
    const missing = [...query.words,...query.codes].filter(w => !candidate.words.has(w) && !candidate.codes.has(w));
    if (extra.length) differences.push('僅候選單有 ' + extra.slice(0,3).join('、'));
    if (missing.length) differences.push('僅查詢有 ' + missing.slice(0,3).join('、'));
    if (!differences.length) differences.push('主旨用字或順序不同');
  }
  return { score: Math.round(score * 100), reasons, differences };
}

function failure(error: unknown) {
  if (error instanceof TransportError && error.code === 'challenge') {
    return `非 JSON 回應（HTTP ${error.status}），請檢查站台 URL、反向代理或 WAF`;
  }
  if (error instanceof TransportError && error.code === 'auth') return '權限不足';
  return '讀取失敗或逾時';
}

export async function searchSimilar(target: Site, project: string, subject: string, signal: AbortSignal) {
  const query = features(subject);
  const warnings = new Set<string>();
  const seen = new Set<number>();
  const candidates: {id:number; score:number; subject:string; status:unknown}[] = [];
  let total: number | null = null, scanned = 0, offset = 0, pages = 0;
  try {
    const projectId = /^\d+$/.test(project) ? Number(project) :
      object((await requestObject(target, 'GET', '/projects/' + encodeURIComponent(project) + '.json', {signal})).project).id;
    if (typeof projectId !== 'number' || !Number.isSafeInteger(projectId) || projectId <= 0) throw new Error();
    for (; pages < pageLimit;) {
      signal.throwIfAborted();
      const raw = await requestObject(target, 'GET', '/issues.json', {signal, query:{
        project_id: projectId, subproject_id: '!*', status_id: '*', sort: 'id:desc', limit: pageSize, offset,
      }});
      pages++;
      if (!Array.isArray(raw.issues) || raw.offset !== offset) {
        warnings.add('缺少清單或分頁位置不符');
        break;
      }
      const count = raw.total_count;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) warnings.add('無有效總筆數');
      else {
        if (total !== null && total !== count) warnings.add('查詢期間總筆數變動');
        total = count;
      }
      for (const issue of raw.issues.slice(0,pageSize)) {
        if (!isObject(issue) || object(issue.project).id !== projectId || typeof issue.id !== 'number' ||
            !Number.isSafeInteger(issue.id) || issue.id < 1 || typeof issue.subject !== 'string' || !issue.subject.trim()) {
          warnings.add('已略過專案不符或資料不完整的項目');
          continue;
        }
        if (seen.has(issue.id)) { warnings.add('分頁有重複項目'); continue; }
        seen.add(issue.id);
        scanned++;
        const match = compare(query, issue.subject.slice(0,1024));
        if (match) candidates.push({id:issue.id,subject:wrapUntrusted(issue.subject),status:issue.status,...match});
      }
      offset += raw.issues.length;
      if (raw.issues.length > pageSize || (total !== null && offset > total)) warnings.add('分頁範圍異常');
      if (total === null || offset >= total) break;
      if (!raw.issues.length || pages === pageLimit) { warnings.add('未讀完所有分頁'); break; }
    }
  } catch (error) {
    signal.throwIfAborted();
    warnings.add(failure(error));
  }

  const top = candidates.sort((a,b) => b.score - a.score || b.id - a.id).slice(0,5);
  const closed = new Map<unknown,boolean>();
  if (top.some(c => typeof object(c.status).is_closed !== 'boolean')) {
    try {
      const raw = await requestObject(target, 'GET', '/issue_statuses.json', {signal});
      for (const row of records(raw.issue_statuses)) {
        if (typeof row.id === 'number' && typeof row.is_closed === 'boolean') closed.set(row.id,row.is_closed);
      }
    } catch (error) {
      signal.throwIfAborted();
      warnings.add('狀態對照' + failure(error));
    }
  }
  const issues = top.map(({status,...candidate}) => {
    const ref = object(status);
    const isClosed = typeof ref.is_closed === 'boolean' ? ref.is_closed : closed.get(ref.id) ?? null;
    if (isClosed === null) warnings.add('部分工單無法確認結案狀態');
    return {...candidate,status:flattenRef(status),is_closed:isClosed};
  });
  return {project_id:project,scanned,total_count:total,pages,complete:!warnings.size,
    warnings:[...warnings],issues};
}
