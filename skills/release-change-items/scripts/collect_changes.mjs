#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const help = '用法：node collect_changes.mjs [--repo .] (--range main..HEAD | --issues 4590,4432) [--pretty] [--summary]\n--summary 只回傳各單的提交數與各類異動檔案筆數。可同時指定 --range 與 --issues。省略範圍時從目前 HEAD 的歷史搜尋單號。';
const rules = [
  ['sql', /\.sql$/i],
  ['config', /appsettings[^/\\]*\.json$|web\.config$|environments[/\\][^/\\]+\.ts$|(^|[/\\])\.env|nginx[^/\\]*\.conf$|[/\\]Dockerfile$|docker-compose[^/\\]*\.ya?ml$/i],
  ['doc', /\.md$|^(docs|openspec|說明文件)[/\\]|[/\\]docs[/\\]/i],
  ['build', /package(-lock)?\.json$|\.csproj$|\.sln$|angular\.json$|tsconfig[^/\\]*\.json$/i],
];
// The same path often appears across a release's commits. Keep reuse bounded.
const categories = new Map();
function fileEntry(path, status) {
  let item = categories.get(path);
  if (item?.status === status) return item;
  const bucket = item?.bucket ?? rules.find(([, rule]) => rule.test(path))?.[0] ?? 'code';
  item = { bucket, status, text: status + ' ' + path };
  if (path.length <= 2048 && status.length <= 32) {
    if (categories.size >= 4096 && !categories.has(path)) categories.clear();
    categories.set(path, item);
  }
  return item;
}

const numericOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// Read one commit at a time, so a large diff cannot hit a child-process output buffer limit.
async function readLog(repo, range, ids, selectIssues, consume, { ranks, tentative = false } = {}) {
  const format = '--pretty=format:\x02%H\x01%s\x01%an\x01%ad' + (ranks ? '%x00%B%x00' : '');
  const lengths = ranks && [...new Set(Array.from(ranks.keys(), id => id.length))].sort();
  const args = ['log', '--no-merges', '--name-status', '--date=short', format];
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
      commit = date === undefined ? undefined : { sha: sha.slice(0, 8), subject, date, issues: selectIssues(subject) };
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
      const entry = fileEntry(path, row.slice(0, tab));
      for (const group of targets) group[entry.bucket].add(entry.text);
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

async function readRankedHistory(repo, ids, groups, selectIssues, add) {
  // Git returns matching commits in history order. The original queries visit
  // each ID in lexical order, including hits in the body or a longer number.
  const ranks = new Map(ids.map((id, index) => [id, index]));
  const buckets = [];
  const seen = new Set();
  let collision = false;
  const ok = await readLog(repo, null, ids, selectIssues, commit => {
    if (seen.has(commit.sha)) collision = true;
    seen.add(commit.sha);
    return add(commit, buckets[commit.rank] ??= new Map());
  }, { ranks, tentative: true });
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
      if (group.commits) for (const commit of part.commits) group.commits.push(commit);
      else group.commit_count += part.commit_count;
      for (const field of ['sql', 'config', 'code', 'doc', 'build']) {
        for (const file of part[field]) group[field].add(file);
      }
    }
  }
  return true;
}

async function main() {
  const { values: opts } = parseArgs({ options: {
    repo: { type: 'string', default: '.' }, range: { type: 'string' }, issues: { type: 'string' },
    summary: { type: 'boolean' }, pretty: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (opts.help) { console.log(help); return; }
  const wanted = new Set((opts.issues ?? '').split(',').map(s => s.trim()).filter(Boolean).map(s => s.replace(/^#+/, '')));
  if (!opts.range && !wanted.size) throw new Error('請至少提供 --range 或 --issues 其中之一。');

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
    const label = !opts.summary && commit.issues.length ? commit.sha + ' ' + commit.date + ' ' + commit.subject : '';
    for (const issue of commit.issues) {
      let group = target.get(issue);
      if (!group) {
        group = { issue, ...(opts.summary ? {commit_count: 0} : {commits: []}),
          sql: new Set(), config: new Set(), code: new Set(), doc: new Set(), build: new Set() };
        target.set(issue, group);
      }
      // Repeated labels count as repeated commits in the original report.
      // Their file sets need just one insertion per group.
      if (opts.summary) group.commit_count++;
      else group.commits.push(label);
      if (!seen?.has(issue)) {
        seen?.add(issue);
        recipients.push(group);
      }
    }
    return recipients;
  }
  const ids = [...wanted].sort();
  // Leave ample room for Git's fixed arguments and Windows argument quoting.
  const literal = ids.length > 0 && ids.every(id => /^[0-9]{3,6}$/.test(id)) &&
    ids.reduce((size, id) => size + 10 + id.length, opts.repo.length + (opts.range?.length ?? 0)) < 16000;
  if (opts.range) {
    if (!literal || !await readLog(opts.repo, opts.range, ids, selectIssues, add, { tentative: true })) {
      groups.clear();
      await readLog(opts.repo, opts.range, [], selectIssues, add);
    }
  } else if (!literal || ids.length === 1 || !await readRankedHistory(opts.repo, ids, groups, selectIssues, add)) {
    const seen = new Set();
    for (const issue of ids) {
      await readLog(opts.repo, null, [issue], selectIssues, commit => {
        if (seen.has(commit.sha)) return [];
        seen.add(commit.sha);
        return add(commit);
      });
    }
  }
  const issues = [...groups.values()].sort((a, b) =>
    Number(a.issue === '未標號') - Number(b.issue === '未標號') || numericOrder.compare(a.issue, b.issue));
  const output = { repo: opts.repo, range: opts.range ?? null, issue_count: issues.length, issues };
  const fields = ['sql', 'config', 'code', 'doc', 'build'];
  if (opts.summary) {
    output.summary = true;
    output.issues = issues.map(group => ({ issue: group.issue, commit_count: group.commit_count,
      file_counts: Object.fromEntries(fields.map(field => [field, group[field].size])) }));
  } else {
    for (const group of issues) for (const field of fields) group[field] = [...group[field]];
  }
  console.log(JSON.stringify(output, null, opts.pretty ? 1 : undefined));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
