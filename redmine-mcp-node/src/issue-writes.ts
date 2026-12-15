import { array, isObject, neutralizeUntrustedMarkers, object, pythonRepr, pythonString, wrapUntrusted, type JsonObject } from './formatting.js';
import { ToolError } from './tool-registry.js';

const uploadKeys = ['token', 'filename', 'content_type', 'description'];
const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const fencedBlock = /^(```+|~~~+)[\s\S]*?^\1/gm;
const inlineCode = /(`+)[^`\n]*\1/g;
const evidenceHeading = /(?:^|\n)##[ \t]*佐證[^\n]*/;
const nextHeading = /\n##[ \t]/;

type Upload = Record<string, string>;
interface CustomField {
  id: number;
  value: unknown;
}

function embedImages(text: string, uploads: Upload[]): string {
  if (!text.trim() || !uploads.length) return text;
  let prose: string | undefined;
  const names = new Set<string>();
  for (const { filename, content_type: mime } of uploads) {
    if (!filename) continue;
    const contentType = mime?.trim().toLowerCase();
    const dot = contentType ? -1 : filename.lastIndexOf('.');
    const isImage = contentType ? contentType.startsWith('image/') : dot >= 0 && imageExtensions.has(filename.slice(dot + 1).toLowerCase());
    if (!isImage) continue;
    // Removing a code span can join parts of a filename. Plain notes need no stripping.
    prose ??= text.includes('`') || text.includes('~~~') ? text.replace(fencedBlock, '').replace(inlineCode, '') : text;
    if (!prose.includes(filename)) names.add(filename);
  }
  if (!names.size) return text;
  const heading = evidenceHeading.exec(text);
  const headingEnd = heading ? heading.index + heading[0].length : text.length;
  const nextSection = nextHeading.exec(text.slice(headingEnd));
  const offset = nextSection ? headingEnd + nextSection.index : text.length;
  const head = text.slice(0, offset).trimEnd();
  const tail = text.slice(offset).trimStart();
  const references = Array.from(names, (name) => /[\s()<>]/.test(name) ? `![](<${name}>)` : `![](${name})`);
  return `${head}\n\n${references.join('\n')}` + (tail ? `\n\n${tail}` : '');
}

export function attachUploads(payload: JsonObject, input: Upload[] | null): number {
  if (!input?.length) return 0;
  const uploads = input.map((item, index) => {
    const invalid = Object.keys(item).filter((key) => !uploadKeys.includes(key)).map(neutralizeUntrustedMarkers);
    if (invalid.length) {
      throw new ToolError(`uploads 第 ${index + 1} 筆含不支援的欄位：${invalid.join(', ')}；可用欄位為 ${uploadKeys.join(', ')}`);
    }
    const token = (Object.hasOwn(item, 'token') ? item.token : '').trim();
    if (!token) throw new ToolError(`uploads 第 ${index + 1} 筆缺少 token，請先用 upload_attachment 取得`);
    const entry: Upload = { token };
    for (const key of ['filename', 'content_type', 'description']) {
      if (item[key]) entry[key] = item[key];
    }
    return entry;
  });
  payload.uploads = uploads;
  // A note owns its attachments when both the note and description were supplied.
  for (const field of ['notes', 'description']) {
    const text = payload[field];
    if (typeof text === 'string' && text) {
      payload[field] = embedImages(text, uploads);
      break;
    }
  }
  return uploads.length;
}

function validateDate(value: string | null | undefined, field: string): void {
  if (value == null) return;
  if (value.length !== 10 || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) {
    throw new ToolError(`${field} 必須是 YYYY-MM-DD 格式（收到：${neutralizeUntrustedMarkers(pythonRepr(value))}）`);
  }
  const date = new Date(value + 'T00:00:00.000Z');
  if (value.startsWith('0000') || Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw new ToolError(`${field} 不是有效日期（收到：${neutralizeUntrustedMarkers(pythonRepr(value))}）`);
  }
}

function validateDescription(value: string | null): void {
  if (value === null) return;
  const trimmed = value.trim();
  if (!trimmed) throw new ToolError('description 不可為空白；請說明哪個功能、什麼情況下、發生什麼事');
  // Twenty UTF-16 units contain at least ten code points.
  if (trimmed.length < 20) {
    const length = Array.from(trimmed).length;
    if (length < 10) {
      throw new ToolError(`description 太短（去除空白後 ${length} 字，至少需 10 字）；請先取得該單別的骨架` +
        '（redmine-issue-writing skill，或 ~/.redmine-issue-guides/SKILL.md）並逐個章節補齊');
    }
  }
  if (/(?:^|\n)h[1-6]\.[ \t]/.test(value)) {
    throw new ToolError('description 使用了 textile 語法（行首的 h1.～h6. 標題），' +
      '站台的內文格式是 Markdown，這類標題會原樣顯示成純文字；請改用 Markdown 的 ## 標題');
  }
}

// Python int() accepts Unicode decimal digits as well as ASCII digits.
function decimalDigit(char: string): string {
  let point = char.codePointAt(0)!;
  let offset = 0;
  while (/\p{Decimal_Number}/u.test(String.fromCodePoint(point - 1))) {
    point--;
    offset++;
  }
  return String(offset % 10);
}

function customFieldId(key: string): number {
  if (/^[0-9]+$/.test(key)) {
    const id = Number(key);
    if (Number.isSafeInteger(id)) return id;
  }
  const candidate = key.trim().replace(/\p{Decimal_Number}/gu, decimalDigit);
  const number = Number(candidate.replaceAll('_', ''));
  if (!/^[+-]?\d+(?:_\d+)*$/.test(candidate) || !Number.isSafeInteger(number)) {
    throw new ToolError(`custom_fields 的 key 必須是自訂欄位的數字 id（收到：${neutralizeUntrustedMarkers(pythonRepr(key))}），` +
      '可用 list_custom_fields 查詢欄位 id');
  }
  return number;
}

const issueFields = [
  'project_id','subject','description','tracker_id','status_id','priority_id','assigned_to_id','parent_issue_id',
  'done_ratio','start_date','due_date',
] as const;

export function issuePayload(fields: {
  project_id?: string; subject: string | null; description: string | null; tracker_id: number | null;
  status_id: number | null; priority_id: number | null; assigned_to_id: number | null; parent_issue_id: number | null;
  done_ratio?: number | null; start_date: string | null; due_date: string | null; custom_fields: JsonObject | null;
}): JsonObject {
  validateDate(fields.start_date, 'start_date');
  validateDate(fields.due_date, 'due_date');
  validateDescription(fields.description);
  const payload: JsonObject = {};
  for (const key of issueFields) {
    const value = fields[key];
    if (value != null) payload[key] = value;
  }
  if (fields.custom_fields) {
    const customFields = Object.entries(fields.custom_fields).map(([id, value]) => ({id: customFieldId(id), value}));
    if (customFields.length) payload.custom_fields = customFields;
  }
  return payload;
}

const nestedIds = new Map([
  ['tracker_id', 'tracker'], ['status_id', 'status'], ['priority_id', 'priority'],
  ['assigned_to_id', 'assigned_to'], ['parent_issue_id', 'parent'],
]);
const comparable = new Set([
  ...nestedIds.keys(), 'subject', 'start_date', 'due_date', 'done_ratio', 'project_id', 'description', 'custom_fields',
]);

type Ignored = { field: string; sent?: unknown; actual?: unknown };
type Verification = { unchecked: string[] } & ({ applied: string[]; ignored: Ignored[] } | { error: string });

function sameValue(sent: unknown, actual: unknown): boolean {
  if (sent === actual) return true;
  // Only shortcut dense lists of equal strings. Other values keep Python's text comparison.
  if (Array.isArray(sent) && Array.isArray(actual) && sent.length === actual.length) {
    let i = 0;
    while (i < sent.length && typeof sent[i] === 'string' && sent[i] === actual[i]) i++;
    if (i === sent.length) return true;
  }
  const comparableText = (value: unknown) => value == null ? '' : pythonString(value).trim();
  return comparableText(sent) === comparableText(actual);
}

function normalizedText(value: unknown): string {
  return pythonString(value ?? '').replace(/\r\n?/g, '\n').trim();
}

function ignoredCustomFields(sent: CustomField[], actual: unknown): Ignored[] {
  if (sent.length === 1) {
    const [{ id, value }] = sent;
    const rows = array(actual);
    let current: unknown;
    // Preserve the last matching value if Redmine repeats a field ID.
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (isObject(row) && row.id === id) { current = row.value; break; }
    }
    return sameValue(value, current) ? [] : [{ field: 'custom_field_' + id, sent: value, actual: current }];
  }
  // Resolve only requested IDs. Walking backwards preserves last-match semantics
  // and lets a sparse update stop as soon as every requested field is found.
  const missing = Symbol();
  const byId = new Map<unknown, unknown>();
  for (const { id } of sent) byId.set(id, missing);
  let remaining = byId.size;
  const rows = array(actual);
  for (let i = rows.length - 1; i >= 0 && remaining; i--) {
    const row = rows[i];
    if (isObject(row) && byId.get(row.id) === missing) {
      byId.set(row.id, row.value);
      remaining--;
    }
  }
  const ignored: Ignored[] = [];
  for (const { id, value } of sent) {
    const found = byId.get(id);
    const current = found === missing ? undefined : found;
    if (!sameValue(value, current)) ignored.push({field: 'custom_field_' + id, sent: value, actual: current});
  }
  return ignored;
}

function checkedValue(field: string, sent: unknown, issue: JsonObject): Ignored[] {
  if (field === 'custom_fields') return ignoredCustomFields(sent as CustomField[], issue.custom_fields);
  if (field === 'project_id') {
    const project = object(issue.project);
    const actual = /^\d+$/.test(String(sent).trim()) ? project.id : project.identifier;
    if (sameValue(sent, actual)) return [];
    return [{ field, sent, actual: project.id }];
  }
  const nested = nestedIds.get(field);
  const actual = nested ? object(issue[nested]).id : issue[field];
  if (sent === actual) return [];
  const same = field === 'description' ? normalizedText(sent) === normalizedText(actual) : sameValue(sent, actual);
  return same ? [] : [{ field, sent, actual }];
}

export function uncheckedFields(payload: JsonObject, sortedKeys = Object.keys(payload).sort()): string[] {
  return sortedKeys.filter(field => !comparable.has(field));
}

function formattedIgnoredValue(value: unknown): unknown {
  if (typeof value === 'string') return wrapUntrusted(value);
  if (Array.isArray(value)) return value.map(formattedIgnoredValue);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [neutralizeUntrustedMarkers(key), formattedIgnoredValue(item)]));
  return value ?? null;
}

export function previewChanges(payload: JsonObject, current?: JsonObject): JsonObject[] {
  const changes: JsonObject[] = [];
  for (const [field, sent] of Object.entries(payload)) {
    if (!comparable.has(field)) continue;
    if (!current) changes.push({ field, after: formattedIgnoredValue(sent) });
    else for (const diff of checkedValue(field, sent, current)) {
      changes.push({ field: diff.field, before: formattedIgnoredValue(diff.actual), after: formattedIgnoredValue(diff.sent) });
    }
  }
  return changes;
}

export async function verifyCreatedIssue(payload: JsonObject, issue: JsonObject, compact: boolean,
  lookup: (id: number) => Promise<JsonObject>): Promise<Verification> {
  const project = object(issue.project);
  const numeric = /^\d+$/.test(String(payload.project_id).trim());
  const id = project.id;
  const validId = typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
  const hasIdentifier = (value: unknown) => typeof value === 'string' && !!value.trim();
  if (numeric ? validId : hasIdentifier(project.identifier)) return verifyPayload(payload, issue, compact);
  if (!numeric && validId) {
    try {
      const detail = await lookup(id);
      if (detail.id === id && hasIdentifier(detail.identifier)) {
        return verifyPayload(payload, { ...issue, project: detail }, compact);
      }
    } catch {
      // The POST already succeeded. A failed read cannot establish a mismatch.
    }
  }
  const { project_id, ...remaining } = payload;
  const result = verifyPayload(remaining, issue, compact);
  result.unchecked.push('project_id');
  result.unchecked.sort();
  return result;
}

export function verifyPayload(payload: JsonObject, issue: JsonObject, compact = false, knownUnchecked?: string[]): Verification {
  const unchecked = knownUnchecked ?? [];
  if (!Object.keys(issue).length) {
    return { error: 'Redmine 未回傳 issue 內容，本次無法確認欄位是否實際套用', unchecked: knownUnchecked ?? uncheckedFields(payload) };
  }
  const applied: string[] = [];
  const ignored: Ignored[] = [];
  for (const [field, sent] of Object.entries(payload)) {
    if (!comparable.has(field)) {
      if (!knownUnchecked) unchecked.push(field);
      continue;
    }
    const mismatches = checkedValue(field, sent, issue);
    if (!mismatches.length) applied.push(field);
    for (const item of mismatches) {
      ignored.push(compact ? {field: item.field} :
        { field: item.field, sent: formattedIgnoredValue(item.sent), actual: formattedIgnoredValue(item.actual) });
    }
  }
  return { applied: applied.sort(), ignored, unchecked: knownUnchecked ?? unchecked.sort() };
}

export function warningFor(verified: Verification, compact = false): { warning: string } | Record<string, never> {
  if (!('ignored' in verified) || !verified.ignored.length) return {};
  if (compact) return {warning: 'verified.ignored 列出未套用的欄位，請確認權限與專案設定後重送，勿回報完成。'};
  const detail = verified.ignored.map(({ field, sent, actual }) =>
    `${field} 未套用（送出 ${pythonRepr(sent)}，實際 ${pythonRepr(actual)}）`,
  ).join('；');
  return { warning: detail + '。Redmine 會靜默丟棄專案未啟用或無權限的值' +
    '（例如該專案未啟用此 tracker、workflow 不允許此狀態轉換、' +
    '指定的負責人不是專案成員），HTTP 仍會回報成功。請確認後重送，不要當成已完成。' };
}
