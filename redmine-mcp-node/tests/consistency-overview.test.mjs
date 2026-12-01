import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../../skills/issue-code-consistency-check/scripts/collect_issue_changes.mjs', import.meta.url));

test('overview preserves range, history and explicit-ref scope with compact totals and traceable commits', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-overview-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const trace = join(repo, '.git', 'overview.jsonl');
  const collect = (...args) => JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  }));
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'entry.txt'), 'first\n');
  git('add', '.'); git('commit', '-qm', 'baseline'); git('tag', 'base');
  git('switch', '-qc', 'topic');
  writeFileSync(join(repo, 'entry.txt'), 'first\nsecond\n');
  writeFileSync(join(repo, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  git('add', '.'); git('commit', '-qm', '#1001 initial', '-m', 'also #1002');
  const initial = git('rev-parse', '--short', 'HEAD');
  writeFileSync(join(repo, 'entry.txt'), 'first\nrevised\n');
  git('commit', '-qam', '#1001 revision');
  const revision = git('rev-parse', '--short', 'HEAD');
  writeFileSync(join(repo, 'manual.txt'), 'unlabeled\n');
  git('add', '.'); git('commit', '-qm', '#0000 manual');
  const manual = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main'); git('merge', '--no-ff', '-qm', '#9999 merge', 'topic');

  const scope = ['--range', 'base..HEAD', '--issues', '1001,8888'];
  const compact = collect(...scope, '--overview');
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
