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

function formatCustomFields(value: unknown): JsonObject {
  const fields: JsonObject = {};
  for (const row of array(value)) {
    if (!isObject(row)) continue;
    const name = neutralizeUntrustedMarkers(String(row.name || `#${row.id ?? 'None'}`));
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

const journalValueFields = [['old_value', '原值'], ['new_value', '新值']] as const;

function journalValueTable(journals: JsonObject[]) {
  // Only original strings carry the text wrapper. Keep native JSON values
  // inline, and compare whole strings before generating potentially equal previews.
  const counts = new Map<string, number>();
  for (const journal of journals) {
    for (const detail of records(journal.details)) {
      for (const [field] of journalValueFields) {
        const raw = detail[field];
        if (typeof raw === 'string') counts.set(raw, (counts.get(raw) ?? 0) + 1);
      }
    }
  }

  const indexes = new Map<string, number>();
  const values: unknown[] = [];
  // Charge the table key, brackets and separators. Each reference adds "_ref"
  // to the field name and substitutes its zero-based index for the inline value.
  let savings = -Buffer.byteLength(',"journal_detail_values":[]') + 1;
  for (const [raw, count] of counts) {
    if (count < 2) continue;
    const formatted = formatJournalValue(raw);
    const bytes = Buffer.byteLength(JSON.stringify(formatted));
    const saved = count * (bytes - '_ref'.length - String(values.length).length) - bytes - 1;
    if (saved <= 0) continue;
    savings += saved;
    indexes.set(raw, values.length);
    values.push(formatted);
  }
  return savings > 0 ? { indexes, values } : undefined;
}

function formatJournal(raw: JsonObject, summary: boolean, indexes?: Map<string, number>): JsonObject {
  const details: JsonObject[] = [];
  for (const item of array(raw.details)) {
    if (!isObject(item)) continue;
    if (!indexes) {
      details.push({ 欄位: item.name ?? null, 原值: formatJournalValue(item.old_value), 新值: formatJournalValue(item.new_value) });
      continue;
    }
    const detail: JsonObject = { 欄位: item.name ?? null };
    for (const [field, label] of journalValueFields) {
      const value = item[field];
      const index = typeof value === 'string' ? indexes.get(value) : undefined;
      if (index === undefined) detail[label] = formatJournalValue(value);
      else detail[label + '_ref'] = index;
    }
    details.push(detail);
  }
  return {
    id: raw.id ?? null, user: flattenRef(raw.user), created_on: raw.created_on ?? null,
    ...(raw.notes ? { notes: summary ? summaryText(raw.notes) : wrapUntrusted(raw.notes) } : {}),
    ...(details.length ? { details } : {}),
  };
}

const relationKeys = ['id', 'issue_id', 'issue_to_id', 'relation_type', 'delay'];

function journalPage(journals: JsonObject[], summary: boolean, limit: number, offset: number, compact: boolean): JsonObject {
  if (!journals.length) return {};
  const end = Math.max(0, journals.length - offset);
  const start = Math.max(0, end - limit);
  const kept = journals.slice(start, end);
  const table = compact ? journalValueTable(kept) : undefined;
  return {
    journals: kept.map((journal) => formatJournal(journal, summary, table?.indexes)),
    ...(table && { journal_detail_values: table.values }),
    ...(start > 0 && { journals_next_offset: offset + kept.length }),
    ...(kept.length < journals.length && { journals_total: journals.length, journals_truncated: true }),
  };
}

export function formatIssueDetail(
  raw: JsonObject,
  { summary, journals_limit: limit, journals_offset: offset, journals_only, compact_journal_values = false }: {
    summary: boolean; journals_limit: number; journals_offset: number; journals_only?: boolean; compact_journal_values?: boolean;
  },
  journals = records(raw.journals),
): JsonObject {
  const page = journalPage(journals, summary, limit, offset, compact_journal_values);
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
