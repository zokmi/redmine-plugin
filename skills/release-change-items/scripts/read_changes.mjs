#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const fileFields = ['sql', 'config', 'code', 'doc', 'build'];
const allFields = ['commits', ...fileFields];
const help = '用法：node read_changes.mjs <完整 changes.json> [--issues 4590,未標號] [--fields commits,sql,config,code,doc,build] [--summary] [--offset N] [--limit N]';

function integer(text, minimum) {
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < minimum) throw new Error(help);
  return n;
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    summary:{type:'boolean'}, issues:{type:'string'}, fields:{type:'string'},
    offset:{type:'string'}, limit:{type:'string'}, help:{type:'boolean', short:'h'},
  }});
  if (values.help) { console.log(help); return; }
  if (positionals.length !== 1) throw new Error(help);
  const offset = integer(values.offset ?? '0', 0);
  const limit = values.limit === undefined ? Infinity : integer(values.limit, 1);
  const selected = values.fields?.split(',').map(name => name.trim()) ?? allFields;
  if (!selected.every(name => allFields.includes(name))) throw new Error(help);
  const wanted = values.issues === undefined ? null : new Set(values.issues.split(',').map(id => id.trim().replace(/^#/, '')));
  if (wanted?.has('')) throw new Error(help);

  const report = JSON.parse(await readFile(positionals[0], 'utf8'));
  if (report?.selected_issues !== undefined) {
    throw new Error('輸入是已篩選單號的檢視，請使用原始完整 collect_changes.mjs JSON');
  }
  if (report?.next_offset != null || report?.offset > 0 ||
      (Array.isArray(report?.issues) && report.issues.length < report.issue_count)) {
    throw new Error('輸入是部分分頁，請使用原始完整 collect_changes.mjs JSON');
  }
  if (!report || !Array.isArray(report.issues) || report.issues.length !== report.issue_count ||
      report.summary || report.selected_fields || report.limit_per_field !== undefined) {
    throw new Error('請使用未採樣、未選欄的完整 collect_changes.mjs JSON');
  }
  const matches = wanted ? report.issues.filter(row => wanted.has(row.issue)) : report.issues;
  const issues = matches.slice(offset, offset + limit).map(row => {
    if (typeof row.issue !== 'string' || !allFields.every(key => Array.isArray(row[key]))) {
      throw new Error('版更證據列缺少單號或完整欄位');
    }
    if (!values.summary && !values.fields) return row;
    const result = {issue:row.issue};
    for (const key of selected) {
      if (!values.summary) result[key] = row[key];
      else if (key === 'commits') result.commit_count = row.commits.length;
      else (result.file_counts ??= {})[key] = row[key].length;
    }
    return result;
  });
  const output = {repo:report.repo, range:report.range, issue_count:matches.length, issues};
  if (wanted) {
    output.selected_issues = [...wanted];
    output.source_issue_count = report.issue_count;
  }
  if (offset > 0) output.offset = offset;
  if (values.fields) output.selected_fields = [...new Set(selected)];
  if (values.summary) output.summary = true;
  if (offset + issues.length < matches.length) output.next_offset = offset + issues.length;
  console.log(JSON.stringify(output));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
