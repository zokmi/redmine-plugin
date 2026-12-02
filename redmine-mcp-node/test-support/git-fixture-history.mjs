import { execFileSync } from 'node:child_process';

// Import the fixture's real commits, parents and trees without staging each revision
// through the worktree. Marks in from, merge and tags are one-based commit numbers.
export function importFixtureHistory(repo, commits, tags = {}) {
  execFileSync('git', ['init', '-qb', 'main', repo], { windowsHide: true });
  const records = [];
  function data(text) {
    records.push('data ' + Buffer.byteLength(text) + '\n', text, '\n');
  }
  for (const [index, commit] of commits.entries()) {
    records.push('commit refs/heads/' + (commit.branch ?? 'main') + '\nmark :' + (index + 1) + '\n',
      'committer Fixture <test@example.invalid> ' + (1600000000 + index) + ' +0000\n');
    data(commit.message + '\n');
    if (commit.from) records.push('from :' + commit.from + '\n');
    if (commit.merge) records.push('merge :' + commit.merge + '\n');
    for (const [path, text] of Object.entries(commit.files ?? {})) {
      if (text === null) records.push('D ' + path + '\n');
      else {
        records.push('M 100644 inline ' + path + '\n');
        data(text);
      }
    }
    records.push('\n');
  }
  for (const [tag, mark] of Object.entries(tags)) records.push('reset refs/tags/' + tag + '\nfrom :' + mark + '\n\n');
  records.push('done\n');
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], {input: records.join(''), windowsHide: true});
}
