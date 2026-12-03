#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const help = '用法：node collect_changes.mjs [--repo .] (--range main..HEAD | --issues 4590,4432) [--pretty] [--summary | --limit-per-field N] [--fields commits,sql,config,code,doc,build]\n--limit-per-field 限制每單各欄位的範例筆數，item_counts 保留完整筆數。--summary 只回傳各單的提交數與各類異動檔案筆數。可同時指定 --range 與 --issues。省略範圍時從目前 HEAD 的歷史搜尋單號。';
const rules = [
  ['sql', /\.sql$/i],
  ['config', /appsettings[^/\\]*\.json$|web\.config$|environments[/\\][^/\\]+\.ts$|(^|[/\\])\.env|nginx[^/\\]*\.conf$|[/\\]Dockerfile$|docker-compose[^/\\]*\.ya?ml$/i],
  ['doc', /\.md$|^(docs|openspec|說明文件)[/\\]|[/\\]docs[/\\]/i],
  ['build', /package(-lock)?\.json$|\.csproj$|\.sln$|angular\.json$|tsconfig[^/\\]*\.json$/i],
];
// The same path often appears across a release's commits. Keep reuse bounded.
const categories = new Map();
const fileFields = ['sql', 'config', 'code', 'doc', 'build'];
function fileEntry(path, status, fields) {
  let item = categories.get(path);
  if (item && fields && !fields.has(item.bucket)) return;
  if (item?.status === status) return item;
  const bucket = item?.bucket ?? rules.find(([, rule]) => rule.test(path))?.[0] ?? 'code';
  const selected = !fields || fields.has(bucket);
  item = selected ? { bucket, status, text: status + ' ' + path } : { bucket };
  if (path.length <= 2048 && status.length <= 32) {
    if (categories.size >= 4096 && !categories.has(path)) categories.clear();
    categories.set(path, item);
  }
  return selected ? item : undefined;
}

const numericOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// Read one commit at a time, so a large diff cannot hit a child-process output buffer limit.
async function readLog(repo, range, ids, selectIssues, consume, { ranks, tentative = false, fields } = {}) {
  const format = '--pretty=format:\x02%H\x01%s\x01%an\x01%ad' + (ranks ? '%x00%B%x00' : '');
  const lengths = ranks && [...new Set(Array.from(ranks.keys(), id => id.length))].sort();
  const args = ['log', '--no-merges', fields?.size === 0 ? '--no-patch' : '--name-status', '--date=short', format];
  for (const id of ids) if (id) args.push('--grep', '#' + id);
  if (range) args.push('--end-of-options', range);
  const child = spawn('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', tentative ? 'pipe' : 'inherit'], windowsHide: true });
  let retry = false;
  child.stderr?.on('data', () => { retry = true; }); // Replay the original command for its exact diagnostics.
  const outcome = new Promise(resolve => {
    child.once('error', resolve);
    child.once('close', code => resolve(code));
  });
  let commit;
  let inMessage = false;
  let recipients;
  function beginCommit() {
    // A ranked commit's recipient bucket is known after its complete message.
    return recipients ??= consume(commit);
  }
  function readMessage(line) {
    const end = line.indexOf('\0');
    inMessage = end === -1;
    const body = inMessage ? line : line.slice(0, end);
    if (commit.rank !== 0) {
      for (const match of body.matchAll(/#([0-9]{3,6})/g)) {
        // Git grep also finds #123 in #12345.
        for (const length of lengths) {
          if (length > match[1].length) break;
          const rank = ranks.get(length === match[1].length ? match[1] : match[1].slice(0, length));
          if (rank !== undefined && rank < commit.rank) commit.rank = rank;
        }
        if (commit.rank === 0) break;
      }
    }
    if (!inMessage && (end !== line.length - 1 || !Number.isFinite(commit.rank))) retry = true;
  }
  function readLine(line) {
    if (retry) return;
    if (inMessage) {
      readMessage(line);
    } else if (line.startsWith('\x02')) {
      if (commit) beginCommit();
      recipients = undefined;
      const start = ranks ? line.indexOf('\0') : line.length;
      const [sha, subject, , date] = line.slice(1, start).split('\x01');
      commit = date === undefined ? undefined : { sha: sha.slice(0, 8), fullHash: sha, subject, date, issues: selectIssues(subject) };
      if (ranks) {
        if (start < 0 || !commit) { retry = true; return; }
        commit.rank = Infinity;
        readMessage(line.slice(start + 1));
      }
    } else if (commit?.issues.length) {
      const targets = beginCommit();
      if (!targets.length) return;
      const row = line.trim();
      const tab = row.indexOf('\t');
      if (tab < 0) return;
      const path = row.slice(row.lastIndexOf('\t') + 1);
      const entry = fileEntry(path, row.slice(0, tab), fields);
      if (!entry) return;
      for (const group of targets) (group[entry.bucket] ??= new Set()).add(entry.text);
    }
  }
  child.stdout.setEncoding('utf8');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // Git can emit one line per changed file. Consume each batch of lines as the pipe delivers it.
  await new Promise((resolve, reject) => {
    lines.once('close', resolve);
    lines.once('error', reject);
    lines.on('line', line => {
      try { readLine(line); }
      catch (error) {
        retry = true;
        reject(error);
        lines.close();
        child.kill();
      }
    });
  });
  const result = await outcome;
  if (tentative && (result !== 0 || retry || inMessage)) return false;
  if (result instanceof Error) throw result;
  if (result !== 0) throw new Error('git 指令失敗：git ' + args.join(' '));
  if (commit) beginCommit();
  return true;
}

async function readRankedHistory(repo, ids, groups, selectIssues, add, fields, countsOnly, limit, priorHashes) {
  const seen = new Set();
  let collision = false;
  function fresh({ sha, fullHash }) {
    if (seen.has(sha)) collision = true;
    seen.add(sha);
    if (!priorHashes) return true;
    const prior = priorHashes.get(sha);
    if (prior === undefined) { priorHashes.set(sha, fullHash); return true; }
    if (prior !== fullHash) collision = true;
    return false;
  }
  // Counts are commutative. When numeric issue ordering has no ties, neither
  // message ranks nor intermediate buckets can affect the serialized result.
  if (countsOnly) {
    const ok = await readLog(repo, null, ids, selectIssues, commit => {
      return fresh(commit) ? add(commit) : [];
    }, { tentative: true, fields });
    if (ok && !collision) return true;
    groups.clear();
    return false;
  }
  // Git returns matching commits in history order. The original queries visit
  // each ID in lexical order, including hits in the body or a longer number.
  const ranks = new Map(ids.map((id, index) => [id, index]));
  const buckets = [];
  const ok = await readLog(repo, null, ids, selectIssues, commit => {
    return fresh(commit) ? add(commit, buckets[commit.rank] ??= new Map()) : [];
  }, { ranks, tentative: true, fields });
  // The original deduplicates on eight hex digits after ordering by query.
  if (!ok || collision) return false;
  for (const bucket of buckets) {
    if (!bucket) continue;
    for (const [id, part] of bucket) {
      const group = groups.get(id);
      if (!group) {
        groups.set(id, part);
        continue;
      }
      if (group.commits) for (const commit of part.commits) {
        if (group.commits.length === limit) break;
        group.commits.push(commit);
      }
      if ('commit_count' in group) group.commit_count += part.commit_count;
      for (const field of fields ?? fileFields) {
        if (!group[field]) group[field] = part[field];
        else if (part[field]) for (const file of part[field]) group[field].add(file);
      }
    }
  }
  return true;
}

async function main() {
  const { values: opts } = parseArgs({ options: {
    repo: { type: 'string', default: '.' }, range: { type: 'string' }, issues: { type: 'string' },
    fields: { type: 'string' }, 'limit-per-field': { type: 'string' }, summary: { type: 'boolean' }, pretty: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (opts.help) { console.log(help); return; }
  const wanted = new Set((opts.issues ?? '').split(',').map(s => s.trim()).filter(Boolean).map(s => s.replace(/^#+/, '')));
  if (!opts.range && !wanted.size) throw new Error('請至少提供 --range 或 --issues 其中之一。');
  const rawLimit = opts['limit-per-field'];
  const limit = rawLimit === undefined ? Infinity : Number(rawLimit);
  if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || opts.summary)) {
    throw new Error('--limit-per-field 需要非負整數，且不能與 --summary 併用');
  }

  const selected = opts.fields === undefined ? null : new Set(opts.fields.split(',').map(field => field.trim()));
  if (selected && [...selected].some(field => field !== 'commits' && !fileFields.includes(field))) {
    throw new Error('--fields 可選 commits,sql,config,code,doc,build');
  }
  const includeCommits = !selected || selected.has('commits');
  const fields = selected ? new Set(fileFields.filter(field => selected.has(field))) : null;
  const groups = new Map();
  function selectIssues(subject) {
    const selected = [];
    let labeled = false;
    if (subject.includes('#')) {
      for (const [, id] of subject.matchAll(/#(\p{Decimal_Number}{3,6})/gu)) {
        if (id === '0000') continue;
        labeled = true;
        if (!wanted.size || wanted.has(id)) selected.push(id);
      }
    }
    if (!labeled && (!wanted.size || wanted.has('未標號'))) selected.push('未標號');
    return selected;
  }
  function add(commit, target = groups) {
    const recipients = [];
    const seen = commit.issues.length > 1 ? new Set() : null;
    let label;
    for (const issue of commit.issues) {
      let group = target.get(issue);
      if (!group) {
        group = { issue };
        if (includeCommits) {
          if (opts.summary || rawLimit !== undefined) group.commit_count = 0;
          if (!opts.summary) group.commits = [];
        }
        for (const field of fields ?? fileFields) group[field] = null;
        target.set(issue, group);
      }
      // Repeated labels count as repeated commits in the original report.
      // Their file sets need just one insertion per group.
      if (includeCommits) {
        if (opts.summary || rawLimit !== undefined) group.commit_count++;
        if (group.commits && group.commits.length < limit) group.commits.push(label ??= commit.sha + ' ' + commit.date + ' ' + commit.subject);
      }
      if (!seen?.has(issue)) {
        seen?.add(issue);
        recipients.push(group);
      }
    }
    return recipients;
  }
  const ids = [...wanted].sort();
  // Leave ample room for Git's fixed arguments and Windows argument quoting.
  const numeric = ids.length > 0 && ids.every(id => /^[0-9]{3,6}$/.test(id));
  const room = 16000 - opts.repo.length - (opts.range?.length ?? 0);
  const literal = numeric && ids.reduce((size, id) => size + 10 + id.length, 0) < room;
  async function readNumericHistory() {
    if (!numeric || ids.length < 2 || room < 20) return false;
    const countsOnly = opts.summary && new Set(ids.map(Number)).size === ids.length;
    const prior = literal ? null : new Map();
    for (let start = 0; start < ids.length;) {
      let end = start, size = 0;
      while (end < ids.length && size + ids[end].length + 10 < room) size += ids[end++].length + 10;
      const batch = literal ? ids : ids.slice(start, end);
      if (!await readRankedHistory(opts.repo, batch, groups, selectIssues, add, fields, countsOnly, limit, prior)) return false;
      start = end;
    }
    return true;
  }
  if (opts.range) {
    if (!literal || !await readLog(opts.repo, opts.range, ids, selectIssues, add, { tentative: true, fields })) {
      groups.clear();
      await readLog(opts.repo, opts.range, [], selectIssues, add, { fields });
    }
  } else if (!await readNumericHistory()) {
    groups.clear();
    const seen = new Set();
    for (const issue of ids) {
      await readLog(opts.repo, null, [issue], selectIssues, commit => {
        if (seen.has(commit.sha)) return [];
        seen.add(commit.sha);
        return add(commit);
      }, { fields });
    }
  }
  const issues = [...groups.values()].sort((a, b) =>
    Number(a.issue === '未標號') - Number(b.issue === '未標號') || numericOrder.compare(a.issue, b.issue));
  const output = { repo: opts.repo, range: opts.range ?? null, issue_count: issues.length, issues };
  if (selected) output.selected_fields = [...selected];
  if (opts.summary) {
    output.summary = true;
    output.issues = issues.map(group => ({ issue: group.issue, ...(includeCommits && {commit_count: group.commit_count}),
      ...((!fields || fields.size) && {file_counts: Object.fromEntries(Array.from(fields ?? fileFields, field => [field, group[field]?.size ?? 0]))}) }));
  } else {
    if (rawLimit !== undefined) output.limit_per_field = limit;
    for (const group of issues) {
      if (rawLimit !== undefined) {
        group.item_counts = includeCommits ? { commits: group.commit_count } : {};
        delete group.commit_count;
      }
      for (const field of fields ?? fileFields) {
        const values = group[field];
        if (rawLimit !== undefined) group.item_counts[field] = values?.size ?? 0;
        if (!values) group[field] = [];
        else if (values.size <= limit) group[field] = [...values];
        else {
          group[field] = [];
          for (const value of values) {
            if (group[field].length === limit) break;
            group[field].push(value);
          }
        }
      }
    }
  }
  console.log(JSON.stringify(output, null, opts.pretty ? 1 : undefined));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
