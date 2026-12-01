import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const collector = fileURLToPath(new URL('../../skills/issue-code-consistency-check/scripts/collect_issue_changes.mjs', import.meta.url));

function historyFixture(t, commits) {
  const repo = mkdtempSync(join(tmpdir(), 'redmine-history-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const stream = [];
  for (const [i, { message, branch = 'main', from, merge, encoding }] of commits.entries()) {
    const data = Buffer.from(message);
    const header = ['commit refs/heads/' + branch, 'mark :' + (i + 1),
      'committer Example <example@example.invalid> ' + (1600000000 + i) + ' +0000'];
    if (encoding) header.push('encoding ' + encoding);
    stream.push(Buffer.from(header.join('\n') + '\ndata ' + data.length + '\n'), data, Buffer.from('\n'));
    if (from) stream.push(Buffer.from('from :' + from + '\n'));
    if (merge) stream.push(Buffer.from('merge :' + merge + '\n'));
    stream.push(Buffer.from('M 100644 inline file-' + i + '.txt\ndata 3\nok\n\n\n'));
  }
  stream.push(Buffer.from('done\n'));
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: Buffer.concat(stream) });
  return repo;
}

function run(repo, args, trace) {
  return JSON.parse(execFileSync(process.execPath, [collector, '--repo', repo, ...args], {
    env: trace ? { ...process.env, GIT_TRACE2_EVENT: trace } : process.env,
    encoding: 'utf8', windowsHide: true,
  }));
}

function events(trace) {
  return readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
}

test('explicit SHA lookups preserve order and duplicate patches in one history read', t => {
  const repo = historyFixture(t, [
    { message: '#1234 first' }, { message: '未標單號' }, { message: '#1234 newest' },
  ]);
  const [newest, unlabeled, first] = execFileSync('git', ['-C', repo, 'log', '--format=%H'], { encoding: 'utf8' }).trim().split('\n');
  const refs = [first.slice(0, 9), newest, unlabeled.slice(0, 8), first.slice(0, 9), unlabeled.slice(0, 8)];
  const trace = join(repo, '.git', 'explicit.jsonl');
  const result = run(repo, ['--commits', refs.join(','), '--with-diff'], trace);
  assert.equal(result.spec, refs.join(','));
  assert.equal(result.summary.commit_count, 5);
  const labeled = result.issues['1234'].commits;
  assert.deepEqual(labeled.map(c => c.full_hash), [first, newest, first]);
  assert.match(labeled[0].files[0].diff.patch, /\+ok/);
  assert.equal(labeled[2].files[0].diff.omitted, 'duplicate');
  assert.deepEqual(result.unlabeled.map(c => c.full_hash), [unlabeled, unlabeled]);
  assert.match(result.unlabeled[0].files[0].diff.patch, /\+ok/);
  assert.equal(result.unlabeled[1].files[0].diff.omitted, 'duplicate');
  assert.equal(events(trace).filter(e => e.event === 'cmd_name' && e.name === 'log').length, 1);
  const aliases = run(repo, ['--commits', [unlabeled, unlabeled.slice(0, 9)].join(','), '--with-diff']).unlabeled;
  assert.match(aliases[0].files[0].diff.patch, /\+ok/);
  assert.equal(aliases[1].files[0].diff.omitted, 'duplicate');
});

test('explicit merges, named revisions and ambiguous SHA spellings retain single-ref Git semantics', t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: 'side', branch: 'side', from: 1 },
    { message: 'main parent', from: 1 }, { message: 'merge', from: 3, merge: 2 },
  ]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const base = git('rev-parse', 'HEAD~2'), main = git('rev-parse', 'HEAD^1'), merge = git('rev-parse', 'HEAD');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'tag', '-am', 'release', 'release', base);
  const prefix = main.slice(0, 8);
  git('config', 'core.warnAmbiguousRefs', 'false');
  git('branch', prefix, base);
  for (const refs of [[base, merge, main], ['release', 'HEAD^1', 'refs/heads/side'], [main, base, prefix],
    [base.slice(0, 10), base, main]]) {
    const expected = refs.map(ref => git('log', '--no-merges', '-1', '--format=%H', ref));
    assert.deepEqual(run(repo, ['--commits', refs.join(',')]).unlabeled.map(c => c.full_hash), expected);
  }
  function failed(refs) {
    const r = spawnSync(process.execPath, [collector, '--repo', repo, '--commits', refs.join(',')], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    return r.stderr;
  }
  const path = base.slice(0, 10);
  writeFileSync(join(repo, path), 'filename that also identifies a revision');
  assert.equal(failed([main, path]), failed([path]));
  assert.equal(failed([main, 'deadbeef0000', path]), failed(['deadbeef0000']));

  // Generate two real commit objects with an ambiguous four-digit prefix.
  const contents = git('cat-file', 'commit', base);
  const byPrefix = new Map();
  for (let i = 0; ; i++) {
    const data = Buffer.from(contents + i + '\n');
    const hash = createHash(base.length === 40 ? 'sha1' : 'sha256').update('commit ' + data.length + '\0').update(data).digest('hex');
    const short = hash.slice(0, 4);
    if (byPrefix.has(short)) {
      for (const input of [byPrefix.get(short), data]) execFileSync('git', ['-C', repo, 'hash-object', '-w', '-t', 'commit', '--stdin'], { input });
      const error = failed([short]);
      assert.equal(failed([main, short]), error);
      break;
    }
    byPrefix.set(short, data);
  }
});

test('long explicit SHA lists stay within Windows Git argument limits', t => {
  const repo = historyFixture(t, Array.from({ length: 405 }, () => ({ message: '#1234 change' })));
  const refs = execFileSync('git', ['-C', repo, 'log', '--format=%H'], { encoding: 'utf8' }).trim().split('\n');
  const trace = join(repo, '.git', 'explicit-long.jsonl');
  const result = run(repo, ['--commits', refs.join(','), '--overview'], trace);
  assert.equal(result.issues['1234'].commit_count, refs.length);
  assert.equal(result.issues['1234'].first_commit.hash, refs[0].slice(0, result.issues['1234'].first_commit.hash.length));
  const logs = events(trace).filter(e => e.event === 'start' && e.argv.includes('log'));
  assert.ok(logs.length > 1 && logs.length < 5);
  assert.ok(logs.every(e => e.argv.join(' ').length < 16000));
});

test('multi-issue history preserves individual Git grep results, order and per-issue limits', t => {
  const repo = historyFixture(t, [
    { message: '#12345 also matches a shorter query' },
    { message: 'shared #4567 and #123', branch: 'side', from: 1 },
    { message: 'ordinary subject\n\ndetails for #4567\n#12345', from: 1 },
    { message: '#4567 merge must be excluded', from: 3, merge: 2 },
    { message: '#１２３ Unicode and #4567', from: 4 },
    { message: Buffer.concat([Buffer.from([0xa4, 0xa4]), Buffer.from(' #123\n\n#4567')]), encoding: 'Big5', from: 5 },
    { message: 'side branch only\n\n#4567', branch: 'side', from: 2 },
    { message: Buffer.from([0xa4, 0xa4, ...Buffer.from(' #0000')]), from: 6 },
  ]);
  const full = run(repo, ['--range=--all']);
  const allCommits = [...full.unlabeled, ...Object.values(full.issues).flatMap(group => group.commits)];
  const commitsByHash = new Map(allCommits.map(commit => [commit.full_hash, commit]));
  assert.equal(full.unlabeled[0].subject, '中 #0000');
  const matchingHashes = new Map();
  function hits(issue) {
    if (!matchingHashes.has(issue)) {
      const raw = execFileSync('git', ['-C', repo, 'log', '--all', '--no-merges', '--format=%H', '--grep=#' + issue], { encoding: 'utf8' });
      matchingHashes.set(issue, raw.trim().split(/\r?\n/).filter(Boolean));
    }
    return matchingHashes.get(issue);
  }

  for (const [index, [issues, limit, batched]] of [
    ['4567,123,12345,9999,123', undefined, true], ['123,4567,9999', 1, true],
    ['123,4567,9999', 0, true], ['123,4567,9999', -1, true], ['１２３,4567', 1, false],
    ['12[3],4567', 2, false], ['9988,9999', 1, true], ['0000,4567', 1, true],
  ].entries()) {
    const trace = join(repo, '.git', 'history-' + index + '.jsonl');
    const args = ['--issues', issues, ...(limit === undefined ? [] : ['--max-commits=' + limit])];
    const actual = run(repo, args, trace);
    const ids = [...new Set(issues.split(','))];
    const hashes = new Set(ids.flatMap(id => limit > 0 ? hits(id).slice(0, limit) : hits(id)));
    const expected = [...hashes].map(hash => commitsByHash.get(hash));
    assert.equal(actual.spec, issues);
    assert.equal(actual.summary.commit_count, hashes.size);
    assert.deepEqual(actual.unlabeled, expected.filter(c => !c.issues.length));
    for (const id of ids) assert.deepEqual(actual.issues[id].commits, expected.filter(c => c.issues.includes(id)));
    const outside = {};
    for (const c of expected) for (const id of c.issues) if (!ids.includes(id)) (outside[id] ??= []).push(c.hash);
    assert.deepEqual(actual.out_of_scope_issues, outside);
    const starts = events(trace).filter(e => e.event === 'start');
    const histories = starts.filter(e => e.argv.includes('log') && e.argv.includes('--all'));
    assert.equal(histories.length, batched ? 1 : ids.length);
    if (batched && limit > 0) {
      assert.ok(!histories[0].argv.includes('--numstat'));
      assert.equal(starts.filter(e => e.argv.includes('--no-walk=unsorted')).length, hashes.size ? 1 : 0);
    }
  }
  const invalid = spawnSync(process.execPath, [collector, '--repo', repo, '--issues', '4567,['], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /--grep=#\[/);
});

test('a capped search stops the history process once every issue is full', t => {
  const history = Array.from({ length: 48 }, () => ({ message: '#1234 #5678\n\n' + 'x'.repeat(96 * 1024) }));
  history.push({ message: '#1234 #1234 #5678 #5678 newest' });
  const repo = historyFixture(t, history);
  const trace = join(repo, '.git', 'early-stop.jsonl');
  const args = ['--issues', '1234,5678', '--with-diff', '--max-total-diff-chars', '75'];
  const actual = run(repo, [...args, '--max-commits', '1'], trace);
  const expected = run(repo, [...args, '--commits', 'HEAD']);
  assert.deepEqual(actual, { ...expected, mode: 'issues', spec: '1234,5678' });
  const recorded = events(trace);
  const walk = recorded.find(e => e.event === 'start' && e.argv.includes('--all'));
  assert.ok(walk);
  // Much more matching output than the pipe can buffer remains behind HEAD.
  assert.ok(!recorded.some(e => e.sid === walk.sid && e.event === 'exit' && e.code === 0));
});
