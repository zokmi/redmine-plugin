#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { parseArgs } from 'node:util';

const help = '用法：node map_features.mjs [--repo 目錄] [--files 路徑 ...] [--files-from changes.json | -] [--list-all | --summary | --mapped-limit N] [--index-from index.json] [--unmapped-limit N] [--compact]\n--mapped-limit 限制每個路由的檔案範例數，file_count 保留含重複檔名的原始總數。';
const skip = new Set(['node_modules', 'dist', '.git', 'bin', 'obj', '.angular']);
const routingFile = /(routing\.module\.ts|(^|[/\\])routes\.ts)$/i;
function normalize(path) {
  if (path.includes('\\')) path = path.replaceAll('\\', '/');
  return path.startsWith('.') || path.startsWith('/') ? path.replace(/^[./]+/, '') : path;
}
// UTF-8 byte order gives the same Unicode code point ordering as Python's sorted().

function sortPaths(paths) {
  // UTF-16 and UTF-8 order agree throughout the BMP except for surrogate units.
  if (!paths.some(path => /[\ud800-\udfff]/.test(path))) return paths.sort();
  const keys = paths.map(path => ({ path, bytes: Buffer.from(path) }));
  keys.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
  return keys.map(entry => entry.path);
}

function* routingFiles(directory) {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
  const children = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) children.push(join(directory, entry.name));
    } else if (routingFile.test(entry.name)) yield join(directory, entry.name);
  }
  for (const child of children) yield* routingFiles(child);
}

function buildIndex(repo) {
  const byDir = new Map(), prefixes = new Map();
  for (const file of routingFiles(repo)) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const base = dirname(file);
    const resolved = new Map(), folders = new Map();
    function directoryOf(spec) {
      let dir = resolved.get(spec);
      if (dir === undefined) {
        const folder = dirname(spec);
        dir = folders.get(folder);
        if (dir === undefined) {
          dir = normalize(relative(repo, join(base, folder)));
          folders.set(folder, dir);
        }
        resolved.set(spec, dir);
      }
      return dir;
    }
    if (text.includes('component')) {
      const components = new Map();
      for (const [, names, spec] of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
        if (!names.includes(',')) {
          const name = names.trim();
          if (name.endsWith('Component')) components.set(name, spec);
        } else {
          for (const raw of names.split(',')) {
            const name = raw.trim();
            if (name.endsWith('Component')) components.set(name, spec);
          }
        }
      }
      for (const [, route, component] of text.matchAll(/path\s*:\s*['"]([^'"]*)['"]\s*,\s*component\s*:\s*([\p{L}\p{N}_]+)/gu)) {
        const spec = components.get(component);
        if (!spec) continue;
        const dir = directoryOf(spec);
        if (!dir) continue;
        if (!byDir.has(dir)) byDir.set(dir, new Set());
        byDir.get(dir).add(route || '(預設頁)');
      }
    }
    if (text.includes('import(')) {
      for (const [, prefix, spec] of text.matchAll(/path\s*:\s*['"]([^'"]*)['"][^}]*?import\(\s*['"]([^'"]+)['"]/g)) {
        prefixes.set(directoryOf(spec), prefix);
      }
    }
  }
  function routesFor(dir) {
    let prefix = '';
    if (prefixes.size) {
      // All declarations have been read. Cache empty and inherited prefixes alike.
      const visited = [];
      let parent = dir;
      while (!prefixes.has(parent)) {
        visited.push(parent);
        const slash = parent.lastIndexOf('/');
        if (slash < 0) break;
        parent = parent.slice(0, slash);
      }
      prefix = prefixes.get(parent) ?? '';
      for (const path of visited) prefixes.set(path, prefix);
    }
    return sortPaths(Array.from(byDir.get(dir), route => prefix ? ('/' + prefix + '/' + route).replaceAll('//', '/') : '/' + route));
  }
  return { byDir, routesFor };
}

function savedIndex(source) {
  const { index } = JSON.parse(readFileSync(source === '-' ? 0 : source, 'utf8'));
  if (!index || Array.isArray(index) || typeof index !== 'object') throw new Error('--index-from 需要 --list-all 的 index 物件');
  const dirs = Object.keys(index);
  for (const dir of dirs) {
    const routes = index[dir];
    if (!Array.isArray(routes) || !routes.every(route => typeof route === 'string')) throw new Error('--index-from 路由必須是字串陣列');
  }
  // A saved JSON object is already a directory lookup; avoid a second table.
  return { byDir: { size: dirs.length, has: dir => Object.hasOwn(index, dir), keys: () => dirs }, routesFor: dir => index[dir] };
}

function unicodeOrder(a, b) {
  // UTF-8 sorts by scalar value; Buffer.from replaces lone surrogates with U+FFFD.
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    let left = a.codePointAt(i), right = b.codePointAt(j);
    i += left > 0xffff ? 2 : 1;
    j += right > 0xffff ? 2 : 1;
    if (left >= 0xd800 && left <= 0xdfff) left = 0xfffd;
    if (right >= 0xd800 && right <= 0xdfff) right = 0xfffd;
    if (left !== right) return left - right;
  }
  return (a.length - i) - (b.length - j);
}

function unmappedPaths(missing, limit) {
  if (limit === undefined || limit >= missing.size) return sortPaths([...missing]);
  if (limit === 0) return [];
  // Equal UTF-8 keys keep insertion order, including distinct lone surrogates.
  if (limit <= 32 && missing.size > 8 * limit) {
    const smallest = [];
    let wide = false;
    for (const path of missing) {
      wide ||= /[\ud800-\udfff]/.test(path);
      const last = smallest[limit - 1];
      if (smallest.length === limit && (wide ? unicodeOrder(path, last) >= 0 : path >= last)) continue;
      let at = smallest.length;
      while (at && (wide ? unicodeOrder(path, smallest[at - 1]) < 0 : path < smallest[at - 1])) at--;
      smallest.splice(at, 0, path);
      if (smallest.length > limit) smallest.pop();
    }
    return smallest;
  }
  return sortPaths([...missing]).slice(0, limit);
}

function mapFiles(paths, loadIndex, compact, summary, unmappedLimit, mappedLimit) {
  // A file directly in a route directory needs no ancestor index. Build it
  // only for indirect queries and stop once another route has visited a parent.
  let catalogue, containers;
  function containerDirs() {
    const parents = new Set();
    for (const dir of catalogue.byDir.keys()) {
      for (let parent = posix.dirname(dir); parent !== '.' && !parents.has(parent); parent = posix.dirname(parent)) {
        parents.add(parent);
      }
    }
    return parents;
  }
  const groups = new Map(), missing = new Set();
  const filesKey = compact ? 'relative_files' : 'files';
  const owners = new Map();
  function routeDirectory(dir) {
    const index = catalogue.byDir;
    if (dir === '.' || index.has(dir)) return dir;
    const known = owners.get(dir);
    if (known !== undefined) return known;
    const visited = [dir];
    let parent = posix.dirname(dir);
    while (parent !== '.' && (!index.has(parent) || (containers ??= containerDirs()).has(parent))) {
      const owner = owners.get(parent);
      if (owner !== undefined) { parent = owner; break; }
      visited.push(parent);
      parent = posix.dirname(parent);
    }
    if (owners.size + visited.length > 4096) owners.clear();
    for (let i = 0; i < Math.min(4096, visited.length); i++) owners.set(visited[i], parent);
    return parent;
  }
  let inputCount = 0;
  for (const raw of paths) {
    inputCount++;
    const path = normalize(raw);
    const dir = catalogue?.byDir.size === 0 || !path.includes('/') ? '.' : posix.dirname(path);
    if (dir !== '.') catalogue ??= loadIndex();
    const probe = dir !== '.' && catalogue.byDir.size ? routeDirectory(dir) : '.';
    if (probe === '.') { missing.add(path); continue; }
    let group = groups.get(probe);
    if (!group) {
      group = { app: path.slice(0, path.indexOf('/')), dir: probe, routes: catalogue.routesFor(probe) };
      if (summary || mappedLimit !== undefined) group.file_count = 0;
      if (!summary) group[filesKey] = [];
      groups.set(probe, group);
    }
    if (summary || mappedLimit !== undefined) group.file_count++;
    if (!summary && (mappedLimit === undefined || group.file_count <= mappedLimit)) {
      group[filesKey].push(compact ? path.slice(probe.length + 1) : path);
    }
  }
  if (!inputCount) throw new Error('請提供 --files 或 --files-from，或改用 --list-all。');
  // Explicit indexes are validated even when all requested files are at the root.
  if (!catalogue) loadIndex(true);
  const routes = [...groups.values()];
  // Both fields participate in the ordering. Memoize non-BMP sort keys once
  // per string, including app names shared by many groups.
  const wide = routes.some(group => /[\ud800-\udfff]/.test(group.app) || /[\ud800-\udfff]/.test(group.dir));
  const keys = new Map();
  function key(value) {
    if (!keys.has(value)) keys.set(value, Buffer.from(value));
    return keys.get(value);
  }
  function compare(a, b) {
    if (a === b) return 0;
    return wide ? Buffer.compare(key(a), key(b)) : a < b ? -1 : 1;
  }
  return {
    routes: routes.sort((a, b) => compare(a.app, b.app) || compare(a.dir, b.dir)),
    unmapped: unmappedPaths(missing, unmappedLimit),
    ...(unmappedLimit !== undefined && { unmapped_count: missing.size }),
  };
}

const mappedFields = ['code', 'config', 'sql', 'build'];

function sourceIssues(report) {
  const issues = report.issues ?? [];
  if (report.next_offset != null || report.offset > 0 || report.issue_count > issues.length) {
    throw new Error('--files-from 需要指定範圍的全部單號，請使用未分頁的版更 JSON');
  }
  if (report.limit_per_field !== undefined) {
    for (const issue of issues) {
      for (const field of mappedFields) {
        const count = issue.item_counts?.[field];
        const rows = issue[field];
        // An explicitly projected-out field has neither a list nor a count.
        if (count === undefined && rows === undefined) continue;
        if (!Array.isArray(rows) || count !== rows.length) {
          throw new Error('--files-from 的 ' + field + ' 缺少完整檔名，請使用未截斷的版更 JSON');
        }
      }
    }
  }
  return issues;
}

function* inputFiles(files, issues) {
  yield* files;
  for (const issue of issues) {
    for (const bucket of mappedFields) {
      for (const record of issue[bucket] ?? []) yield record.slice(record.indexOf(' ') + 1);
    }
  }
}

function limitOption(opts, name) {
  const raw = opts[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) throw new Error('--' + name + ' 需要非負整數');
  return value;
}

function main() {
  // --files accepts zero or more paths. As with argparse, its last occurrence wins.
  const args = process.argv.slice(2), other = [];
  let files = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--files') {
      files = [];
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) files.push(args[++i]);
    } else if (args[i].startsWith('--files=')) files = [args[i].slice('--files='.length)];
    else other.push(args[i]);
  }
  const { values: opts } = parseArgs({ args: other, options: {
    repo: { type: 'string', default: '.' }, 'files-from': { type: 'string' },
    'index-from': { type: 'string' }, 'unmapped-limit': { type: 'string' }, 'mapped-limit': { type: 'string' },
    'list-all': { type: 'boolean' }, compact: { type: 'boolean' }, summary: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (opts.help) { console.log(help); return; }
  const source = opts['index-from'];
  const limit = limitOption(opts, 'unmapped-limit'), mappedLimit = limitOption(opts, 'mapped-limit');
  if (mappedLimit !== undefined && (opts.summary || opts['list-all'])) throw new Error('--mapped-limit 用於檔案映射，不能與 --summary 或 --list-all 併用');
  if (source === '-' && opts['files-from'] === '-') throw new Error('index 與 files 不能同時從標準輸入讀取');
  if (opts['list-all'] && (source !== undefined || limit !== undefined)) throw new Error('--index-from 與 --unmapped-limit 用於檔案映射');
  const indent = opts.compact ? 0 : 1;
  if (opts['list-all'] && opts.summary) throw new Error('--summary 與 --list-all 請擇一使用。');
  if (opts['list-all']) {
    const { byDir, routesFor } = buildIndex(opts.repo);
    const index = Object.create(null);
    let route_count = 0;
    for (const dir of byDir.keys()) {
      index[dir] = routesFor(dir);
      route_count += index[dir].length;
    }
    console.log(JSON.stringify({ route_count, index }, null, indent));
    return;
  }
  let issues = [], sourceScope;
  if (opts['files-from']) {
    const input = readFileSync(opts['files-from'] === '-' ? 0 : opts['files-from'], 'utf8');
    const report = JSON.parse(input);
    issues = sourceIssues(report);
    if (Object.hasOwn(report, 'selected_issues') || Object.hasOwn(report, 'source_issue_count')) {
      sourceScope = {};
      if (Object.hasOwn(report, 'selected_issues')) sourceScope.selected_issues = report.selected_issues;
      if (Object.hasOwn(report, 'source_issue_count')) sourceScope.source_issue_count = report.source_issue_count;
    }
  }
  const loadIndex = rootsOnly => source !== undefined ? savedIndex(source) : rootsOnly ? undefined : buildIndex(opts.repo);
  const mapped = mapFiles(inputFiles(files, issues), loadIndex, opts.compact, opts.summary, limit, mappedLimit);
  if (sourceScope) mapped.source_scope = sourceScope;
  console.log(JSON.stringify({ repo: opts.repo, ...mapped }, null, indent));
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
