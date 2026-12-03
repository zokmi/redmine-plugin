#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { isAscii } from 'node:buffer';
import { parseArgs } from 'node:util';

const options = Object.fromEntries(
  ['repo', 'range', 'issues', 'commits', 'max-commits', 'max-diff-lines', 'max-total-diff-lines', 'max-total-diff-chars', 'context-limit']
    .map((name) => [name, { type: 'string' }]),
);
options['with-diff'] = { type: 'boolean' };
options['diff-path'] = { type: 'string', multiple: true };
options['scoped-file-stats'] = { type: 'boolean' };
options.overview = { type: 'boolean' };
options.pretty = { type: 'boolean' };
options.help = { type: 'boolean', short: 'h' };

const decoders = ['utf-8', 'big5', 'windows-1252'].map((encoding) =>
  new TextDecoder(encoding, { fatal: true, ignoreBOM: true }));

function decode(bytes) {
  // Old repositories can mix UTF-8 with CP950/Big5 author names and messages.
  for (const decoder of decoders) {
    try { return decoder.decode(bytes); } catch { /* try the next encoding */ }
  }
  return bytes.toString('utf8');
}

function git(repo, args, allowFailure = false, input, maxBuffer = Infinity) {
  const result = spawnSync('git', ['-C', repo, ...args], { input, maxBuffer, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (allowFailure) return Buffer.alloc(0);
  throw new Error('git ' + args.join(' ') + ' 失敗：' + decode(result.stderr).trim());
}

const lineBreak = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/gu;

function splitLines(text) {
  if (!text) return [];
  const lines = text.split(lineBreak);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function csv(text) {
  return (text ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

function issuesIn(subject, body, keepPlaceholder) {
  let found;
  for (const text of [subject, body]) {
    if (!text.includes('#')) continue;
    for (const [, issue] of text.matchAll(/#(\p{Decimal_Number}{3,6})/gu)) {
      if (issue !== '0000' || keepPlaceholder) (found ??= new Set()).add(issue);
    }
  }
  return found ? [...found] : [];
}

function fileChanges(block, strict) {
  const status = new Map();
  const stats = [];
  for (const line of splitLines(block)) {
    if (line.startsWith(':')) {
      const tab = line.indexOf('\t');
      const end = tab < 0 ? line.length : tab;
      const code = line.lastIndexOf(' ', end) + 1;
      status.set(line.slice(line.lastIndexOf('\t') + 1), code < end ? line[code] : undefined);
    } else {
      const first = line.indexOf('\t');
      const second = first < 0 ? -1 : line.indexOf('\t', first + 1);
      if (second < 0) {
        if (strict && line) return null;
        continue;
      }
      const added = line.slice(0, first);
      const deleted = line.slice(first + 1, second);
      if (strict && (!/^(?:-|\d+)$/.test(added) || !/^(?:-|\d+)$/.test(deleted))) return null;
      stats.push({ path: line.slice(line.lastIndexOf('\t') + 1), status: 'M',
        added: added === '-' ? null : Number(added), deleted: deleted === '-' ? null : Number(deleted) });
    }
  }
  // Resolve statuses after all raw records, including unusual interleaved output.
  for (const file of stats) file.status = status.get(file.path) ?? 'M';
  return stats;
}

function logArguments(revisions, limit, { rangeHeaders, rangeStats, overviewScope }) {
  const fields = ['%H', '%h', '%an', '%ad', '%s', '%b'];
  if (rangeHeaders || rangeStats) fields.push('%P');
  const format = '\x1e' + fields.join('\x1f') + '\x1e';
  const filter = rangeHeaders ? '--no-patch' : rangeStats ? '--diff-merges=off' : '--no-merges';
  return ['log', filter, '--pretty=format:' + format, '--date=short',
    ...(rangeHeaders ? [] : overviewScope ? ['--numstat', '-M'] : ['--raw', '--numstat', '-M']), ...(limit ? ['-n' + limit] : []), ...revisions];
}

function overviewStats(bytes, issues, scope) {
  const selected = issues.length && (!scope.size || issues.some(id => scope.has(id)));
  const paths = selected ? [] : undefined;
  let fileCount = 0, added = 0, deleted = 0;
  for (const line of splitLines(decode(bytes))) {
    if (!line) continue;
    const first = line.indexOf('\t'), second = line.indexOf('\t', first + 1);
    if (first < 1 || second < 0) return null;
    const plus = line.slice(0, first), minus = line.slice(first + 1, second);
    if (!/^(?:-|\d+)$/.test(plus) || !/^(?:-|\d+)$/.test(minus)) return null;
    fileCount++;
    if (paths) {
      paths.push(line.slice(line.lastIndexOf('\t') + 1));
      if (plus !== '-') added += Number(plus);
      if (minus !== '-') deleted += Number(minus);
    }
  }
  return { paths, fileCount, added, deleted };
}

function parseCommitLog(bytes, { verifyHeaders, rangeHeaders, rangeStats, keepPlaceholder, overviewScope }) {
  const countMerges = rangeHeaders || rangeStats;
  const commits = [];
  let merges = 0;
  let start = bytes.indexOf(0x1e);
  if (countMerges && bytes.length && start !== 0) return null;
  while (start !== -1) {
    const separator = bytes.indexOf(0x1e, start + 1);
    if (separator < 0) {
      if (verifyHeaders) return null;
      break;
    }
    const next = bytes.indexOf(0x1e, separator + 1);
    const changes = bytes.subarray(separator + 1, next < 0 ? bytes.length : next);
    const header = decode(bytes.subarray(start + 1, separator)).split('\x1f');
    // Control bytes in old messages can collide with the output delimiters.
    // Only the original per-query parser can reproduce those results verbatim.
    if (verifyHeaders && (header.length !== (countMerges ? 7 : 6) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(header[0]))) return null;
    // Signatures and other extra output can also affect the original merge count.
    const merge = countMerges && header[6].includes(' ');
    if ((rangeHeaders || merge) && changes.some(byte => byte !== 10 && byte !== 13)) return null;
    if (merge) {
      merges++;
    } else if (header.length >= 6) {
      const [full_hash, hash, author, date, subject, body] = header;
      const issues = issuesIn(subject, body, keepPlaceholder);
      if (rangeHeaders) commits.push({ hash, full_hash, issues });
      else if (overviewScope) {
        const totals = overviewStats(changes, issues, overviewScope);
        if (!totals) return null;
        commits.push({ hash, full_hash, subject, issues, totals });
      } else {
        const files = fileChanges(decode(changes), rangeStats);
        if (!files) return null;
        commits.push({ hash, full_hash, author, date, subject, body: body.trim(), issues, files });
      }
    }
    start = next;
  }
  return { commits, merges };
}

function readCommitLog(repo, revisions, limit, options = {}) {
  return parseCommitLog(git(repo, logArguments(revisions, limit, options), false, options.input), options);
}

async function readRangeStats(repo, revision, overviewScope) {
  const options = { verifyHeaders: true, rangeStats: true, overviewScope };
  const args = logArguments(['--stdin', revision], undefined, options);
  const child = spawn('git', ['-C', repo, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => { child.once('error', resolve); child.once('close', resolve); });
  child.stdin.on('error', () => {}); // A rejected revision can close the pipe before the write.
  child.stdin.end(revision + '\n');
  const commits = [];
  let merges = 0, markers = 0, size = 0;
  let parts = [];
  function append(part) {
    size += part.length;
    if (size > 1024 * 1024) return false;
    if (part.length) parts.push(part);
    return true;
  }
  function finishRecord() {
    if (!size) return true;
    const record = parseCommitLog(parts.length === 1 ? parts[0] : Buffer.concat(parts, size), options);
    if (!record) return false;
    for (const commit of record.commits) commits.push(commit);
    merges += record.merges;
    parts = [];
    size = 0;
    return true;
  }
  try {
    // Each record has two markers around its header, followed by raw/numstat.
    // Bound a single speculative record, even when the complete history is large.
    for await (const chunk of child.stdout) {
      let start = 0;
      for (let pos = chunk.indexOf(0x1e); pos >= 0; pos = chunk.indexOf(0x1e, pos + 1)) {
        if (markers === 2) {
          if (!append(chunk.subarray(start, pos)) || !finishRecord()) return null;
          markers = 0;
          start = pos;
        }
        markers++;
      }
      if (!append(chunk.subarray(start))) return null;
    }
    if (!finishRecord() || await closed !== 0) return null;
    return { commits, merges };
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
}

function listCommits(repo, revisions, limit, options) {
  return readCommitLog(repo, revisions, limit, options)?.commits ?? null;
}

function searchSeparately(repo, ids, limit) {
  const commits = new Map();
  for (const issue of ids) {
    for (const commit of listCommits(repo, ['--all', '--grep=#' + issue], limit)) commits.set(commit.full_hash, commit);
  }
  return [...commits.values()];
}

function recordIssueHits(groups, lengths, labels, hash, limit) {
  let matched = false;
  let filled = 0;
  function record(digits) {
    // Git grep matches prefixes. Only probe lengths present in this request.
    for (const length of lengths) {
      if (length > digits.length) break;
      const group = groups.get(length === digits.length ? digits : digits.slice(0, length));
      if (!group) continue;
      matched = true;
      if (group.size < limit) {
        group.add(hash);
        if (group.size === limit) filled++;
      }
    }
  }
  if (typeof labels === 'string') {
    for (const [, digits] of labels.matchAll(/#([0-9]{3,6})/g)) record(digits);
  } else {
    for (const digits of labels) record(digits);
  }
  return { matched, filled };
}

async function findLimitedIssueHashes(repo, queries, groups, lengths, limit) {
  // NUL terminates both the hash and the raw message; ASCII issue markers can
  // be matched on the bytes without re-decoding Big5 or mixed-encoding text.
  const args = ['log', '--all', '--no-merges', ...queries, '-z', '--format=%H%x00%B'];
  const child = spawn('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = new Promise(resolve => {
    child.once('error', resolve);
    child.once('close', resolve);
  });
  const errors = [];
  child.stderr.on('data', bytes => errors.push(bytes));
  child.stdout.setEncoding('latin1');
  let pending = '', hash, remaining = groups.size;
  let compatible = true;
  try {
    chunks: for await (const chunk of child.stdout) {
      let start = 0;
      for (let end = chunk.indexOf('\0'); end !== -1; end = chunk.indexOf('\0', start)) {
        const field = pending + chunk.slice(start, end);
        pending = '';
        start = end + 1;
        if (hash === undefined) {
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(field)) {
            compatible = false;
            break chunks;
          }
          hash = field;
        } else {
          const hit = recordIssueHits(groups, lengths, field, hash, limit);
          compatible = hit.matched && !/[\x1e\x1f]/.test(field);
          hash = undefined;
          remaining -= hit.filled;
          if (!compatible || remaining === 0) break chunks;
        }
      }
      pending += chunk.slice(start);
    }
  } finally {
    if (!compatible || remaining === 0) child.kill();
    const code = await closed;
    if (code instanceof Error) throw code;
    if (compatible && remaining && code !== 0) {
      throw new Error('git ' + args.join(' ') + ' 失敗：' + decode(Buffer.concat(errors)).trim());
    }
  }
  return compatible && !pending && hash === undefined;
}

async function searchIssues(repo, wanted, limit) {
  const groups = new Map(wanted.map(issue => [issue, new Set()]));
  const ids = [...groups.keys()];
  const queries = ids.map(issue => '--grep=#' + issue);
  // Git owns regexp, non-ASCII and unusual numeric-limit semantics. Avoid
  // overlong Windows command lines for especially large input lists, too.
  if (ids.length === 1 || ids.some(issue => !/^[0-9]{3,6}$/.test(issue)) ||
      queries.join(' ').length >= 16000 || Math.abs(limit) > 2147483647) {
    return searchSeparately(repo, ids, limit);
  }
  const lengths = [...new Set(ids.map(id => id.length))].sort();
  let details;
  if (limit > 0) {
    if (!await findLimitedIssueHashes(repo, queries, groups, lengths, limit)) return searchSeparately(repo, ids, limit);
  } else {
    // #0000 is unlabeled in the public report, but Git still matches #000 and #0000.
    const keepPlaceholder = groups.has('000') || groups.has('0000');
    details = listCommits(repo, ['--all', ...queries], undefined, { verifyHeaders: true, keepPlaceholder });
    if (!details) return searchSeparately(repo, ids, limit);
    for (const commit of details) {
      const hit = recordIssueHits(groups, lengths, commit.issues, commit.full_hash, Infinity);
      if (!hit.matched) return searchSeparately(repo, ids, limit);
      if (keepPlaceholder) {
        const placeholder = commit.issues.indexOf('0000');
        if (placeholder >= 0) commit.issues.splice(placeholder, 1);
      }
    }
  }
  const ordered = new Set();
  for (const group of groups.values()) for (const hash of group) ordered.add(hash);
  const selected = [...ordered];
  if (!selected.length) return [];
  // Only the per-issue winners need file stats. --stdin avoids Windows argv
  // limits, and --no-walk reads these objects without traversing history again.
  details ??= listCommits(repo, ['--no-walk=unsorted', '--stdin'], undefined, {
    input: selected.join('\n') + '\n', verifyHeaders: true,
  });
  if (details?.length !== selected.length) return searchSeparately(repo, ids, limit);
  if (details.every((commit, i) => commit.full_hash === selected[i])) return details;
  const byHash = new Map(details.map(commit => [commit.full_hash, commit]));
  if (selected.some(hash => !byHash.has(hash))) return searchSeparately(repo, ids, limit);
  return selected.map(hash => byHash.get(hash));
}

function explicitCommit(repo, ref) {
  const commits = listCommits(repo, ['-1', ref]);
  if (!commits.length) throw new Error('找不到 commit：' + ref);
  return commits;
}

function explicitHashRun(repo, refs, previous) {
  const unique = [...new Set(refs)].filter(ref => !previous.has(ref));
  const byRef = new Map();
  // Keep refs on argv: Git checks ambiguity with worktree filenames here but
  // not on --stdin. Even 200 full SHA-256 ids fit the Windows command line.
  for (let start = 0; start < unique.length; start += 200) {
    const batch = unique.slice(start, start + 200);
    let rows;
    if (batch.length > 1) {
      try { rows = listCommits(repo, ['--no-walk=unsorted', ...batch], undefined, { verifyHeaders: true }); }
      catch { /* Replay individual lookups to report the original Git error. */ }
    }
    // No-walk drops merges and duplicate objects. A hex-named ref can also
    // resolve elsewhere; only reuse partial results for exact object IDs.
    if (rows?.length === batch.length && rows.every((row, i) => row.full_hash.startsWith(batch[i].toLowerCase()))) {
      batch.forEach((ref, i) => byRef.set(ref, [rows[i]]));
    } else {
      const exact = new Map();
      if (rows?.length && rows.length < batch.length) {
        const ids = new Set(batch.map(ref => ref.toLowerCase()));
        if (ids.size === batch.length && batch.every(ref => ref.length === rows[0].full_hash.length) &&
            rows.every(row => ids.has(row.full_hash))) {
          for (const row of rows) exact.set(row.full_hash, [row]);
          if (exact.size !== rows.length) exact.clear();
        }
      }
      for (const ref of batch) byRef.set(ref, exact.get(ref.toLowerCase()) ?? explicitCommit(repo, ref));
    }
  }
  // Abbreviations, hex-named branches, and merge fallbacks are still resolved
  // in their original position. Only an exact successful object ID is reusable.
  for (const [ref, rows] of byRef) {
    if (rows.length === 1 && rows[0].full_hash === ref) previous.set(ref, rows);
  }
  return refs.flatMap(ref => byRef.get(ref) ?? previous.get(ref));
}

function explicitCommits(repo, refs) {
  const commits = [];
  const hash = /^[0-9a-f]{4,64}$/i;
  const previous = new Map();
  for (let start = 0; start < refs.length;) {
    let end = start + 1;
    // Stop each batch at a named revision so lookups and errors stay in input order.
    if (hash.test(refs[start])) {
      while (end < refs.length && hash.test(refs[end])) end++;
    }
    const rows = hash.test(refs[start])
      ? explicitHashRun(repo, refs.slice(start, end), previous) : explicitCommit(repo, refs[start]);
    for (const row of rows) commits.push(row);
    start = end;
  }
  return commits;
}

function scopedRange(repo, range, wanted) {
  // On argv Git diagnoses names shared with worktree files. Also pass the
  // revision on stdin so a path-only argument cannot select partial commits.
  let summary;
  try {
    summary = readCommitLog(repo, ['--stdin', range], undefined, {
      input: range + '\n', verifyHeaders: true, rangeHeaders: true,
    });
  } catch { return null; }
  if (!summary) return null;
  const ids = new Set(wanted);
  const needed = [];
  for (const [index, c] of summary.commits.entries()) {
    if (!c.issues.length || c.issues.some(id => ids.has(id))) needed.push(index);
  }
  if (!needed.length) return summary;
  // This first walk already counted every merge. For a dense selection keep
  // Git's original range walk instead of sending a large list of object ids.
  if (needed.length * 2 >= summary.commits.length) {
    const commits = listCommits(repo, [range]);
    if (commits.length !== summary.commits.length || commits.some((c, i) => c.full_hash !== summary.commits[i].full_hash)) return null;
    return { commits, merges: summary.merges };
  }
  let details;
  try {
    details = listCommits(repo, ['--no-walk=unsorted', '--stdin'], undefined, {
      input: needed.map(i => summary.commits[i].full_hash).join('\n') + '\n', verifyHeaders: true,
    });
  } catch { return null; }
  if (details?.length !== needed.length || details.some((c, i) => c.full_hash !== summary.commits[needed[i]].full_hash)) return null;
  details.forEach((c, i) => { summary.commits[needed[i]] = c; });
  return summary;
}

async function resolve(repo, args, wanted, limit) {
  if (args.commits) {
    const refs = csv(args.commits);
    return { commits: explicitCommits(repo, refs), mode: 'commits', spec: refs.join(','), merges: 0 };
  }
  if (args.range) {
    // Capped walks can finish before most range headers are read. Git also
    // owns the meaning of options and other nonliteral revision expressions.
    let range;
    if (args['scoped-file-stats'] && !limit && /^[\p{L}\p{N}_./~^][\p{L}\p{N}_./~^-]*$/u.test(args.range)) {
      range = scopedRange(repo, args.range, wanted);
    }
    // Only try literal revisions. An unusually large (even excluded)
    // merge message, unsupported output, or Git error replays the original walks.
    if (!args['scoped-file-stats'] && !limit && /^[\p{L}\p{N}_][\p{L}\p{N}_./~^-]*$/u.test(args.range)) {
      try {
        range = await readRangeStats(repo, args.range, args.overview ? new Set(wanted) : undefined);
      } catch { /* Replay with the original error and formatting semantics. */ }
    }
    if (!range) {
      const commits = listCommits(repo, [args.range], limit);
      const merges = splitLines(decode(git(repo, ['log', '--merges', '--pretty=format:%h', args.range], true)))
        .filter((line) => line.trim()).length;
      range = { commits, merges };
    }
    return { ...range, mode: wanted.length ? 'range+issues' : 'range',
      spec: args.range + (wanted.length ? ' 限定單號 ' + wanted.join(',') : '') };
  }
  if (!wanted.length) throw new Error('請至少指定 --range、--issues 或 --commits 其中一種範圍');
  return { commits: await searchIssues(repo, wanted, limit), mode: 'issues', spec: wanted.join(','), merges: 0 };
}

// Bound speculative work even when a commit contains a generated file or the
// output budget only reaches its first few paths. Unusual Git pathspecs keep
// the original single-path semantics (including renames and directory diffs).
const BATCH_BYTES = 1024 * 1024;
const PATCH_HEADER = Buffer.from('\ndiff --git ');
const LARGE_FIRST_PATCH = Symbol('large first patch');

function* batchDiffs(repo, commit, remainingLines, remainingChars, canBatch, selected) {
  // A budget smaller than one typical patch rarely repays a speculative read.
  if (remainingLines < 8 || remainingChars < 256 || commit.files.length < 2 || selected?.size === 1 ||
      process.env.GIT_ICASE_PATHSPECS || process.env.GIT_EXTERNAL_DIFF) return;
  // Use a typical short patch to size the initial probe. More batches remain
  // available when binary or empty patches use less of the actual budget.
  const remaining = Math.min(remainingLines, Math.max(2, Math.ceil(remainingChars / 128)));
  const directories = new Set();
  for (const { path } of commit.files) {
    for (let end = path.lastIndexOf('/'); end >= 0;) {
      const parent = path.slice(0, end);
      if (directories.has(parent)) break;
      directories.add(parent);
      end = end ? path.lastIndexOf('/', end - 1) : -1;
    }
  }
  let paths = [];
  let argChars = 0;
  for (const [index, { path }] of commit.files.entries()) {
    if (selected && !selected.has(path)) continue;
    // Git may spell renames as "old => new" in numstat. Quoted paths and
    // wildcard pathspecs can select zero or multiple patches when requested.
    if (directories.has(path) || /[\x00-\x1f\x7f*?\[\\":]/.test(path) || path.includes(' => ')) continue;
    // Reserve room for Windows quoting, executable and repository arguments.
    if (paths.length && (argChars + path.length + 3 > 16000 || paths.length >= remaining)) {
      yield* readPatchBatches(repo, commit.full_hash, paths, paths.length > 1 && canBatch(paths));
      paths = [];
      argChars = 0;
    }
    paths.push({ path, index });
    argChars += path.length + 3;
  }
  if (paths.length) yield* readPatchBatches(repo, commit.full_hash, paths, paths.length > 1 && canBatch(paths));
}

function* readPatchBatches(repo, hash, paths, batchable) {
  while (paths.length > 1 && batchable) {
    const patches = readPatches(repo, hash, paths);
    if (patches === LARGE_FIRST_PATCH) {
      // Retrying the same large first patch in progressively smaller groups
      // cannot help. Read that path once, and defer every remaining path.
      yield { lastIndex: paths[0].index, patches: new Map() };
      paths = paths.slice(1);
      continue;
    }
    if (patches === null) {
      // Split only on overflow. The right half is read on demand.
      const middle = Math.ceil(paths.length / 2);
      yield* readPatchBatches(repo, hash, paths.slice(0, middle), batchable);
      paths = paths.slice(middle);
      continue;
    }
    yield { lastIndex: paths.at(-1).index, patches };
    return;
  }
  yield { lastIndex: paths.at(-1).index, patches: new Map() };
}

function readPatches(repo, hash, paths) {
  const header = path => 'diff --git a/' + path + ' b/' + path;
  const result = spawnSync('git', ['-C', repo, 'show', '--format=', '--no-renames',
    hash, '--', ...paths.map(item => item.path)], { maxBuffer: BATCH_BYTES, windowsHide: true });
  if (result.error?.code === 'ENOBUFS') {
    const bytes = result.stdout;
    const lineEnd = bytes?.indexOf(10) ?? -1;
    if (lineEnd >= 0 && bytes.length >= BATCH_BYTES && bytes.indexOf(PATCH_HEADER, lineEnd) < 0 &&
        bytes.toString('utf8', 0, lineEnd) === header(paths[0].path)) return LARGE_FIRST_PATCH;
    return null;
  }
  // If Git's configured patch format cannot be matched, use the original
  // single-path commands. Never use partial or ambiguous output as evidence.
  if (result.error || result.status !== 0 || !result.stdout.length) return new Map();
  // Git normally emits numstat paths in patch order. Build a lookup only
  // when the configured order or patch format actually differs.
  let headers;
  const patches = new Map();
  const bytes = result.stdout;
  for (let start = 0; start < bytes.length;) {
    const lineEnd = bytes.indexOf(10, start);
    if (lineEnd === -1) return new Map();
    const actual = bytes.toString('utf8', start, lineEnd);
    let path = paths[patches.size]?.path;
    if (path === undefined || actual !== header(path)) {
      headers ??= new Map(paths.map(item => [header(item.path), item.path]));
      path = headers.get(actual);
    }
    if (!path || patches.has(path)) return new Map();
    const marker = bytes.indexOf(PATCH_HEADER, lineEnd);
    const end = marker < 0 ? bytes.length : marker + 1;
    patches.set(path, bytes.subarray(start, end));
    start = end;
  }
  // diff.submodule=log, for example, can append a headerless submodule
  // summary to the preceding file. Accept only a complete one-to-one match.
  return patches.size === (headers?.size ?? paths.length) ? patches : new Map();
}

function boundedDiff(bytes, lineLimit, charLimit) {
  // Generated ASCII assets can be much larger than the remaining patch budget.
  // For LF-only data, byte offsets are character offsets and the tail need not be decoded.
  if (bytes.length > 65536 && charLimit < bytes.length / 4 && isAscii(bytes) &&
      ![11, 12, 13, 28, 29, 30].some(byte => bytes.includes(byte))) {
    let totalLines = 0, lineEnd = bytes.length, emittedBreaks = 0, lastBreak = -1;
    for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
      if (++totalLines > 128) break; // Dense text uses the regular decoded-string matcher below.
      lastBreak = at;
      if (totalLines === lineLimit || (totalLines < lineLimit && at + 1 === bytes.length)) lineEnd = at;
      if (at < lineEnd && at < charLimit) emittedBreaks++;
    }
    if (totalLines <= 128) {
      if (lastBreak + 1 < bytes.length) totalLines++;
      const chars = Math.min(lineEnd, charLimit);
      const lines = emittedBreaks + Number(chars > 0 && bytes[chars - 1] !== 10);
      return { diff: { patch: bytes.toString('ascii', 0, chars),
        truncated: totalLines > lineLimit || chars < lineEnd, total_lines: totalLines }, chars, lines };
    }
  }
  const source = decode(bytes);
  const breaks = new RegExp(lineBreak);
  let totalLines = 0, lastBreak = 0, lineEnd = source.length;
  while (breaks.test(source)) {
    lastBreak = breaks.lastIndex;
    totalLines++;
    if (totalLines === lineLimit || (totalLines < lineLimit && lastBreak === source.length)) {
      const crlf = source.charCodeAt(lastBreak - 1) === 10 && source.charCodeAt(lastBreak - 2) === 13;
      lineEnd = lastBreak - (crlf ? 2 : 1);
    }
  }
  if (lastBreak < source.length) totalLines++;
  // A normalized code point takes at most two UTF-16 units, including CRLF.
  const prefixEnd = Math.min(lineEnd, 2 * charLimit);
  const patch = source.slice(0, prefixEnd).replace(breaks, '\n');
  let end = Math.min(patch.length, charLimit);
  let chars = end;
  if (/[\ud800-\udbff]/.test(patch)) {
    chars = 0;
    end = 0;
    for (const char of patch) {
      if (chars === charLimit) break;
      end += char.length;
      chars++;
    }
  }
  let text = patch.slice(0, end);
  // A small substring of one very long line can otherwise retain the entire source string.
  if (source.length > 65536 && end < source.length / 4) text = Buffer.from(text).toString();
  // Every line boundary in the emitted text has already been normalized to LF.
  let lines = text && !text.endsWith('\n') ? 1 : 0;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lines++;
  return { diff: { patch: text, truncated: totalLines > lineLimit || prefixEnd < lineEnd || end < patch.length, total_lines: totalLines },
    chars, lines };
}

function addDiffs(repo, groups, limits, selected) {
  const pathsByCommit = new Map();
  let drivers;
  function canBatch(paths) {
    if (drivers === undefined) {
      // A byte limit cannot bound a configured external converter's cost or
      // side effects. Invoke those drivers only for paths the caller consumes.
      const config = spawnSync('git', ['-C', repo, 'config', '--name-only', '-z', '--get-regexp',
        '^diff\\.(external|.+\\.(textconv|command))$'], { windowsHide: true, encoding: 'utf8', maxBuffer: 65536 });
      drivers = new Set();
      if (config.error || ![0, 1].includes(config.status)) drivers = null;
      else for (const key of config.stdout.split('\0').filter(Boolean)) {
        if (key === 'diff.external') { drivers = null; break; }
        drivers.add(key.slice(5, key.lastIndexOf('.')));
      }
    }
    if (!drivers || !drivers.size) return drivers !== null;
    // Git for Windows configures astextplain globally. Query attributes for
    // the candidate paths so unused drivers do not disable ordinary batches.
    const attrs = spawnSync('git', ['-C', repo, 'check-attr', '-z', '--stdin', 'diff'], {
      input: paths.map(({ path }) => path + '\0').join(''), encoding: 'utf8', maxBuffer: BATCH_BYTES, windowsHide: true,
    });
    if (attrs.error || attrs.status !== 0) return false;
    const fields = attrs.stdout.split('\0');
    return fields.length === paths.length * 3 + 1 && paths.every(({ path }, i) =>
      fields[3 * i] === path && fields[3 * i + 1] === 'diff' && !drivers.has(fields[3 * i + 2]));
  }
  let lines = 0;
  let chars = 0;
  for (const commits of groups) {
    for (const commit of commits) {
      if (!commit.files.length) continue;
      let seen = pathsByCommit.get(commit.full_hash);
      if (!seen) pathsByCommit.set(commit.full_hash, seen = new Set());
      let batches;
      let batch;
      for (const [index, file] of commit.files.entries()) {
        if (selected && !selected.has(file.path)) continue;
        if (seen.has(file.path)) file.diff = { omitted: 'duplicate', source_commit: commit.hash };
        else if (lines >= limits.totalLines || chars >= limits.totalChars) file.diff = { omitted: 'total_budget', truncated: true };
        else {
          batches ??= batchDiffs(repo, commit, limits.totalLines - lines, limits.totalChars - chars, canBatch, selected);
          batch ??= batches.next();
          while (!batch.done && index > batch.value.lastIndex) batch = batches.next();
          const bytes = batch.value?.patches.get(file.path) ??
            git(repo, ['show', '--format=', '-M', commit.full_hash, '--', file.path], true);
          const part = boundedDiff(bytes, Math.min(limits.lines, limits.totalLines - lines), limits.totalChars - chars);
          file.diff = part.diff;
          chars += part.chars;
          lines += part.lines;
        }
        seen.add(file.path);
      }
    }
  }
  return { max_total_lines: limits.totalLines, emitted_lines: lines, max_total_chars: limits.totalChars, emitted_chars: chars };
}

function issueOverview(commits) {
  const paths = new Set();
  let added = 0;
  let deleted = 0;
  for (const commit of commits) {
    if (commit.totals) {
      for (const path of commit.totals.paths) paths.add(path);
      added += commit.totals.added;
      deleted += commit.totals.deleted;
      continue;
    }
    for (const file of commit.files) {
      paths.add(file.path);
      added += file.added ?? 0;
      deleted += file.deleted ?? 0;
    }
  }
  const first = commits[0];
  return { commit_count: commits.length, file_count: paths.size, added, deleted,
    first_commit: first ? { hash: first.hash, subject: first.subject } : null };
}

function issueDetail(commits) {
  const merged = new Map();
  for (const commit of commits) {
    for (const file of commit.files) {
      const row = merged.get(file.path);
      if (!row) {
        merged.set(file.path, { path: file.path, status: file.status, added: file.added ?? 0,
          deleted: file.deleted ?? 0, commits: commit.hash });
        continue;
      }
      row.added += file.added ?? 0;
      row.deleted += file.deleted ?? 0;
      if (typeof row.commits !== 'string') row.commits.add(commit.hash);
      else if (row.commits !== commit.hash) row.commits = new Set([row.commits, commit.hash]);
    }
  }
  const files = [...merged.values()];
  if (files.some(file => /[\ud800-\udfff]/.test(file.path))) {
    const bytes = new Map(files.map(file => [file, Buffer.from(file.path)]));
    files.sort((a, b) => Buffer.compare(bytes.get(a), bytes.get(b)));
  } else {
    files.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
  }
  for (const file of files) file.commits = typeof file.commits === 'string' ? [file.commits] : [...file.commits];
  return { commits, files };
}

function collect(repo, args, wanted, range, limits, contextLimit) {
  const groups = new Map();
  const scope = new Set(wanted);
  const outOfScope = new Map();
  const unlabeled = [];
  let unlabeledCount = 0;
  const outOfScopeCounts = contextLimit === undefined ? null : Object.create(null);
  const selected = args['diff-path'] ? new Set(args['diff-path']) : null;
  const usedForDiff = args['with-diff'] ? new Set() : null;
  function forOutput(commit) {
    if (!usedForDiff) return commit;
    // addDiffs mutates only file rows, after every output group has been assembled.
    if (usedForDiff.has(commit)) return { ...commit, files: commit.files.map(file => !selected || selected.has(file.path) ? { ...file } : file) };
    usedForDiff.add(commit);
    return commit;
  }
  function group(issue) {
    if (!groups.has(issue)) groups.set(issue, []);
    return groups.get(issue);
  }
  for (const commit of range.commits) {
    if (!commit.issues.length) {
      unlabeledCount++;
      if (contextLimit === undefined || unlabeledCount <= contextLimit) {
        unlabeled.push(args.overview ? { full_hash: commit.full_hash, subject: commit.subject, file_count: commit.totals?.fileCount ?? commit.files.length } : forOutput(commit));
      }
    }
    for (const issue of commit.issues) {
      if (scope.size && !scope.has(issue)) {
        if (!outOfScope.has(issue)) outOfScope.set(issue, []);
        const hashes = outOfScope.get(issue);
        if (outOfScopeCounts) outOfScopeCounts[issue] = (outOfScopeCounts[issue] ?? 0) + 1;
        if (contextLimit === undefined || hashes.length < contextLimit) hashes.push(commit.hash);
      } else {
        group(issue).push(forOutput(commit));
      }
    }
  }
  for (const issue of wanted) group(issue);
  const formatGroup = args.overview ? issueOverview : issueDetail;
  const issues = Object.create(null);
  let previous;
  let report;
  for (const [key, commits] of groups) {
    // Co-labeled issues often have exactly the same ordered history.
    // With patches, per-group file rows can carry distinct duplicate/budget markers.
    const same = !usedForDiff && previous && commits.length === previous.length &&
      commits[0] === previous[0] && commits.at(-1) === previous.at(-1) &&
      commits.every((commit, i) => commit === previous[i]);
    if (!same) report = formatGroup(commits);
    issues[key] = report;
    previous = commits;
  }
  const output = { repo, mode: range.mode, spec: range.spec, merge_commits: range.merges, ...(args.overview && { overview: true }), issues,
    unlabeled, out_of_scope_issues: Object.fromEntries(outOfScope),
    summary: { issue_count: groups.size, commit_count: range.commits.length, unlabeled_count: unlabeledCount } };
  if (outOfScopeCounts) {
    output.context_limit = contextLimit;
    output.out_of_scope_counts = outOfScopeCounts;
  }
  if (selected) output.diff_paths = [...selected];
  if (args['with-diff']) output.diff_budget = addDiffs(repo, [...groups.values(), unlabeled], limits, selected);
  return output;
}

function integer(raw, name, fallback) {
  if (raw === undefined) return fallback;
  if (!/^[-+]?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('--' + name + ' 必須為整數');
  return Number(raw);
}

try {
  const { values: args } = parseArgs({ options });
  if (args.help) {
    console.log('node collect_issue_changes.mjs [--repo DIR] --range REV|--issues IDS|--commits REFS [--scoped-file-stats] [--max-commits N] [--overview [--context-limit N] | --with-diff [--diff-path PATH]...] [--max-diff-lines N] [--max-total-diff-lines N] [--max-total-diff-chars N] [--pretty]\n--context-limit 限制未標號提交與各範圍外單號的提交範例數，保留實際筆數。');
  } else {
    if (args.overview && args['with-diff']) throw new Error('--overview 與 --with-diff 請擇一使用');
    if (args['diff-path'] && !args['with-diff']) throw new Error('--diff-path 需要 --with-diff');
    const contextLimit = integer(args['context-limit'], 'context-limit');
    if (contextLimit !== undefined && (!args.overview || contextLimit < 0)) throw new Error('--context-limit 需要 --overview 與非負整數');
    const repo = args.repo ?? '.';
    const wanted = csv(args.issues).map((id) => id.replace(/^#+/, ''));
    if (args['scoped-file-stats'] && (!args.range || !wanted.length || args.commits)) {
      throw new Error('--scoped-file-stats 需要同時指定 --range 與 --issues');
    }
    const limits = { lines: integer(args['max-diff-lines'], 'max-diff-lines', 400),
      totalLines: integer(args['max-total-diff-lines'], 'max-total-diff-lines', 1200),
      totalChars: integer(args['max-total-diff-chars'], 'max-total-diff-chars', 48000) };
    if (Math.min(...Object.values(limits)) < 1) throw new Error('diff 行數上限必須大於 0');
    const range = await resolve(repo, args, wanted, integer(args['max-commits'], 'max-commits'));
    console.log(JSON.stringify(collect(repo, args, wanted, range, limits, contextLimit), null, args.pretty ? 2 : undefined));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
