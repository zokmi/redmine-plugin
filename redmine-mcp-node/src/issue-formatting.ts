import {
  array, flattenRef, formatAttachment, isObject, mapRecords, neutralizeUntrustedMarkers, object, records, wrapUntrusted, type JsonObject,
} from './formatting.js';

export function formatIssueSubjectRow(raw: JsonObject): JsonObject {
  return {
    id: raw.id ?? null,
    subject: wrapUntrusted(raw.subject),
  };
}

export function formatIssueRow(raw: JsonObject): JsonObject {
  const row = formatIssueSubjectRow(raw);
  row.status = flattenRef(raw.status);
  row.tracker = flattenRef(raw.tracker);
  row.assigned_to = flattenRef(raw.assigned_to);
  row.updated_on = raw.updated_on ?? null;
  return row;
}

function wrapFieldValue(value: unknown): unknown {
  if (typeof value === 'string') return wrapUntrusted(value);
  if (Array.isArray(value)) return value.map((entry) => typeof entry === 'string' ? wrapUntrusted(entry) : entry);
  return value ?? null;
}

function customFieldName(row: JsonObject): string {
  return neutralizeUntrustedMarkers(String(row.name || `#${row.id ?? 'None'}`));
}

export function selectedCustomFields(issue: JsonObject, ids: ReadonlySet<string>): JsonObject {
  const custom_fields: JsonObject[] = [];
  for (const row of array(issue.custom_fields)) {
    if (!isObject(row) || (typeof row.id !== 'number' && typeof row.id !== 'string') || !ids.has(String(row.id))) continue;
    custom_fields.push({ id: row.id, name: customFieldName(row), value: wrapFieldValue(row.value) });
  }
  return { id: issue.id ?? null, updated_on: issue.updated_on ?? null, custom_fields };
}

function formatCustomFields(value: unknown): JsonObject {
  const fields: JsonObject = {};
  for (const row of array(value)) {
    if (!isObject(row)) continue;
    const name = customFieldName(row);
    const field = { id: row.id ?? null, value: wrapFieldValue(row.value) };
    if (name === '__proto__') Object.defineProperty(fields, name, { value: field, enumerable: true, configurable: true, writable: true });
    else fields[name] = field;
  }
  return fields;
}

function preview(value: string, limit: number, prefix: number) {
  // Count and slice Unicode code points, like Python's str.
  if (value.length <= limit) return wrapUntrusted(value);
  const firstPair = value.search(/[\uD800-\uDBFF][\uDC00-\uDFFF]/);
  if (firstPair < 0) return { length: value.length, preview: wrapUntrusted(value.slice(0, prefix)), truncated: true };
  // Skip BMP spans and count consecutive pairs in batches. For mixed text,
  // scan a small window after each match to avoid one RegExp call per emoji.
  const runs = /(?:[\uD800-\uDBFF][\uDC00-\uDFFF]){1,256}/g;
  runs.lastIndex = firstPair;
  let length = value.length;
  let prefixEnd = prefix;
  for (let run; (run = runs.exec(value)) !== null;) {
    const count = run[0].length / 2;
    length -= count;
    if (run.index < prefixEnd) prefixEnd += Math.min(count, prefixEnd - run.index);
    if (count === 256) continue;
    let i = runs.lastIndex;
    const end = Math.min(i + 256, value.length);
    for (; i < end; i++) {
      if (value.codePointAt(i)! <= 0xffff) continue;
      length--;
      if (i < prefixEnd) prefixEnd++;
      i++;
    }
    runs.lastIndex = i;
  }
  if (length <= limit) return wrapUntrusted(value);
  return { length, preview: wrapUntrusted(value.slice(0, prefixEnd)), truncated: true };
}

function formatJournalValue(value: unknown): unknown {
  return typeof value === 'string' ? preview(value, 500, 200) : wrapFieldValue(value);
}

function summaryText(value: unknown) {
  return typeof value === 'string' ? preview(value, 600, 600) : wrapUntrusted(value);
}

function journalValueTable(journals: JsonObject[], start: number, end: number) {
  // A reference adds at most 4 suffix bytes and 10 index digits. Even the
  // shortest wrapped JSON string exceeds 50 bytes. Its second occurrence
  // covers the table header at index zero, and every later duplicate saves bytes.
  let repeats: Map<string, boolean> | undefined;
  let hasDuplicates = false;
  function count(value: unknown) {
    if (typeof value !== 'string') return;
    repeats ??= new Map();
    const prior = repeats.get(value);
    if (prior === undefined) repeats.set(value, false);
    else if (!prior) { repeats.set(value, true); hasDuplicates = true; }
  }
  for (let i = start; i < end; i++) {
    const details = journals[i].details;
    if (!Array.isArray(details)) continue;
    for (const detail of details) {
      if (isObject(detail)) { count(detail.old_value); count(detail.new_value); }
    }
  }
  if (!hasDuplicates || !repeats) return undefined;
  const indexes = new Map<string, number>();
  const values: unknown[] = [];
  for (const [raw, repeated] of repeats) {
    if (repeated) { indexes.set(raw, values.length); values.push(formatJournalValue(raw)); }
  }
  return { indexes, values };
}

// A page often repeats the same long field before and after successive edits.
// Keep a bounded page-local cache; return independent objects to in-process clients.
function pageValueFormatter() {
  let previews: Map<string, unknown> | undefined;
  return (value: unknown) => {
    if (typeof value !== 'string' || value.length <= 500) return formatJournalValue(value);
    previews ??= new Map();
    const previous = previews.get(value);
    if (previous !== undefined) return isObject(previous) ? { ...previous } : previous;
    const formatted = formatJournalValue(value);
    if (previews.size < 64) previews.set(value, formatted);
    return formatted;
  };
}

type JournalColumns = { user: boolean; created_on: boolean; notes: boolean; details: boolean };
const allJournalColumns: JournalColumns = { user: true, created_on: true, notes: true, details: true };

function formatJournal(raw: JsonObject, summary: boolean, columns: JournalColumns,
  formatValue: (value: unknown) => unknown, indexes?: Map<string, number>): JsonObject {
  const journal: JsonObject = { id: raw.id ?? null };
  if (columns.user) journal.user = flattenRef(raw.user);
  if (columns.created_on) journal.created_on = raw.created_on ?? null;
  if (columns.notes && raw.notes) journal.notes = summary ? summaryText(raw.notes) : wrapUntrusted(raw.notes);
  if (!columns.details || !Array.isArray(raw.details) || !raw.details.length) return journal;
  const details: JsonObject[] = [];
  for (const item of raw.details) {
    if (!isObject(item)) continue;
    if (!indexes) {
      details.push({ 欄位: item.name ?? null, 原值: formatValue(item.old_value), 新值: formatValue(item.new_value) });
      continue;
    }
    const detail: JsonObject = { 欄位: item.name ?? null };
    const oldIndex = typeof item.old_value === 'string' ? indexes.get(item.old_value) : undefined;
    const newIndex = typeof item.new_value === 'string' ? indexes.get(item.new_value) : undefined;
    if (oldIndex === undefined) detail.原值 = formatValue(item.old_value);
    else detail.原值_ref = oldIndex;
    if (newIndex === undefined) detail.新值 = formatValue(item.new_value);
    else detail.新值_ref = newIndex;
    details.push(detail);
  }
  if (details.length) journal.details = details;
  return journal;
}

const relationKeys = ['id', 'issue_id', 'issue_to_id', 'relation_type', 'delay'];

function journalPage(journals: JsonObject[], summary: boolean, limit: number, offset: number, compact: boolean, fields?: readonly string[] | null): JsonObject {
  if (!journals.length) return {};
  const end = Math.max(0, journals.length - offset);
  const start = Math.max(0, end - limit);
  if (end === 0 && start === 0) return { journals: [], journals_total: journals.length, journals_truncated: true };
  const columns = fields == null ? allJournalColumns : {
    user: fields.includes('user'), created_on: fields.includes('created_on'),
    notes: fields.includes('notes'), details: fields.includes('details'),
  };
  const table = compact && columns.details ? journalValueTable(journals, start, end) : undefined;
  const page: JsonObject[] = [];
  const formatValue = columns.details ? pageValueFormatter() : formatJournalValue;
  for (let i = start; i < end; i++) page.push(formatJournal(journals[i], summary, columns, formatValue, table?.indexes));
  return {
    journals: page,
    ...(table && { journal_detail_values: table.values }),
    ...(start > 0 && { journals_next_offset: offset + page.length }),
    ...(page.length < journals.length && { journals_total: journals.length, journals_truncated: true }),
  };
}

export function formatIssueDetail(
  raw: JsonObject,
  { summary, journals_limit: limit, journals_offset: offset, journals_only, journal_fields, compact_journal_values = false }: {
    summary: boolean; journals_limit: number; journals_offset: number; journals_only?: boolean; journal_fields?: readonly string[] | null; compact_journal_values?: boolean;
  },
  journals = records(raw.journals),
): JsonObject {
  const page = journalPage(journals, summary, limit, offset, compact_journal_values, journal_fields);
  if (journals_only) {
    return {
      id: raw.id ?? null, updated_on: raw.updated_on ?? null, journals_only: true,
      ...(summary && { summary: true }), journals: [], ...page,
    };
  }
  const detail: JsonObject = {
    id: raw.id ?? null,
    subject: wrapUntrusted(raw.subject),
    project: flattenRef(raw.project),
    status: flattenRef(raw.status),
    tracker: flattenRef(raw.tracker),
    updated_on: raw.updated_on ?? null,
    description: summary ? summaryText(raw.description) : wrapUntrusted(raw.description),
  };
  if (summary) {
    detail.summary = true;
  } else {
    Object.assign(detail, {
      priority: flattenRef(raw.priority),
      author: flattenRef(raw.author),
      assigned_to: flattenRef(raw.assigned_to),
      parent_id: object(raw.parent).id ?? null,
      done_ratio: raw.done_ratio ?? null,
      start_date: raw.start_date ?? null,
      due_date: raw.due_date ?? null,
      created_on: raw.created_on ?? null,
      custom_fields: formatCustomFields(raw.custom_fields),
    });
  }
  Object.assign(detail, page);
  const attachments = mapRecords(raw.attachments, formatAttachment);
  if (attachments.length) detail.attachments = attachments;
  const relations = mapRecords(raw.relations, item => {
    const relation: JsonObject = {};
    for (const key of relationKeys) if (Object.hasOwn(item, key)) relation[key] = item[key];
    return relation;
  });
  if (relations.length) detail.relations = relations;
  const children = mapRecords(raw.children, ({ id, subject }) => ({ id: id ?? null, subject: wrapUntrusted(subject) }));
  if (children.length) detail.children = children;
  const watchers = array(raw.watchers);
  if (watchers.length) detail.watchers = watchers.map(flattenRef);
  return detail;
}
