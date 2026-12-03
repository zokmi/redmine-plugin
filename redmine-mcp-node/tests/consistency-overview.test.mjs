import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { importFixtureHistory } from '../test-support/git-fixture-history.mjs';

const tool = fileURLToPath(new URL('../../skills/issue-code-consistency-check/scripts/collect_issue_changes.mjs', import.meta.url));

test('overview preserves range, history and explicit-ref scope with compact totals and traceable commits', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-overview-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const trace = join(repo, '.git', 'overview.jsonl');
  const invoke = (args, env) => JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, ...args], {
    encoding: 'utf8', env,
  }));
  const collect = (...args) => invoke(args, process.env);
  git('init', '-qb', 'main');
  const binary = ['binary.bin', '\0\x01\x02\x03'];
  const revised = ['entry.txt', 'first\nrevised\n'];
  const manualFile = ['manual.txt', 'unlabeled\n'];
  const stream = [];
  function commit(mark, branch, message, parents, files) {
    stream.push('commit refs/heads/' + branch, 'mark :' + mark,
      'committer Test <fixture@example.invalid> ' + (1600000000 + mark) + ' +0000',
      'data ' + Buffer.byteLength(message), message, ...parents);
    for (const [path, contents] of files) stream.push('M 100644 inline ' + path, 'data ' + Buffer.byteLength(contents), contents);
    stream.push('');
  }
  commit(1, 'main', 'baseline', [], [['entry.txt', 'first\n']]);
  stream.push('reset refs/tags/base', 'from :1', '');
  commit(2, 'topic', '#1001 initial\n\nalso #1002', ['from :1'], [['entry.txt', 'first\nsecond\n'], binary]);
  commit(3, 'topic', '#1001 revision', ['from :2'], [revised]);
  commit(4, 'topic', '#0000 manual', ['from :3'], [manualFile]);
  commit(5, 'main', '#9999 merge', ['from :1', 'merge :4'], [revised, binary, manualFile]);
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: [...stream, 'done', ''].join('\n') });
  const [manual, revision, initial] = git('log', '-3', '--format=%H %h', 'topic').split('\n')
    .map((line, index) => line.split(' ')[index === 0 ? 0 : 1]);

  const scope = ['--range', 'base..HEAD', '--issues', '1001,8888'];
  const compact = invoke([...scope, '--overview'], { ...process.env, GIT_TRACE2_EVENT: trace });
  assert.deepEqual(compact, {
    repo, mode: 'range+issues', spec: 'base..HEAD 限定單號 1001,8888', merge_commits: 1, overview: true,
    issues: {
      1001: { commit_count: 2, file_count: 2, added: 2, deleted: 1, first_commit: { hash: revision, subject: '#1001 revision' } },
      8888: { commit_count: 0, file_count: 0, added: 0, deleted: 0, first_commit: null },
    },
    unlabeled: [{ full_hash: manual, subject: '#0000 manual', file_count: 1 }],
    out_of_scope_issues: { 1002: [initial] }, summary: { issue_count: 2, commit_count: 3, unlabeled_count: 1 },
  });
  const events = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!events.some(event => event.event === 'cmd_name' && event.name === 'show'), 'overview must not fetch patches');
  assert.deepEqual(collect(...scope, '--pretty', '--overview'), compact);
  const detail = collect(...scope);
  assert.ok(!('overview' in detail));
  assert.deepEqual(detail.summary, compact.summary);
  assert.equal(detail.issues['1001'].files.length, compact.issues['1001'].file_count);
  assert.deepEqual(detail.issues['1001'].commits.map(c => c.hash), [revision, initial]);

  const byIssue = collect('--issues', '1001,1002', '--overview');
  assert.equal(byIssue.mode, 'issues');
  assert.deepEqual(byIssue.issues['1001'], compact.issues['1001']);
  assert.deepEqual(byIssue.issues['1002'], { commit_count: 1, file_count: 2, added: 1, deleted: 0,
    first_commit: { hash: initial, subject: '#1001 initial' } });
  const refs = [initial, revision, initial, manual].join(',');
  const explicit = collect('--commits', refs, '--issues', '1001,8888', '--overview');
  assert.equal(explicit.spec, refs);
  assert.equal(explicit.issues['1001'].commit_count, 3);
  assert.equal(explicit.issues['1001'].added, 3);
  assert.equal(explicit.issues['1001'].first_commit.hash, initial);
  assert.deepEqual(explicit.issues['8888'], compact.issues['8888']);
  assert.deepEqual(explicit.unlabeled, compact.unlabeled);
  assert.deepEqual(explicit.out_of_scope_issues, { 1002: [initial, initial] });
  const empty = collect('--range', 'HEAD..HEAD', '--overview');
  assert.deepEqual(empty.issues, {});
  assert.deepEqual(empty.unlabeled, []);
  assert.equal(empty.summary.commit_count, 0);
});

test('overview and patch output are mutually exclusive before Git is invoked', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'redmine-overview-flags-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trace = join(dir, 'git.jsonl');
  const result = spawnSync(process.execPath, [tool, '--repo', dir, '--range', 'HEAD', '--overview', '--with-diff'], {
    encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--overview.*--with-diff/);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(trace), false);
});

test('range overviews read numstat alone and can bound neighboring evidence without losing totals', t => {
  const repo = mkdtempSync(join(tmpdir(), 'overview-context-'));
  t.after(() => rmSync(repo, {recursive:true,force:true}));
  importFixtureHistory(repo, [
    {message:'#123 #456 original',files:{'before.sql':'x\n','image.bin':'\0abc'}},
    {message:'manual one',files:{'manual.txt':'1'}},
    {message:'#456 standalone',files:{'extra.ts':'2'}},
    {message:'#123 #456 rename',files:{'before.sql':null,'after.sql':'x\n'}},
    {message:'manual two',files:{'next.txt':'2'}},
  ]);
  const trace = join(repo,'.git','overview-trace.jsonl');
  const args = [tool,'--repo',repo,'--range','main','--issues','123'];
  const run = (extra,env=process.env) => JSON.parse(execFileSync(process.execPath,[...args,...extra],{env,encoding:'utf8'}));
  const full = run(['--overview'],{...process.env,GIT_TRACE2_EVENT:trace});
  const logs = readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.event==='start'&&e.argv.includes('log'));
  assert.equal(logs.length,1);
  assert.ok(logs[0].argv.includes('--numstat') && !logs[0].argv.includes('--raw'));
  const detail = run([]);
  assert.equal(full.issues['123'].file_count, detail.issues['123'].files.length);
  for (const field of ['added','deleted']) assert.equal(full.issues['123'][field],detail.issues['123'].files.reduce((n,f)=>n+f[field],0));
  for (const limit of [0,1,20]) {
    const sample = run(['--overview','--context-limit',String(limit)]);
    assert.deepEqual(sample,{...full,context_limit:limit,out_of_scope_counts:{456:3},
      unlabeled:full.unlabeled.slice(0,limit),out_of_scope_issues:{456:full.out_of_scope_issues['456'].slice(0,limit)}});
  }
  for (const extra of [['--context-limit','1'],['--overview','--context-limit','-1']]) {
    assert.equal(spawnSync(process.execPath,[...args,...extra]).status,1);
  }
});


test('co-labeled histories share totals only when every ordered commit matches', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-overview-shared-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-qb', 'main', repo]);
  const stream = [];
  const both = '#101 #102 #103';
  for (const [i, subject] of [both, '#101 #102', '#103', both].entries()) {
    stream.push('commit refs/heads/main', 'committer Test <fixture@example.invalid> ' + (1600000000 + i) + ' +0000',
      'data ' + subject.length, subject, 'M 100644 inline nested/area/file-' + i, 'data 1', 'x', '');
  }
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: [...stream, 'done', ''].join('\n') });
  const report = (...args) => JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--range', 'HEAD', ...args],
    { encoding: 'utf8' })).issues;
  const detail = report();
  assert.deepEqual(detail['101'], detail['102']);
  assert.deepEqual(detail['101'].files.map(file => file.path), [0, 1, 3].map(i => 'nested/area/file-' + i));
  assert.deepEqual(detail['103'].files.map(file => file.path), [0, 2, 3].map(i => 'nested/area/file-' + i));
  const overview = report('--overview');
  assert.deepEqual(overview['101'], overview['102']);
  const diffs = report('--with-diff');
  assert.ok(diffs['101'].commits.every(commit => typeof commit.files[0].diff.patch === 'string'));
  assert.ok(diffs['102'].commits.every(commit => commit.files[0].diff.omitted === 'duplicate'));
});
