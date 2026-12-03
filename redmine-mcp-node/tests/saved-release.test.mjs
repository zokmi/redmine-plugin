import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const base = new URL('../../skills/release-change-items/', import.meta.url);
const script = fileURLToPath(new URL('scripts/read_changes.mjs', base));

test('saved release evidence can be read by page, issue and field without a Git checkout', t => {
  const temp = mkdtempSync(join(tmpdir(), 'saved-release-'));
  t.after(() => rmSync(temp, {recursive:true, force:true}));
  const path = join(temp, 'evidence.json');
  const issues = ['417', '419', '未標號'].map(issue => ({
    issue, commits:['c1', 'c2'], sql:['A one.sql'], config:[], code:['M app.js'], doc:[], build:[],
  }));
  const report = {repo:'unavailable', range:'a..b', issue_count:issues.length, issues};
  const save = value => writeFileSync(path, JSON.stringify(value));
  const read = (...flags) => spawnSync(process.execPath, [script, path, ...flags], {encoding:'utf8', cwd:temp});
  function json(...flags) {
    const result = read(...flags);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  save(report);
  const overview = json('--summary', '--limit','1');
  assert.equal(overview.issue_count, 3);
  assert.equal(overview.next_offset, 1);
  assert.deepEqual(overview.issues, [{issue:'417', commit_count:2, file_counts:{sql:1,config:0,code:1,doc:0,build:0}}]);
  assert.deepEqual(json('--issues', '#419,未標號', '--fields','sql,code').issues,
    issues.slice(1).map(({issue,sql,code}) => ({issue,sql,code})));
  const lastPage = json('--offset','1','--limit','2');
  assert.deepEqual(lastPage.issues, issues.slice(1));
  assert.equal(lastPage.offset, 1);
  assert.equal(lastPage.next_offset, undefined);
  const subset = json('--issues', '#419,419,未標號,1000');
  assert.deepEqual(subset.selected_issues, ['419','未標號','1000']);
  assert.equal(subset.source_issue_count, 3);
  assert.equal(subset.issue_count, 2);
  assert.equal(subset.range, report.range);
  assert.deepEqual(json('--issues', '1000').issues, []);
  assert.deepEqual(json().issues, issues);
  for (const flags of [['--offset','-1'], ['--limit','0'], ['--fields','typo']]) assert.notEqual(read(...flags).status, 0);
  for (const [view, expected] of [[subset, /已篩選單號/], [overview, /部分分頁/], [lastPage, /部分分頁/]]) {
    save(view);
    const result = read();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
  for (const partial of [{summary:true}, {selected_fields:['sql']}, {limit_per_field:2}]) {
    save({...report, ...partial});
    assert.notEqual(read('--summary').status, 0);
  }
  save({...report, issues:[{issue:'417'}], issue_count:1});
  assert.notEqual(read('--summary').status, 0);
});

test('both capture examples keep full evidence on disk and show a bounded first page', () => {
  for (const file of ['SKILL.md', 'references/powershell-capture.md']) {
    const guide = readFileSync(new URL(file, base), 'utf8');
    assert.match(guide, /read_changes\.mjs[^\n]+--summary --limit /);
    assert.doesNotMatch(guide, /cat "\$changes"|ReadAllText\(\$changes\)/);
  }
});
