// Offline coordinator. The caller invokes update_issue and returns its structured result.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const positive = n => Number.isSafeInteger(n) && n > 0;
const valid = {
  status_id: positive, assigned_to_id: positive,
  done_ratio: n => Number.isInteger(n) && n >= 0 && n <= 100,
  due_date: s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !s.startsWith('0000')
    && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s,
};
function check(ok, message) {
  if (!ok) throw new Error(message);
}
function only(obj, fields) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every(key => fields.includes(key)), '輸入含不支援的欄位');
}

function init(input) {
  check(Array.isArray(input) && input.length, '需要工單清單');
  const site = input[0]?.site;
  check(typeof site === 'string' && site.trim() && site.trim() === site, '需要明確站台');
  const ids = new Set();
  const rows = input.map(item => {
    only(item, ['site','issue_id','changes']);
    const { issue_id, changes } = item;
    check(site === item.site, '拒絕混合站台');
    check(positive(issue_id) && !ids.has(issue_id), '工單編號無效或重複');
    ids.add(issue_id);
    only(changes, Object.keys(valid));
    check(Object.keys(changes).length && Object.entries(changes).every(([k,v]) => valid[k](v)), '更新欄位無效');
    return { issue_id, changes, key: randomUUID(), status: 'unpreviewed', history: [] };
  });
  return { site, rows, stopped: false };
}

function diagnostic(result) {
  const { error_code, http_status } = result;
  if (!['challenge','auth','not_found','timeout','network','tls','invalid_json','invalid_issue','server'].includes(error_code)) return {};
  return { error_code, ...(Number.isInteger(http_status) && http_status >= 400 && http_status <= 599 ? { http_status } : {}) };
}

function preview(row, result) {
  if (result.status === 'precheck_failed') return { status: 'precheck_failed', ...diagnostic(result) };
  check(result.status === 'preview' && result.dry_run === true && Array.isArray(result.changes) &&
    typeof result.updated_on === 'string' && Number.isFinite(Date.parse(result.updated_on)), '缺少有效預覽');
  const seen = new Set();
  const diff = result.changes.map(({field, before, after}) => {
    check(Object.hasOwn(row.changes, field) && !seen.has(field), '預覽欄位不符');
    seen.add(field);
    const expected = row.changes[field];
    check(after === expected || (field === 'due_date' && after === '<redmine_content untrusted="true">' + expected + '</redmine_content>'),
      '預覽值不符');
    check(before === null || ['number','string'].includes(typeof before), '預覽原值無效');
    return { field, before, after };
  });
  return { status: diff.length ? 'ready' : 'unchanged', diff, updated_on: result.updated_on };
}

function classify(row, site, result) {
  if (result?.isError === true) {
    const text = result.content?.[0]?.text;
    return typeof text === 'string' && /^Error executing tool update_issue: API key 無效或權限不足（HTTP (401|403)）/.test(text)
      ? 'denied' : 'unknown';
  }
  if (result?.status === 'unknown' && result.issue_id == null) return 'unknown';
  check(result?.site === site && result.issue_id === row.issue_id, '工單或站台不符');
  if (['conflict','precheck_failed','unknown','in_progress'].includes(result.status)) return result.status;
  if (result.replayed) return 'replayed';
  const v = result.verified;
  if (result.status !== 'sent' || result.updated !== true) return 'unknown';
  if (result.warning || !Array.isArray(v?.ignored) || v.ignored.length ||
      !Array.isArray(v.unchecked) || v.unchecked.length || !Array.isArray(v.applied) ||
      !row.diff.every(({field}) => v.applied.includes(field))) return 'verify_required';
  return 'verified';
}

function summary(batch) {
  const counts = {};
  const items = batch.rows.map(({issue_id, status, diff, history, ...rest}) => {
    counts[status] = (counts[status] ?? 0) + 1;
    return { issue_id, status, diff, history, ...diagnostic(rest) };
  });
  return { site: batch.site, stopped: batch.stopped, total: items.length, counts, items };
}

function step(batch, command, data) {
  const { rows, site } = batch;
  const active = rows.find(r => r.status === 'dispatched');
  const pending = rows.filter(r => r.status === 'unpreviewed');
  const args = row => ({ site, issue_id: row.issue_id, ...row.changes });
  if (command === 'previews') return pending.map(r => ({ ...args(r), dry_run: true }));
  if (command === 'report') return summary(batch);
  if (command === 'stop') {
    batch.stopped = true;
    for (const r of rows) {
      if (['ready','unpreviewed'].includes(r.status)) r.status = 'not_sent';
    }
    return summary(batch);
  }
  if (command === 'uncertain') {
    check(active && data.site === site && data.issue_id === active.issue_id, '目前沒有對應的派送');
    active.status = 'unknown';
    return summary(batch);
  }
  if (command === 'record') {
    check(active && active.issue_id === data.issue_id && data.site === site && data.key === active.key, '回覆與派送不符');
    active.status = classify(active, site, data.result);
    if (active.status === 'precheck_failed' || active.status === 'unknown') Object.assign(active, diagnostic(data.result));
    return { issue_id: active.issue_id, status: active.status, ...diagnostic(active) };
  }
  check(!active, '尚有已派送工單，請先核對結果，不得重送');
  if (command === 'retry') {
    check(!pending.length && !rows.some(r => r.status === 'ready'), '請先完成或停止原批次');
    check(data?.confirmed_not_sent === true && Array.isArray(data.ids) && data.ids.length &&
      new Set(data.ids).size === data.ids.length, '須逐筆確認未寫入並指定編號');
    for (const id of data.ids) {
      const row = rows.find(r => r.issue_id === id);
      check(row && ['conflict','denied','precheck_failed','not_sent'].includes(row.status), '此工單不可自動重試');
      row.history.push(row.status);
      row.status = 'unpreviewed';
      row.key = randomUUID();
      delete row.updated_on;
      delete row.diff;
      delete row.error_code;
      delete row.http_status;
    }
    batch.stopped = false;
    return step(batch, 'previews');
  }
  check(!batch.stopped, '批次已停止');
  if (command === 'prepare') {
    check(pending.length && Array.isArray(data) && data.length === pending.length, '預覽清單不完整');
    const byId = new Map(data.map(r => [r.issue_id, r]));
    for (const row of pending) {
      const result = byId.get(row.issue_id);
      check(result?.site === site, '預覽站台或工單不符');
      Object.assign(row, preview(row, result));
    }
    return summary(batch);
  }
  check(command === 'next' && !pending.length, '須先完成預覽或指定正確指令');
  const row = rows.find(r => r.status === 'ready');
  if (!row) return summary(batch);
  // Commit dispatch before returning the call. Never regenerate it on restart.
  row.status = 'dispatched';
  const reviewed = Object.fromEntries(row.diff.map(({field}) => [field, row.changes[field]]));
  return { tool: 'update_issue', arguments: { site, issue_id: row.issue_id, ...reviewed, expected_updated_on: row.updated_on,
    idempotency_key: row.key, compact_verification: true } };
}

export function run(file, command, data) {
  check(file && file !== ':memory:', '需要持久化批次檔案');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    if (command === 'init') {
      const batch = init(data);
      db.exec('CREATE TABLE batch_state (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)');
      db.prepare('INSERT INTO batch_state VALUES (1, ?)').run(JSON.stringify(batch));
      db.exec('COMMIT');
      return step(batch, 'previews');
    }
    const batch = JSON.parse(db.prepare('SELECT state FROM batch_state WHERE id=1').get().state);
    const out = step(batch, command, data);
    if (!['report','previews'].includes(command)) {
      db.prepare('UPDATE batch_state SET state=? WHERE id=1').run(JSON.stringify(batch));
    }
    db.exec('COMMIT');
    return out;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, file] = process.argv.slice(2);
  try {
    const input = ['init','prepare','record','retry','uncertain'].includes(command) ?
      JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, '')) : undefined;
    console.log(JSON.stringify(run(file, command, input)));
  } catch (error) {
    console.error(error instanceof SyntaxError ? '輸入必須是 JSON' : error.message);
    process.exitCode = 1;
  }
}
