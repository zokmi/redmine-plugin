import { guardNote, verifyJournal } from './bdd-guard.js';
import { array, records, object, wrapUntrusted, type JsonObject } from './formatting.js';
import { previewChanges, uncheckedFields } from './issue-writes.js';
import { requestObject, type Site } from './sites.js';
import { ToolError } from './tool-registry.js';
import { TransportError } from './transport.js';
import { digest, reserve, type Reservation } from './write-ledger.js';

interface Options {
  review_key?: string | null;
  dry_run: boolean;
  idempotency_key: string | null;
  expected_updated_on?: string | null;
}
interface Operation {
  tool: 'create_issue' | 'update_issue' | 'add_issue_note';
  siteName: string;
  target: Site;
  signal: AbortSignal;
  issue: JsonObject;
  id?: number;
  defaultAssignee?: boolean;
  directory?: string;
  reviewDirectory?: string;
}

export async function safeWrite(op: Operation, options: Options, send: () => Promise<JsonObject>): Promise<JsonObject> {
  const { siteName: site, target, signal, issue, id, tool } = op;
  const { dry_run, idempotency_key: key, expected_updated_on: expected } = options;
  if (key != null && (!key.trim() || key.length > 256)) throw new ToolError('操作鍵不可空白或超過 256 字元');
  if (expected != null && !expected.trim()) throw new ToolError('expected_updated_on 不可空白');
  const approval = guardNote(op, options);
  let userId: number | undefined;
  const base = { site, ...(id == null ? {} : { issue_id: id }) };
  let reservation: Reservation | undefined;
  if (op.defaultAssignee || (key != null && !dry_run)) {
    const user = object((await requestObject(target, 'GET', '/users/current.json', { signal })).user);
    if (typeof user.id !== 'number' || !Number.isSafeInteger(user.id) || user.id <= 0) {
      throw new ToolError('Redmine 未回傳有效的當前帳號 ID，無法指派負責人');
    }
    userId = user.id;
    if (op.defaultAssignee) issue.assigned_to_id = user.id;
    if (key != null && !dry_run) {
      const url = new URL(target.settings.url).href.replace(/\/+$/, '');
      const claim = await reserve(digest([url, user.id, tool, key]), digest([id, expected, issue]), op.directory);
      if ('prior' in claim) return { ...base, ...claim.prior };
      reservation = claim;
    }
  }

  let outcome: 'release' | 'sent' | 'unknown' = 'release';
  let resultId = id;
  try {
    let current: JsonObject | undefined;
    if (id != null && (dry_run || expected != null)) {
      try {
        current = object((await requestObject(target, 'GET', '/issues/' + id + '.json', { signal,
          ...(approval && {query:{ include:'journals,attachments' }}) })).issue);
      } catch (error) {
        signal.throwIfAborted();
        return { ...base, status: 'precheck_failed', ...(error instanceof TransportError
          ? { error_code: error.code, http_status: error.status ?? null } : { error_code: 'unexpected' }) };
      }
      const stamp = current.updated_on;
      if (current.id !== id || typeof stamp !== 'string' || !Number.isFinite(Date.parse(stamp))) {
        return { ...base, status: 'precheck_failed', error_code: 'invalid_issue' };
      }
      if (expected != null && expected !== stamp) return { ...base, status: 'conflict', updated_on: stamp };
    }
    if (approval && (!Array.isArray(current?.journals) || !Array.isArray(current.attachments))) {
      throw new ToolError('無法核對註記與附件清單，停止寫入。');
    }
    if (approval && (records(current?.journals).some(j => j.notes === issue.notes) ||
        records(issue.uploads).some(u => records(current?.attachments).some(a => a.filename === u.filename)))) {
      throw new ToolError('已存在相同註記或同名附件，請核對原操作，勿重送。');
    }
    if (dry_run) return {
      ...approval?.preview(),
      ...base, dry_run: true, status: 'preview', updated_on: current?.updated_on ?? null,
      defaults: op.defaultAssignee ? { assigned_to_id: issue.assigned_to_id } : {},
      changes: previewChanges(issue, current),
      ...(issue.notes ? { note: { action: 'append', private: !!issue.private_notes } } : {}),
      filenames: array(issue.uploads).map(item => wrapUntrusted(object(item).filename)),
      unchecked: uncheckedFields(issue), warning: '尚未寫入，實際權限、流程與欄位套用結果須於送出後確認。',
    };
    signal.throwIfAborted();
    if (guardNote(op, options)?.request !== approval?.request) throw new ToolError('核准內容已變更');
    outcome = 'unknown';
    const result = await send();
    if (typeof result.id === 'number' && Number.isSafeInteger(result.id) && result.id > 0) resultId = result.id;
    if (reservation && resultId == null) return { ...base, status: 'unknown', warning: '未取得工單編號，請核對，勿重送。' };
    outcome = 'sent';
    if (approval && current && userId) {
      let readback: JsonObject = {status:'UNVERIFIED'};
      try {
        const after = object((await requestObject(target, 'GET', '/issues/' + id + '.json',
          { signal, query:{ include:'journals,attachments' } })).issue);
        readback = verifyJournal(current, after, issue, userId, approval.assets);
      } catch { /* Never retry a successful dispatch because verification failed. */ }
      result.bdd_readback = { ...readback, request_sha256:approval.request, review_key:options.review_key };
      if (readback.status !== 'PASS') result.warning = '已送出但回讀不符或未確認，禁止重送及結案。';
    }
    if (!reservation) return result;
    const unchecked = tool === 'add_issue_note' ? { verified: { unchecked: uncheckedFields(issue) } } : {};
    return { ...result, ...unchecked, status: 'sent' };
  } catch (error) {
    if (!reservation || outcome !== 'unknown') throw error;
    // A gateway response does not establish whether the upstream write succeeded.
    if (error instanceof TransportError && error.code === 'challenge') {
      return { ...base, status: 'unknown', error_code: error.code, http_status: error.status,
        warning: '送出後收到非 JSON 回應，無法確認寫入結果。請核對工單與歷程，勿重送或更換操作鍵。' };
    }
    if (error instanceof TransportError && (
      (error.code === 'auth' && (error.status === 401 || error.status === 403)) ||
      (error.code === 'not_found' && error.status === 404) ||
      (error.code === 'validation' && error.status === 422)
    )) {
      outcome = 'release';
      throw error;
    }
    return { ...base, status: 'unknown', warning: '無法確認寫入結果，請先核對工單與歷程，勿重送。' };
  } finally {
    try {
      reservation?.finish(outcome, resultId);
    } catch {
      // Keep the pending record. A receipt failure must never invite another write.
      throw new ToolError(outcome === 'release' ? '未送出，無法釋放操作鍵。' :
        '無法保存寫入結果，請先核對工單及歷程，勿重送。');
    }
  }
}
