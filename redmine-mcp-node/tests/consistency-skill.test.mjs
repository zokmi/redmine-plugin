import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { importFixtureHistory } from '../test-support/git-fixture-history.mjs';
import { configureFixtureIdentity } from '../test-support/git-fixture-identity.mjs';
import { select_skill, can_update_redmine } from '../../skills/issue-code-consistency-check/scripts/consistency_gate.mjs';

const tool = fileURLToPath(new URL('../../skills/issue-code-consistency-check/scripts/collect_issue_changes.mjs', import.meta.url));

test('consistency collector resolves branches, issues and explicit commits, with per-group patches', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-collector-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  function git(...args) {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  }
  function collect(...args) {
    return JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, ...args], { encoding: 'utf8' }));
  }
  importFixtureHistory(repo, [
    {message: 'baseline'},
    {message: '#9000 shared\n\n涉及 #3010', files: {'entry.txt': '資料🙂\n'}},
    {message: '#0000 unrelated', files: {'entry.txt': 'updated\n'}},
  ]);
  const [base, id] = git('rev-parse', 'HEAD~2', 'HEAD~1').split(/\r?\n/);

  const data = collect('--range', base + '..HEAD', '--with-diff', '--pretty');
  assert.deepEqual(data.summary, { issue_count: 2, commit_count: 2, unlabeled_count: 1 });
  const shared = data.issues['9000'].commits[0];
  assert.equal(shared.full_hash, id);
  assert.equal(shared.body, '涉及 #3010');
  assert.deepEqual(shared.issues, ['9000', '3010']);
  assert.match(shared.files[0].diff.patch, /\+資料🙂/);
  assert.equal(data.issues['3010'].commits[0].files[0].diff.omitted, 'duplicate');
  assert.deepEqual(data.issues['3010'].files, [{ path: 'entry.txt', status: 'A', added: 1, deleted: 0, commits: [shared.hash] }]);
  const partial = collect('--range', base + '..HEAD', '--issues', '3010,7777', '--with-diff', '--max-total-diff-chars', '6');
  assert.equal(partial.issues['3010'].commits[0].files[0].diff.patch, 'diff -');
  assert.deepEqual(partial.issues['7777'], { commits: [], files: [] });
  assert.deepEqual(partial.out_of_scope_issues['9000'], [shared.hash]);
  assert.equal(partial.unlabeled[0].files[0].diff.omitted, 'total_budget');
  assert.equal(collect('--issues', '3010,9000').summary.commit_count, 1);
  assert.equal(collect('--commits', id).issues['9000'].commits[0].full_hash, id);
});

test('consistency selection and evidence gates retain their documented decisions', () => {
  const candidates = [{ name: 'issue-code-consistency-check' }, { name: 'generic-consistency', description: 'issue code' }];
  assert.deepEqual(select_skill({ availableSkills: candidates }), { status: 'UNAVAILABLE', skill: null });
  assert.deepEqual(select_skill({ needsCodeConsistency: true, issueSystem: 'Redmine', availableSkills: candidates }),
    { status: 'SELECTED', skill: 'issue-code-consistency-check' });
  const evidence = { consistency: 'PASS', screenshots: { allMasked: true, attachmentsVerified: true } };
  assert.equal(can_update_redmine(evidence), false);
  evidence.draftReview = 'PASS';
  assert.equal(can_update_redmine(evidence), false);
  const review_key = 'a'.repeat(64), requestDigest = 'b'.repeat(64);
  evidence.draftReview = { status:'PASS', phase:'send', kind:'final', closeable:true, review_key, requestDigest };
  evidence.readback = { status:'PASS', journal_id:1, review_key, request_sha256:requestDigest };
  assert.equal(can_update_redmine(evidence), false);
  evidence.bdd = { passed:2, failed:0, blocked:0, notRun:0 };
  assert.equal(can_update_redmine({...evidence, draftReview:{...evidence.draftReview,phase:'upload'}}), false);
  assert.equal(can_update_redmine({...evidence, readback:{...evidence.readback,review_key:'c'.repeat(64)}}), false);
  assert.equal(can_update_redmine(evidence), true);
  for (const key of ['failed', 'blocked', 'notRun']) {
    assert.equal(can_update_redmine({ ...evidence, bdd: { ...evidence.bdd, [key]: 1 } }), false);
  }
  assert.equal(can_update_redmine({ ...evidence, screenshots: {} }), false);
  assert.equal(can_update_redmine({ ...evidence, consistency: 'UNVERIFIED' }), false);
});

test('batched patches match Git with a single path, preserve per-file encodings and reuse duplicate commits', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-diff-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true });
  git('init', '-q');
  configureFixtureIdentity(repo);
  appendFileSync(join(repo, '.git', 'config'), '\n[core]\n\tautocrlf = false\n\tquotepath = false\n');
  for (const name of ['before.txt', 'removed.txt', 'pivot']) writeFileSync(join(repo, name), name + '\n');
  git('add', '.'); git('commit', '-qm', 'baseline');
  git('mv', 'before.txt', 'moved.txt');
  git('rm', '-q', 'pivot', 'removed.txt');
  mkdirSync(join(repo, 'pivot'));
  writeFileSync(join(repo, 'pivot', 'child'), 'new child\n');
  writeFileSync(join(repo, 'big5.txt'), Buffer.from([0xa4, 0xa4, 10]));
  writeFileSync(join(repo, 'utf8.txt'), '各檔獨立解碼🙂\n');
  writeFileSync(join(repo, '中文.txt'), 'non-ASCII filename\n');
  writeFileSync(join(repo, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(repo, 'with space.txt'), 'another file\n');
  git('add', '.');
  git('update-index', '--add', '--cacheinfo', '160000,' + git('rev-parse', 'HEAD').toString().trim() + ',vendor/submodule');
  git('commit', '-qm', '#1234 #2345 files');
  const trace = join(repo, '.git', 'collector-trace.jsonl');
  const result = JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', 'HEAD,HEAD', '--with-diff'], {
    encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  }));
  const [first, repeated] = result.issues['1234'].commits;
  const expectedPatches = new Map();
  for (const { path, diff } of first.files) {
    const bytes = git('show', '--format=', '-M', 'HEAD', '--', path);
    const encoding = path === 'big5.txt' ? 'big5' : 'utf-8';
    const lines = new TextDecoder(encoding).decode(bytes).trimEnd().split('\n');
    const patch = bytes.length ? lines.join('\n') : '';
    expectedPatches.set(path, patch);
    assert.deepEqual(diff, { patch, truncated: false, total_lines: bytes.length ? lines.length : 0 }, path);
  }
  assert.match(first.files.find(f => f.path === 'big5.txt').diff.patch, /\+中/);
  assert.match(first.files.find(f => f.path === 'utf8.txt').diff.patch, /\+各檔獨立解碼🙂/);
  assert.match(first.files.find(f => f.path === 'binary.bin').diff.patch, /Binary files/);
  assert.match(first.files.find(f => f.path === 'vendor/submodule').diff.patch, /Subproject commit/);
  assert.match(first.files.find(f => f.path === 'pivot').diff.patch, /pivot\/child/);
  for (const commit of [repeated, ...result.issues['2345'].commits]) {
    assert.ok(commit.files.every(f => f.diff.omitted === 'duplicate'));
  }
  const events = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  const shows = events.filter(e => e.event === 'cmd_name' && e.name === 'show');
  assert.ok(shows.length < first.files.length, 'ordinary files should share one git show');

  git('config', 'diff.submodule', 'log');
  const withSubmoduleLog = JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', 'HEAD', '--with-diff'], { encoding: 'utf8' }));
  // Only this gitlink changes representation. Retain every other per-path
  // Git oracle to detect the headerless submodule text leaking into a neighbor.
  const submodule = 'vendor/submodule';
  expectedPatches.set(submodule, git('show', '--format=', '-M', 'HEAD', '--', submodule).toString('utf8').trimEnd());
  const logFiles = withSubmoduleLog.issues['1234'].commits[0].files;
  assert.deepEqual(logFiles.map(file => file.path), [...expectedPatches.keys()]);
  for (const { path, diff } of logFiles) {
    assert.equal(diff.patch, expectedPatches.get(path), path);
  }
  git('config', '--unset', 'diff.submodule');

  git('config', 'diff.noprefix', 'true');
  const configured = JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', 'HEAD', '--with-diff'], { encoding: 'utf8' }));
  assert.equal(configured.issues['1234'].commits[0].files.find(f => f.path === '中文.txt').diff.patch,
    git('show', '--format=', '-M', 'HEAD', '--', '中文.txt').toString('utf8').trimEnd());
  git('config', '--unset', 'diff.noprefix');

  // The combined patch exceeds the speculative batch cap. Exact totals and
  // the budget decision for the following file must survive the fallback.
  writeFileSync(join(repo, 'a-large.txt'), 'x'.repeat(1024 * 1024 + 100) + '\n');
  writeFileSync(join(repo, 'b-later.txt'), 'small file\n');
  git('add', '.'); git('commit', '-qm', '#1234 large patch');
  const limited = JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', 'HEAD',
    '--with-diff', '--max-total-diff-chars', '600'], { encoding: 'utf8' }));
  const [large, later] = limited.issues['1234'].commits[0].files;
  const raw = execFileSync('git', ['-C', repo, 'show', '--format=', '-M', 'HEAD', '--', large.path], { maxBuffer: 2 * 1024 * 1024 });
  const text = raw.toString('utf8').trimEnd();
  assert.deepEqual(large.diff, { patch: text.slice(0, 600), truncated: true, total_lines: text.split('\n').length });
  assert.deepEqual(later.diff, { omitted: 'total_budget', truncated: true });
});

test('a narrow diff budget counts every logical line without splitting the entire large patch', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-preview-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  const content = Buffer.from('🙂\r\na\rb\u0085c\u2028d\u2029e\vf\fg\x1ch\x1di\x1ej\n' + 'bounded-preview-row\n'.repeat(10000));
  const header = 'commit refs/heads/main\ncommitter Example <e@example.invalid> 1600000000 +0000\ndata 5\n#1234\nM 100644 inline rows.txt\ndata ' + content.length + '\n';
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: Buffer.concat([Buffer.from(header), content, Buffer.from('\n\ndone\n')]) });
  const raw = git('show', '--format=', '-M', 'main', '--', 'rows.txt').toString('utf8');
  const lines = raw.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
  if (lines.at(-1) === '') lines.pop();
  const untilEmoji = [...lines.join('\n').split('🙂')[0]].length + 1;
  const hook = `
    const split = String.prototype.split;
    String.prototype.split = function(...args) {
      if (this.length > 65536 && this.includes('bounded-preview-row')) throw new Error('allocated rows for the whole patch');
      return split.apply(this, args);
    };`;
  for (const [lineLimit, charLimit] of [[17, 3000], [3000, untilEmoji]]) {
    const result = JSON.parse(execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
      tool, '--repo', repo, '--commits', 'main', '--with-diff', '--max-diff-lines', String(lineLimit),
      '--max-total-diff-chars', String(charLimit)], { encoding: 'utf8' }));
    const expected = [...lines.slice(0, lineLimit).join('\n')].slice(0, charLimit).join('');
    assert.deepEqual(result.issues['1234'].commits[0].files[0].diff, {
      patch: expected, total_lines: lines.length, truncated: true,
    });
  }
});

test('oversized commits split into bounded batches and stop reading at the global budget', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-large-commit-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true, maxBuffer: 3 * 1024 * 1024 });
  const wide = {}, oversized = {};
  for (let i = 0; i < 50; i++) {
    wide['item-' + i] = 'x'.repeat(34 * 1024) + i + '\n';
    oversized['item-' + i] = (i ? 'small' : 'z'.repeat(2 * 1024 * 1024)) + '\n';
  }
  importFixtureHistory(repo, [
    {message: '#1234 large commit', files: wide},
    {message: '#1234 oversized first file', files: oversized},
  ]);
  function collect(name, ref, ...options) {
    const trace = join(repo, '.git', name + '.jsonl');
    const result = JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', ref, '--with-diff', ...options], {
      encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
    }));
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
    return { files: result.issues['1234'].commits[0].files, shows: events.filter(e => e.event === 'cmd_name' && e.name === 'show').length };
  }
  const all = collect('all', 'HEAD~1', '--max-diff-lines', '3', '--max-total-diff-lines', '150');
  assert.equal(all.shows, 3, 'the 50-file request and two 25-file batches');
  const patches = git('show', '--format=', '-M', 'HEAD~1').toString('utf8').trimEnd().split(/\n(?=diff --git )/);
  assert.equal(patches.length, 50);
  assert.equal(all.files.length, patches.length);
  for (const [i, patch] of patches.entries()) {
    const lines = patch.split('\n');
    assert.deepEqual(all.files[i].diff, { patch: lines.slice(0, 3).join('\n'), truncated: true, total_lines: lines.length });
  }
  const first = collect('first', 'HEAD~1', '--max-total-diff-chars', '180');
  assert.equal(first.shows, 1, 'a tiny character budget reads the first file directly');
  assert.equal(first.files[0].diff.patch.length, 180);
  assert.ok(first.files.slice(1).every(file => file.diff.omitted === 'total_budget'));

  const oversizedFirst = collect('large-first', 'HEAD', '--max-total-diff-chars', '1000');
  assert.equal(oversizedFirst.shows, 2, 'one capped probe and one single-file show for the first patch');
  assert.equal(oversizedFirst.files[0].diff.patch.length, 1000);
  assert.ok(oversizedFirst.files.slice(1).every(file => file.diff.omitted === 'total_budget'));
});

test('speculative batches never run custom diff drivers for omitted paths', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-diff-driver-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true });
  const attributes = '*.dat diff=checksum\n';
  const files = {'a.txt': 'x'.repeat(1024) + '\n'};
  // Keep the expensive paths after the first plain-text patch in Git order.
  for (let i = 0; i < 6; i++) files['z' + i + '.dat'] = "console.log('converted fixture');\n";
  importFixtureHistory(repo, [
    {message: 'attributes', files: {'.gitattributes': attributes}},
    {message: '#1234 diff driver', files},
  ]);
  // Git reads the working-tree attributes when selecting the external diff driver.
  writeFileSync(join(repo, '.gitattributes'), attributes);
  appendFileSync(join(repo, '.git', 'config'), '\n[core]\n\tautocrlf = false\n[diff "checksum"]\n\ttextconv = node\n');
  assert.match(git('show', '--format=', '-M', 'HEAD', '--', 'z0.dat').toString('utf8'), /\+converted fixture/);
  const trace = join(repo, '.git', 'driver-trace.jsonl');
  const result = JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', 'HEAD', '--with-diff',
    '--max-total-diff-chars', '300'], { encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace } }));
  const [first, ...rest] = result.issues['1234'].commits[0].files;
  assert.equal(first.diff.patch, git('show', '--format=', '-M', 'HEAD', '--', 'a.txt').toString('utf8').slice(0, 300));
  assert.ok(rest.every(file => file.diff.omitted === 'total_budget'));
  const events = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(e => e.event === 'child_start' && e.argv?.[0] === 'node').length, 0);
});

test('the audit guide distinguishes missing code from an unavailable repo and defers optional policy checks', () => {
  const guide = new URL('../../skills/issue-code-consistency-check/references/', import.meta.url);
  const report = readFileSync(new URL('report-example.md', guide), 'utf8');
  const verdict = readFileSync(new URL('verdict-guide.md', guide), 'utf8');
  assert.match(report, /❓[^\n]*未涵蓋前端 repo/);
  assert.match(report, /❌[^\n]*目標版本[^\n]*仍/);
  const policy = verdict.match(/\[[^\]]*規範[^\]]*\]\(([^)]+\.md)\)/);
  assert.ok(policy, 'read project-specific checks only when requested');
  const rules = readFileSync(new URL(policy[1], guide), 'utf8');
  for (const term of ['App.BLL', '*.spec.ts', 'DateTime.Now', 'AddHours(8)', 'EnableRateLimiting', 'JSDoc', 'converter']) {
    assert.ok(rules.includes(term), term);
    assert.ok(!verdict.includes(term), term);
  }
});

test('selected diff paths reserve the global budget for matching evidence', t => {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-selected-patches-'));
  t.after(() => rmSync(repo, {recursive:true, force:true}));
  importFixtureHistory(repo, [{message:'#1234 #2345 selected paths', files:{
    'a.txt':'oversized '.repeat(500), 'b.txt':'target with space', 'dir/c.txt':'last',
  }}]);
  const trace = join(repo, '.git', 'selected.jsonl');
  const run = (...flags) => JSON.parse(execFileSync(process.execPath, [tool, '--repo', repo, '--commits', 'HEAD',
    '--with-diff', ...flags], {encoding:'utf8', env:{...process.env, GIT_TRACE2_EVENT:trace}}));
  const selected = run('--diff-path', 'b.txt', '--diff-path', 'dir/c.txt', '--max-total-diff-chars','200');
  assert.deepEqual(selected.diff_paths, ['b.txt','dir/c.txt']);
  const first = selected.issues['1234'].commits[0].files;
  assert.ok(!Object.hasOwn(first[0], 'diff'));
  assert.match(first[1].diff.patch, /target with space/);
  assert.equal(selected.issues['2345'].commits[0].files[1].diff.omitted, 'duplicate');
  const miss = run('--diff-path', '*.txt');
  assert.equal(miss.diff_budget.emitted_chars, 0);
  assert.ok(miss.issues['1234'].commits[0].files.every(f => !Object.hasOwn(f,'diff')));
  const shows = readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse)
    .filter(e => e.event === 'start' && e.argv?.includes('show'));
  assert.ok(shows.length && shows.every(e => !e.argv.includes('a.txt')));
});
