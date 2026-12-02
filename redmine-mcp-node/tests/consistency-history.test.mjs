import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
    const { path = 'file-' + i + '.txt', content = 'ok\n' } = commits[i];
    const bytes = Buffer.from(content);
    stream.push(Buffer.from('M 100644 inline ' + path + '\ndata ' + bytes.length + '\n'), bytes, Buffer.from('\n\n'));
  }
  stream.push(Buffer.from('done\n'));
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: Buffer.concat(stream) });
  return repo;
}

function invocation(repo, args, trace) {
  return [process.execPath, [collector, '--repo', repo, ...args], {
    env: trace ? { ...process.env, GIT_TRACE2_EVENT: trace } : process.env,
    encoding: 'utf8', windowsHide: true,
  }];
}

function run(repo, args, trace) {
  return JSON.parse(execFileSync(...invocation(repo, args, trace)));
}

function events(trace) {
  return readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
}

test('an ordinary uncapped range reads files and counts merges in one Git walk', t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: 'side', branch: 'side', from: 1 },
    { message: '#1234 main', from: 1 }, { message: '#9999 merge', from: 3, merge: 2 },
  ]);
  const range = ['--range', 'main~2..main'];
  const trace = join(repo, '.git', 'range.jsonl');
  const result = run(repo, range, trace);
  assert.equal(result.merge_commits, 1);
  assert.equal(result.summary.commit_count, 2);
  assert.deepEqual(result.issues['1234'].files.map(f => f.path), ['file-2.txt']);
  assert.deepEqual(result.unlabeled.map(c => c.subject), ['side']);
  assert.equal(events(trace).filter(e => e.event === 'cmd_name' && e.name === 'log').length, 1);
  const capped = run(repo, [...range, '--max-commits', '1']);
  assert.equal(capped.merge_commits, 1);
  assert.equal(capped.summary.commit_count, 1);
});

test('plain and symmetric revisions read commit stats and merge counts together', t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: '#1234 side', branch: 'side', from: 1 },
    { message: '#1234 main', from: 1 }, { message: 'merge', from: 3, merge: 2 },
  ]);
  for (const [i, [range, subjects, merges]] of [
    ['main', ['main', 'side'], 1], ['main^1...side', ['main', 'side'], 0],
  ].entries()) {
    const trace = join(repo, '.git', 'literal-' + i + '.jsonl');
    const result = run(repo, ['--range', range], trace);
    assert.equal(result.merge_commits, merges);
    assert.deepEqual(result.issues['1234'].commits.map(c => c.subject.slice(6)).sort(), subjects);
    assert.equal(events(trace).filter(e => e.event === 'cmd_name' && e.name === 'log').length, 1);
  }
});

test('full object IDs repeated around named revisions reuse the resolved data', t => {
  const repo = historyFixture(t, [{ message: '#1234 first' }, { message: '#1234 second' }]);
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'main'], { encoding: 'utf8' }).trim();
  const trace = join(repo, '.git', 'repeated.jsonl');
  const result = run(repo, ['--commits', [sha, 'main~1', sha, 'main~1', sha].join(','), '--with-diff'], trace);
  const commits = result.issues['1234'].commits;
  assert.deepEqual(commits.map(c => c.subject), ['second', 'first', 'second', 'first', 'second'].map(x => '#1234 ' + x));
  assert.match(commits[0].files[0].diff.patch, /\+ok/);
  assert.equal(commits[4].files[0].diff.omitted, 'duplicate');
  assert.equal(events(trace).filter(e => e.event === 'cmd_name' && e.name === 'log').length, 3);
});

test('large scope membership, Git stat parsing and path ordering avoid repeated allocation', t => {
  const repo = historyFixture(t, Array.from({ length: 22 }, (_, i) => ({
    message: '#1234 #9999', path: 'measured-file-' + (53 * i % 23) + '.txt',
  })));
  const scope = Array.from({ length: 21 }, (_, i) => String(1200 + i)).concat('1234');
  const args = ['--repo', repo, '--range', 'main', '--issues', scope.join(',')];
  const guards = [
    `const orig = Array.prototype.includes; Array.prototype.includes = function(value, ...args) {
      if (this.length === 22 && this[0] === '1200') throw Error('linear scope lookup');
      return orig.call(this, value, ...args);
    };`,
    `const orig = Buffer.from; Buffer.from = function(value, ...args) {
      if (typeof value === 'string' && value.startsWith('measured-file-')) throw Error('encoded ASCII sort key');
      return orig.call(this, value, ...args);
    };`,
    `const orig = String.prototype.split; String.prototype.split = function(sep, ...args) {
      if (sep === '\\t' && this.startsWith(':') && this.includes('measured-file-')) throw Error('allocated raw columns');
      return orig.call(this, sep, ...args);
    };`,
  ];
  for (const hook of guards) {
    const value = JSON.parse(execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
      collector, ...args], { encoding: 'utf8' }));
    const files = value.issues['1234'].files;
    assert.equal(files.length, 22);
    assert.deepEqual(files.map(f => f.path), [...files.map(f => f.path)].sort());
    assert.ok(files.every(f => f.status === 'A' && f.added === 1));
    assert.equal(value.out_of_scope_issues['9999'].length, 22);
  }
});

test('a large skipped merge message can exceed the trial buffer without losing the range', t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: 'side', branch: 'side', from: 1 }, { message: 'main', from: 1 },
    { message: 'merge\n\n' + 'x'.repeat(2 * 1024 * 1024), from: 3, merge: 2 },
  ]);
  const trace = join(repo, '.git', 'overflow.jsonl');
  const result = run(repo, ['--range', 'main~2..main'], trace);
  assert.equal(result.merge_commits, 1);
  assert.deepEqual(result.unlabeled.map(c => c.subject).sort(), ['main', 'side']);
  assert.ok(events(trace).some(e => e.event === 'start' && e.argv.includes('--merges')));
});

test('a long range of ordinary commits stays on one bounded history walk', t => {
  const repo = historyFixture(t, Array.from({ length: 24 }, (_, i) => ({
    message: '#1234 commit ' + i + '\n\n' + 'regular'.repeat(7500),
  })));
  const trace = join(repo, '.git', 'long-history.jsonl');
  const result = run(repo, ['--range', 'main', '--overview'], trace);
  assert.equal(result.issues['1234'].commit_count, 24);
  assert.equal(result.issues['1234'].file_count, 24);
  assert.equal(events(trace).filter(e => e.event === 'cmd_name' && e.name === 'log').length, 1);
});

test('scoped range stats read sparse matches and unlabeled files while counting every merge', async t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: '#8000 side', branch: 'side', from: 1 },
    { message: '#8000 main', from: 1 }, { message: '#1234 ignored merge', from: 3, merge: 2 },
    { message: '#8000 shared\n\n#１２３４', from: 4 }, { message: '#0000 unlabeled' },
    { message: '#8000 repeat' }, { message: '#8000 tail' }, { message: '#8000 end' },
  ]);
  const range = ['--range', 'HEAD~6..HEAD'];
  const execute = promisify(execFile);
  async function compareScoped(args, trace) {
    // Both collectors read the same fixture. Finish both before changing or removing it.
    const results = await Promise.allSettled([
      execute(...invocation(repo, args)),
      execute(...invocation(repo, [...args, '--scoped-file-stats'], trace)),
    ]);
    const [expected, actual] = results.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return JSON.parse(result.value.stdout);
    });
    assert.deepEqual(actual, expected);
    return actual;
  }
  for (const [i, opts] of [
    ['--issues', '１２３４,9999', '--with-diff', '--max-total-diff-chars', '80'],
    ['--issues', '１２３４', '--overview'], ['--issues', '8000'],
    ['--issues', '１２３４', '--max-commits', '1'], ['--issues', '9999', '--max-commits', '0'],
  ].entries()) {
    const args = [...range, ...opts];
    const trace = join(repo, '.git', 'scoped-' + i + '.jsonl');
    const actual = await compareScoped(args, trace);
    assert.equal(actual.merge_commits, 1);
    const logs = events(trace).filter(e => e.event === 'start' && e.argv.includes('log'));
    assert.equal(logs.length, 2);
    if (i <= 1) {
      assert.ok(logs.some(e => e.argv.includes('--no-walk=unsorted') && e.argv.includes('--numstat')));
      assert.ok(!logs.some(e => e.argv.includes('HEAD~6..HEAD') && e.argv.includes('--numstat')));
    } else if (i === 2) assert.ok(logs.some(e => e.argv.includes('HEAD~6..HEAD') && e.argv.includes('--numstat')));
  }
  const empty = ['--range', 'HEAD..HEAD', '--issues', '9999'];
  await compareScoped(empty);
  const none = ['--range', 'HEAD~2..HEAD', '--issues', '9999'];
  const trace = join(repo, '.git', 'none.jsonl');
  await compareScoped(none, trace);
  assert.ok(!events(trace).some(e => e.event === 'start' && e.argv.includes('--numstat')));
  const unlabeled = ['--range', 'HEAD~4..HEAD~3', '--issues', '8000', '--with-diff'];
  const onlyUnlabeled = await compareScoped(unlabeled);
  assert.equal(onlyUnlabeled.summary.unlabeled_count, 1);
  writeFileSync(join(repo, 'file-7.txt'), 'ok\n');
  const pathRange = ['--range', 'file-7.txt', '--issues', '8000'];
  await compareScoped(pathRange);
  for (const spec of ['side...HEAD', '--all']) {
    const args = ['--range=' + spec, '--issues', '１２３４'];
    await compareScoped(args);
  }
});

test('a moving dense range rechecks its merge count and commits together', t => {
  const repo = historyFixture(t, [
    { message: '#1234 base' }, { message: '#1234 old', branch: 'old', from: 1 },
    { message: '#1234 side', branch: 'side', from: 1 }, { message: '#1234 new', branch: 'new', from: 1 },
    { message: 'merge', branch: 'new', from: 4, merge: 3 },
  ]);
  execFileSync('git', ['-C', repo, 'branch', 'moving', 'old']);
  // Advance the real ref immediately after Git returns the first range walk.
  const hook = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = childProcess.spawnSync;
    childProcess.spawnSync = (file, args, opts) => {
      const result = spawn(file, args, opts);
      if (file === 'git' && args.includes('--no-patch') && args.includes('main..moving')) {
        childProcess.execFileSync('git', ['-C', args[1], 'update-ref', 'refs/heads/moving', 'new']);
      }
      return result;
    };
    syncBuiltinESMExports();`;
  const args = ['--range', 'main..moving', '--issues', '1234'];
  const got = JSON.parse(execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    collector, '--repo', repo, ...args, '--scoped-file-stats'], { encoding: 'utf8' }));
  assert.equal(got.summary.commit_count, 2);
  assert.equal(got.merge_commits, 1);
  assert.deepEqual(got, run(repo, args));
});

test('only explicit scoped stats can skip an unreadable out-of-scope blob', t => {
  const repo = historyFixture(t, Array.from({ length: 3 }, () => ({ message: '#1111 base' })));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('read-tree', 'HEAD');
  writeFileSync(join(repo, 'outside'), 'unique loose blob for outside issue\n');
  git('add', 'outside');
  git('-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', '#2222 outside');
  const oid = git('rev-parse', 'HEAD:outside');
  unlinkSync(join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
  const args = ['--range', 'HEAD~1..HEAD', '--issues'];
  const invoke = (...args) => spawnSync(process.execPath, [collector, '--repo', repo, ...args], { encoding: 'utf8' });
  const failure = invoke(...args, '1111');
  assert.equal(failure.status, 1);
  const scoped = run(repo, [...args, '1111', '--scoped-file-stats']);
  assert.deepEqual(scoped.out_of_scope_issues, { 2222: [git('rev-parse', '--short', 'HEAD')] });
  const needed = invoke(...args, '2222', '--scoped-file-stats');
  assert.equal(needed.status, 1);
  assert.equal(needed.stderr, failure.stderr);
  const sparse = ['--range', 'HEAD', '--issues', '2222'];
  assert.equal(invoke(...sparse, '--scoped-file-stats').stderr, invoke(...sparse).stderr);
  const unknown = ['--range', 'missing..HEAD', '--issues', '1111'];
  assert.equal(invoke(...unknown, '--scoped-file-stats').stderr, invoke(...unknown).stderr);
  for (const incomplete of [['--range', 'HEAD'], ['--issues', '1111'], [...args, '1111', '--commits', 'HEAD']]) {
    const result = invoke(...incomplete, '--scoped-file-stats');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--scoped-file-stats.*--range.*--issues/);
  }
});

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

test('mixed explicit refs batch each adjacent SHA run in input order', t => {
  const repo = historyFixture(t, [
    { message: 'first' }, { message: 'second' }, { message: 'third' }, { message: 'fourth' },
  ]);
  const hashes = execFileSync('git', ['-C', repo, 'log', '--format=%H'], { encoding: 'utf8' }).trim().split('\n');
  const [fourth, third, second, first] = hashes;
  const refs = [first.slice(0, 10), second, first.slice(0, 10), 'HEAD~1', second, fourth, third];
  const trace = join(repo, '.git', 'mixed.jsonl');
  const result = run(repo, ['--commits', refs.join(','), '--with-diff'], trace);
  assert.deepEqual(result.unlabeled.map(c => c.full_hash), [first, second, first, third, second, fourth, third]);
  for (const i of [0, 1, 3, 5]) assert.match(result.unlabeled[i].files[0].diff.patch, /\+ok/);
  for (const i of [2, 4, 6]) assert.equal(result.unlabeled[i].files[0].diff.omitted, 'duplicate');
  const logs = events(trace).filter(e => e.event === 'start' && e.argv.includes('log'));
  assert.deepEqual(logs.map(e => e.argv.includes('--no-walk=unsorted')), [true, false, true]);
  assert.ok(!logs[2].argv.includes(second));
});

test('explicit merges, named revisions and ambiguous SHA spellings retain single-ref Git semantics', t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: 'side', branch: 'side', from: 1 },
    { message: 'main parent', from: 1 }, { message: 'merge', from: 3, merge: 2 },
  ]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const [base, main, merge] = git('rev-parse', 'HEAD~2', 'HEAD^1', 'HEAD').split(/\r?\n/);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'tag', '-am', 'release', 'release', base);
  const prefix = main.slice(0, 8);
  git('config', 'core.warnAmbiguousRefs', 'false');
  git('branch', prefix, base);
  const cases = [[base, merge, main], [git('rev-parse', 'release^{tag}'), merge, base, main],
    ['release', 'HEAD^1', 'refs/heads/side'], [main, base, prefix],
    [base.slice(0, 10), base, main], [main, merge, 'release', base, prefix]];
  const expectedHashes = new Map();
  for (const ref of new Set(cases.flat())) {
    expectedHashes.set(ref, git('log', '--no-merges', '-1', '--format=%H', ref));
  }
  for (const refs of cases) {
    const expected = refs.map(ref => expectedHashes.get(ref));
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
  const pathError = failed([path]);
  assert.equal(failed([main, path]), pathError);
  assert.equal(failed([main, 'deadbeef0000', path]), failed(['deadbeef0000']));
  assert.equal(failed([main, path, 'missing-name']), pathError);
  assert.equal(failed(['missing-name', main, path]), failed(['missing-name']));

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

test('one full merge ID only replays its own single-ref history walk', t => {
  const repo = historyFixture(t, [
    { message: 'base' }, { message: 'side', branch: 'side', from: 1 },
    { message: 'main', from: 1 }, { message: 'merge', from: 3, merge: 2 }, { message: 'tip' },
  ]);
  const refs = execFileSync('git', ['-C', repo, 'rev-parse', 'side', 'main~1', 'main~2', 'main', 'main~3'],
    { encoding: 'utf8' }).trim().split(/\r?\n/);
  assert.equal(refs.length, 5);
  const trace = join(repo, '.git', 'partial-full-ids.jsonl');
  const actual = run(repo, ['--commits', refs.join(','), '--with-diff'], trace);
  const expected = refs.map(ref => execFileSync('git', ['-C', repo, 'log', '-1', '--no-merges', '--format=%H', ref], { encoding: 'utf8' }).trim());
  assert.deepEqual(actual.unlabeled.map(c => c.full_hash), expected);
  assert.match(actual.unlabeled[1].files[0].diff.patch, /\+ok/);
  assert.equal(actual.unlabeled[2].files[0].diff.omitted, 'duplicate');
  const reads = events(trace).filter(e => e.event === 'start' && e.argv.includes('log'));
  assert.equal(reads.length, 2);
  assert.deepEqual(reads.filter(e => e.argv.includes('-1')).map(e => e.argv.at(-1)), [refs[1]]);
});

test('file history aggregates recurring paths and duplicate commits without scanning old hash arrays', t => {
  const repo = historyFixture(t, Array.from({ length: 18 }, (_, i) => ({ message: '#1234', path: 'shared.txt', content: i + '\n' })));
  const hashes = execFileSync('git', ['-C', repo, 'log', '--format=%H'], { encoding: 'utf8' }).trim().split('\n');
  const hook = `
    const includes = Array.prototype.includes;
    Array.prototype.includes = function(value, ...rest) {
      if (this.length > 8 && typeof value === 'string' && /^[0-9a-f]{4,64}$/.test(value) && /^[0-9a-f]{4,64}$/.test(this[0])) throw Error('scanned old file hashes');
      return includes.call(this, value, ...rest);
    };`;
  const refs = [...hashes, hashes[1], hashes[0]];
  const actual = JSON.parse(execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    collector, '--repo', repo, '--commits', refs.join(',')], { encoding: 'utf8' }));
  const group = actual.issues['1234'];
  assert.equal(group.files.length, 1);
  assert.equal(group.files[0].added, refs.length);
  assert.deepEqual(group.files[0].commits, group.commits.slice(0, hashes.length).map(c => c.hash));
});

test('diff projections keep independent patches without deep-cloning complete commits', t => {
  const repo = historyFixture(t, [{ message: '#1234 unique' }, { message: '#1234 #2345 shared' }, { message: 'unlabeled' }]);
  const [plain, shared, unique] = execFileSync('git', ['-C', repo, 'log', '--format=%H'], { encoding: 'utf8' }).trim().split('\n');
  const args = ['--repo', repo, '--commits', [unique, shared, plain, shared, plain].join(','), '--with-diff'];
  const hook = `const clone = globalThis.structuredClone; globalThis.structuredClone = (value, ...args) => {
    if (value?.full_hash && value?.files) throw Error('deep-cloned an entire commit');
    return clone(value, ...args);
  };`;
  const actual = JSON.parse(execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    collector, ...args], { encoding: 'utf8' }));
  assert.deepEqual(actual.issues['1234'].commits.map(c => c.full_hash), [unique, shared, shared]);
  assert.match(actual.unlabeled[0].files[0].diff.patch, /\+ok/);
  assert.equal(actual.unlabeled[1].files[0].diff.omitted, 'duplicate');
  assert.match(actual.issues['1234'].commits[1].files[0].diff.patch, /\+ok/);
  assert.equal(actual.issues['2345'].commits[0].files[0].diff.omitted, 'duplicate');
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

test('numstat uses tab boundaries while retaining binary counts and file history', t => {
  const repo = historyFixture(t, [
    { message: '#1234 add', path:'measure.dat', content:Buffer.from([0,1,0,2]) },
    { message: '#1234 change', path:'measure.dat', content:Buffer.from([0,1,0,3]) },
    { message: '#1234 text', path:'normal.txt', content:'one\ntwo\n' },
  ]);
  const hook = `
    const split=String.prototype.split;
    String.prototype.split=function(sep,...rest) {
      if (sep==='\t' && /^[-0-9]+\t[-0-9]+\t/.test(this)) throw Error('split a complete numstat row');
      return split.call(this,sep,...rest);
    };`;
  const result = JSON.parse(execFileSync(process.execPath, ['--import', 'data:text/javascript,'+encodeURIComponent(hook),
    collector, '--repo', repo, '--range', 'main'], {encoding:'utf8'}));
  const {commits,files} = result.issues['1234'];
  assert.deepEqual(commits.map(c=>[c.files[0].added,c.files[0].deleted]), [[2,0],[null,null],[null,null]]);
  assert.deepEqual(files.map(f=>f.commits), [[commits[1].hash, commits[2].hash], [commits[0].hash]]);
});

test('ordinary BMP patch budgets count emitted characters and lines without per-character iteration or line arrays', t => {
  const repo = historyFixture(t, [{message:'#1234 file',path:'budget.txt',content:'首行\n'+'preview-bmp-列\n'.repeat(200)}]);
  const hook = `
    const iter=String.prototype[Symbol.iterator], split=String.prototype.split;
    String.prototype[Symbol.iterator]=function() {
      if(this.startsWith('diff --git')&&this.includes('preview-bmp-')) throw Error('iterated BMP patch by character');
      return iter.call(this);
    };
    String.prototype.split=function(sep,...args) {
      if(this.startsWith('diff --git')&&this.includes('preview-bmp-')) throw Error('split all emitted patch lines');
      return split.call(this,sep,...args);
    };`;
  const args=[collector,'--repo',repo,'--range','main','--with-diff','--max-total-diff-chars','950'];
  const result=JSON.parse(execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(hook),...args],{encoding:'utf8'}));
  const patch=result.issues['1234'].commits[0].files[0].diff;
  const raw=execFileSync('git',['-C',repo,'show','--format=','main','--','budget.txt'],{encoding:'utf8'}).trimEnd();
  assert.equal(patch.patch,raw.slice(0,950));
  assert.equal(result.diff_budget.emitted_chars,950);
  assert.equal(result.diff_budget.emitted_lines,patch.patch.split('\n').length-Number(patch.patch.endsWith('\n')));
});

test('multi-issue history reuses parsed Unicode and placeholder labels across unlimited queries', t => {
  const repo = historyFixture(t, [
    {message:'ordinary\n\n#0000'},
    {message:'#123٤٥ #456 match\n\n'+'long-body-marker #123456\n'.repeat(350)},
    {message:'#123 #123 repeated'},
    {message:'separate'},
  ]);
  const queries=['000','0000','123','1234','456'];
  const args=['--repo',repo,'--issues',queries.join(',')];
  const expected=new Map();
  for(const id of queries){
    const out=run(repo,['--issues',id]);
    for(const c of [...Object.values(out.issues).flatMap(group=>group.commits),...out.unlabeled]) expected.set(c.full_hash,c);
  }
  const hook=`
    const match=String.prototype.matchAll;
    String.prototype.matchAll=function(pattern) {
      if(this.includes('long-body-marker') && pattern.source.includes('[0-9]')) throw Error('rescanned parsed issue message');
      return match.call(this,pattern);
    };`;
  const actual=JSON.parse(execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(hook),collector,...args],{encoding:'utf8'}));
  assert.equal(actual.summary.commit_count,3);
  assert.deepEqual(actual.unlabeled.map(c=>c.subject),['ordinary']);
  assert.ok(actual.out_of_scope_issues['123٤٥'] && actual.out_of_scope_issues['123456']);
  for(const c of [...Object.values(actual.issues).flatMap(group=>group.commits),...actual.unlabeled])
    assert.deepEqual(c,expected.get(c.full_hash));
});
