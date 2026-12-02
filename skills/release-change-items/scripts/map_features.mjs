#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { parseArgs } from 'node:util';

const help = '用法：node map_features.mjs [--repo 目錄] [--files 路徑 ...] [--files-from changes.json | -] [--list-all] [--compact]';
const skip = new Set(['node_modules', 'dist', '.git', 'bin', 'obj', '.angular']);
const routingFile = /(routing\.module\.ts|(^|[/\\])routes\.ts)$/i;
const normalize = path => path.replaceAll('\\', '/').replace(/^[./]+/, '');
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
    const resolved = new Map();
    function directoryOf(spec) {
      if (!resolved.has(spec)) resolved.set(spec, normalize(relative(repo, join(base, dirname(spec)))));
      return resolved.get(spec);
    }
    const components = new Map();
    for (const [, names, spec] of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
      for (const name of names.split(',').map(s => s.trim())) {
        if (name.endsWith('Component')) components.set(name, spec);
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
    for (const [, prefix, spec] of text.matchAll(/path\s*:\s*['"]([^'"]*)['"][^}]*?import\(\s*['"]([^'"]+)['"]/g)) {
      prefixes.set(directoryOf(spec), prefix);
    }
  }
  const index = new Map();
  for (const [dir, routes] of byDir) {
    // Only the component directory and its ancestors can own its lazy route.
    let parent = dir;
    let prefix = prefixes.get(parent);
    while (prefix === undefined) {
      const slash = parent.lastIndexOf('/');
      if (slash < 0) break;
      parent = parent.slice(0, slash);
      prefix = prefixes.get(parent);
    }
    index.set(dir, sortPaths([...routes].map(route => prefix ? ('/' + prefix + '/' + route).replaceAll('//', '/') : '/' + route)));
  }
  return index;
}

function mapFiles(index, paths, compact) {
  const containers = new Set();
  for (const dir of index.keys()) {
    for (let parent = posix.dirname(dir); parent !== '.'; parent = posix.dirname(parent)) {
      if (index.has(parent)) containers.add(parent);
    }
  }
  const groups = new Map(), missing = new Set();
  const filesKey = compact ? 'relative_files' : 'files';
  const owners = new Map();
  function routeDirectory(dir) {
    if (dir === '.' || index.has(dir)) return dir;
    let parent = owners.get(dir);
    if (parent !== undefined) return parent;
    parent = posix.dirname(dir);
    while (parent !== '.' && (!index.has(parent) || containers.has(parent))) parent = posix.dirname(parent);
    // A release may contain thousands of directories that are only visited once.
    if (owners.size >= 4096) owners.clear();
    owners.set(dir, parent);
    return parent;
  }
  for (const raw of paths) {
    const path = normalize(raw), probe = index.size ? routeDirectory(posix.dirname(path)) : '.';
    if (probe === '.') { missing.add(path); continue; }
    if (!groups.has(probe)) groups.set(probe, { app: path.split('/')[0], dir: probe, routes: index.get(probe), [filesKey]: [] });
    groups.get(probe)[filesKey].push(compact ? path.slice(probe.length + 1) : path);
  }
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
    unmapped: sortPaths([...missing]),
  };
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
    'list-all': { type: 'boolean' }, compact: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (opts.help) { console.log(help); return; }
  const indent = opts.compact ? 0 : 1;
  if (opts['list-all']) {
    const index = buildIndex(opts.repo);
    const route_count = [...index.values()].reduce((sum, routes) => sum + routes.length, 0);
    console.log(JSON.stringify({ route_count, index: Object.fromEntries(index) }, null, indent));
    return;
  }
  if (opts['files-from']) {
    const input = readFileSync(opts['files-from'] === '-' ? 0 : opts['files-from'], 'utf8');
    for (const issue of JSON.parse(input).issues ?? []) {
      for (const bucket of ['code', 'config', 'sql', 'build']) {
        for (const record of issue[bucket] ?? []) files.push(record.slice(record.indexOf(' ') + 1));
      }
    }
  }
  if (!files.length) throw new Error('請提供 --files 或 --files-from，或改用 --list-all。');
  // mapFiles reports paths whose parent is "." as unmapped without consulting routes.
  const needsRoutes = files.some(file => posix.dirname(normalize(file)) !== '.');
  const index = needsRoutes ? buildIndex(opts.repo) : new Map();
  console.log(JSON.stringify({ repo: opts.repo, ...mapFiles(index, files, opts.compact) }, null, indent));
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
