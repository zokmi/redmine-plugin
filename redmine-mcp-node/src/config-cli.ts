import { readFile } from 'node:fs/promises';
import { parse } from '@ltd/j-toml';
import { configPath, ConfigError } from './config.js';

export async function showConfig(env: NodeJS.ProcessEnv): Promise<void> {
  const path = await configPath(env);
  let raw: Record<string, unknown>;
  try {
    const source = new TextDecoder('utf-8', {fatal: true}).decode(await readFile(path));
    raw = parse(source, {joiner: '\n', bigint: true}) as Record<string, unknown>;
  } catch { throw new ConfigError('無法讀取或解析參數檔，請確認檔案存在且為 UTF-8 TOML'); }
  const table = raw.sites;
  if (table !== undefined && (table === null || typeof table !== 'object' || Array.isArray(table))) throw new ConfigError('參數檔的 sites 必須是表格');
  if (table !== undefined && ('url' in raw || 'api_key' in raw)) throw new ConfigError('參數檔不可混用舊格式與站台表格');
  const sites = table === undefined ? (('url' in raw || 'api_key' in raw) ? {default: raw} : {}) : table as Record<string, unknown>;
  const keys = Object.values(sites).flatMap(value => value && typeof value === 'object' && typeof (value as Record<string, unknown>).api_key === 'string' ? [(value as Record<string, string>).api_key] : []).filter(Boolean);
  const safe = (value: unknown) => {
    let output = typeof value === 'string' ? value : '（未設定）';
    for (const key of keys) output = output.replaceAll(key, '****');
    return output.replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
  };
  console.log('全域設定：');
  console.log(`  max_attachment_mb = ${typeof raw.max_attachment_mb === 'bigint' || typeof raw.max_attachment_mb === 'number' ? raw.max_attachment_mb : '（未設定）'}`);
  console.log('站台：');
  for (const [name, value] of Object.entries(sites).sort(([a], [b]) => a.localeCompare(b))) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError('參數檔的站台必須是表格');
    const site = value as Record<string, unknown>;
    console.log(`  ${safe(name)}  ${safe(site.url)}  ****  ${safe(site.description)}`);
  }
}

import { isDeepStrictEqual } from 'node:util';
import { loadSettings } from './config.js';
import { createInterface } from 'node:readline/promises';

function comparable(value: any): any {
  if (Array.isArray(value)) return value.map(comparable);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, comparable(item)]));
  return value;
}
function same(a: unknown, b: unknown): boolean { return isDeepStrictEqual(comparable(a), comparable(b)); }
function parsed(text: string): Record<string, any> {
  try { return parse(text, {joiner:'\n', bigint:true}) as Record<string, any>; }
  catch { throw new ConfigError('參數檔格式錯誤，未修改'); }
}
// The source has already passed TOML parsing. Walk string delimiters only when
// a hash is present, so hashes inside quoted values never become comments.
function* statementComments(text: string): Generator<string> {
  if (!text.includes('#')) return;
  let quote: '' | 'basic' | 'literal' | 'multi-basic' | 'multi-literal' = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (!quote) {
      if (char === '#') {
        let end = text.indexOf('\n', i);
        if (end < 0) end = text.length;
        yield text.slice(i, end);
        i = end; continue;
      }
      if (char === '"' || char === "'") {
        const triple = text.slice(i, i + 3) === char.repeat(3);
        quote = char === '"' ? (triple ? 'multi-basic' : 'basic') : (triple ? 'multi-literal' : 'literal');
        if (triple) i += 2;
      }
    } else if (quote === 'basic' || quote === 'multi-basic') {
      if (char === '\\') { i++; continue; }
      if (quote === 'basic' && char === '"') quote = '';
      else if (quote === 'multi-basic' && text.slice(i, i + 3) === '"""') {
        while (text[i + 1] === '"') i++;
        quote = '';
      }
    } else if (quote === 'literal' && char === "'") quote = '';
    else if (quote === 'multi-literal' && text.slice(i, i + 3) === "'''") {
      while (text[i + 1] === "'") i++;
      quote = '';
    }
  }
}
function inlineComment(line: string): string | undefined {
  const body = line.replace(/\r?\n$/, '');
  return statementComments(body).next().value;
}

function editLines(text: string, section: string | null, changes: Record<string, string | number | null>, remove = false): string {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  // Ordinary scalars in a valid document end on their own line. Leave
  // multiline arrays, escaped strings, dotted keys, etc. to the TOML parser.
  const scalar = /^[ \t]*[\w-]+[ \t]*=[ \t]*(?:"[^"\\\r\n]*"|'[^'\r\n]*'|[+-]?\d+|true|false)[ \t]*(?:#[^\r\n]*)?\r?\n?$/;
  const spans: {start: number; end: number; header: boolean}[] = [];
  let found = section === null, start = -1, end = lines.length;
  for (let i = 0; i < lines.length;) {
    const begin = i;
    const line = lines[i++];
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = trimmed.startsWith('[');
    if (header && found) { end = begin; break; }
    if (header && /^\[sites\.([A-Za-z0-9_-]+)\]\s*(?:#.*)?$/.exec(line.trim())?.[1] === section) {
      found = true;
      start = begin;
    }
    if (!scalar.test(line)) {
      let body = line;
      for (;;) {
        try { parsed(body); break; } catch {
          if (i === lines.length) throw new ConfigError('無法安全辨識 TOML 敘述，請手動修改');
          body += lines[i++];
        }
      }
    }
    if (found) spans.push({start:begin, end:i, header});
  }
  if (!found) throw new ConfigError('找不到可安全編輯的站台區塊');
  if (remove) {
    while (end > start + 1 && (!lines[end - 1].trim() || lines[end - 1].trimStart().startsWith('#'))) end--;
    const comments: string[] = [];
    let line = start;
    for (const span of spans) {
      if (span.start < start) continue;
      if (span.start >= end) break;
      while (line < span.start) {
        if (lines[line].trimStart().startsWith('#')) comments.push(lines[line]);
        line++;
      }
      for (const comment of statementComments(lines.slice(span.start, span.end).join(''))) comments.push(comment.replace(/\r$/, '') + '\n');
      line = span.end;
    }
    return lines.slice(0, start).join('') + comments.join('') + lines.slice(end).join('');
  }
  const positions = new Map<string, number>();
  for (const item of spans) {
    if (item.header || item.start <= start || item.start >= end) continue;
    const match = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(lines[item.start]);
    if (!match || !Object.hasOwn(changes, match[1])) continue;
    if (positions.has(match[1]) || item.end !== item.start + 1) throw new ConfigError('設定鍵不明確');
    positions.set(match[1], item.start);
  }
  const additions: string[] = [];
  for (const [key, value] of Object.entries(changes)) {
    const index = positions.get(key);
    if (index !== undefined) {
      if (value === null) {
        const comment = inlineComment(lines[index]);
        if (comment) lines[index] = `${comment}\n`;
        else lines[index] = ''; // Keep original offsets valid for other keys.
      }
      else {
        const original = lines[index];
        const assignment = /^(\s*[A-Za-z0-9_-]+\s*=)\s*/.exec(original)!;
        const originalComment = inlineComment(original);
        const comment = originalComment ? ' ' + originalComment : '';
        lines[index] = `${assignment[1]} ${typeof value === 'number' ? value : JSON.stringify(value)}${comment}\n`;
      }
    } else if (value !== null) { additions.push(`${key} = ${typeof value === 'number' ? value : JSON.stringify(value)}\n`); }
  }
  lines.splice(end, 0, ...additions);
  return lines.join('');
}
async function askQuestion(label: string): Promise<string> {
  const prompt = createInterface({input:process.stdin, output:process.stdout});
  try { return (await prompt.question(label)).trim(); } finally { prompt.close(); }
}
export async function readSecret(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Promise<string> {
  if (!input.isTTY || !output.isTTY) throw new ConfigError('輸入金鑰需要互動式終端');
  output.write('新的 API 金鑰：');
  return await new Promise((resolve, reject) => {
    let value = '';
    const previous = input.isRaw;
    const finish = (error?: Error) => {
      input.off('data', onData); input.setRawMode(previous); input.pause(); output.write('\n');
      if (error) reject(error); else if (!value.trim()) reject(new ConfigError('金鑰不能留白')); else resolve(value.trim());
    };
    const onData = (bytes: Buffer) => {
      for (const char of bytes.toString('utf8')) {
        if (char === '\u0003' || char === '\u0004') { finish(new ConfigError('已取消')); return; }
        if (char === '\r' || char === '\n') { finish(); return; }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    input.setRawMode(true); input.resume(); input.on('data', onData);
  });
}
export async function editConfig(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const path = await configPath(env);
  let source: string;
  const { captureSnapshot, writePrivate } = await import('./config-write.js');
  const snapshot = captureSnapshot(path);
  if (!snapshot.exists) throw new ConfigError('無法讀取參數檔');
  try { source = new TextDecoder('utf-8', {fatal:true}).decode(snapshot.bytes); }
  catch { throw new ConfigError('無法讀取參數檔'); }
  const expected = parsed(source);
  if (expected.url !== undefined || expected.api_key !== undefined) throw new ConfigError('請先使用 setup 轉換舊格式');
  const [command, ...options] = args;
  const yes = options.includes('--yes');
  const flags = options.filter(x => x !== '--yes');
  let result: string;
  if (command === 'remove-site') {
    if (flags.length !== 1 || !expected.sites?.[flags[0]]) throw new ConfigError('找不到站台');
    result = editLines(source, flags[0], {}, true); delete expected.sites[flags[0]];
    if (!Object.keys(expected.sites).length) delete expected.sites;
  } else if (command === 'set-site') {
    const name = flags[0];
    if (!name || !expected.sites?.[name] || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw new ConfigError('找不到站台');
    const changes: Record<string, string | null> = {};
    if (flags.length === 1) {
      const url = await askQuestion('站台網址（Enter 保留）：');
      if (url) changes.url = url;
      const description = await askQuestion('站台說明（Enter 保留，輸入 - 清空）：');
      if (description) changes.description = description === '-' ? null : description;
      if (/^y(?:es)?$/i.test(await askQuestion('要換 API 金鑰嗎？ [y/N] '))) changes.api_key = await readSecret(process.stdin, process.stdout);
      if (!Object.keys(changes).length) { console.log('沒有任何變更，參數檔未修改。'); return; }
    }
    for (let i = 1; i < flags.length; i++) {
      const flag = flags[i];
      if (flag === '--key' && changes.api_key === undefined) changes.api_key = await readSecret(process.stdin, process.stdout);
      else if (flag === '--clear-description' && changes.description === undefined) changes.description = null;
      else if ((flag === '--description' || flag === '--url') && flags[i + 1] && changes[flag.slice(2)] === undefined) changes[flag.slice(2)] = flags[++i];
      else throw new ConfigError('無效的站台選項');
    }
    if (!Object.keys(changes).length) throw new ConfigError('請指定要修改的欄位');
    if (changes.url && changes.url.replace(/\/+$/, '') !== String(expected.sites[name].url).replace(/\/+$/, '') && expected.sites[name].allow_insecure_http === true) throw new ConfigError('變更網址時不可沿用 HTTP 例外');
    result = editLines(source, name, changes);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete expected.sites[name][key]; else expected.sites[name][key] = value;
    }
    if (changes.url || changes.api_key) {
      const site = (await loadSettings({}, expected)).sites.get(name)!;
      const { createTransport } = await import('./transport.js');
      const client = createTransport(site);
      try {
        const response = await client.json('GET', '/users/current.json');
        const user = (response.data as {user?: {login?: unknown}})?.user;
        if (!user || typeof user.login !== 'string' || !user.login) throw new Error();
      } catch { throw new ConfigError('站台金鑰驗證失敗，參數檔未修改'); }
      finally { client.close(); }
    }
  } else if (command === 'set-global') {
    let change: Record<string, number | null> = {};
    if (!flags.length) {
      const input = await askQuestion('max_attachment_mb（Enter 保留，輸入 - 清空）：');
      if (input === '-') change = {max_attachment_mb:null};
      else if (input) {
        if (!/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(Number(input))) throw new ConfigError('max_attachment_mb 必須是大於 0 的整數');
        change = {max_attachment_mb:Number(input)};
      } else { console.log('沒有任何變更，參數檔未修改。'); return; }
    } else {
      let specified = false, clear = false, value = 0;
      for (let i = 0; i < flags.length; i++) {
        if (flags[i] === '--clear' && flags[i + 1] === 'max_attachment_mb') { clear = true; i++; }
        else if (flags[i] === '--max-attachment-mb' && !specified && /^[1-9]\d*$/.test(flags[i + 1] ?? '') && Number.isSafeInteger(Number(flags[i + 1]))) { specified = true; value = Number(flags[++i]); }
        else throw new ConfigError('無效的全域設定選項');
      }
      if (specified && clear) throw new ConfigError('不可同時設定與清空');
      change = {max_attachment_mb:clear ? null : value};
    }
    result = editLines(source, null, change);
    if (change.max_attachment_mb === null) delete expected.max_attachment_mb; else expected.max_attachment_mb = BigInt(change.max_attachment_mb);
  } else throw new ConfigError('不支援的設定命令');
  const actual = parsed(result);
  if (!same(actual, expected)) throw new ConfigError('設定編輯結果不符，未修改');
  if (actual.sites && Object.keys(actual.sites).length) await loadSettings({}, actual);
  else if (command !== 'remove-site') throw new ConfigError('參數檔沒有站台');
  if (!yes) {
    const prompt = createInterface({input: process.stdin, output: process.stdout});
    let answer: string;
    try { answer = await prompt.question('確認寫入嗎？ [y/N] '); } finally { prompt.close(); }
    if (!/^y(?:es)?$/i.test(answer.trim())) throw new ConfigError('已取消，參數檔未修改');
  }
  writePrivate(path, result, snapshot);
  console.log('已寫入參數檔，請重新連線。');
}







export function convertLegacy(text: string): string {
  return convertLegacyDocument(text, parsed(text)).text;
}

function convertLegacyDocument(text: string, raw: Record<string, any>) {
  if (raw.sites !== undefined || (raw.url === undefined && raw.api_key === undefined)) throw new ConfigError('不是可轉換的舊格式');
  const keys = new Set(['url','api_key','description','allow_insecure_http','attachment_upload_root']);
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const keep: string[] = [], moved: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (!lines[i].trim() || lines[i].trimStart().startsWith('#')) { keep.push(lines[i++]); continue; }
    if (lines[i].trimStart().startsWith('[')) {
      // All subsequent assignments belong to tables. A prior multiline
      // assignment has already been consumed as a complete statement.
      keep.push(lines.slice(i).join(''));
      break;
    }
    let body = '', statement: Record<string, unknown> | undefined;
    while (i < lines.length) { body += lines[i++]; try { statement = parsed(body); break; } catch { /* wait for complete statement */ } }
    if (!statement) throw new ConfigError('無法安全辨識 TOML 敘述');
    if (Object.keys(statement).some(key => keys.has(key))) {
      if (Object.keys(statement).length !== 1) throw new ConfigError('舊設定欄位不明確');
      moved.push(body.endsWith('\n') ? body : body + '\n');
    } else keep.push(body);
  }
  const prefix = keep.join('');
  const result = `${prefix}${prefix && !prefix.endsWith('\n') ? '\n' : ''}${prefix ? '\n' : ''}[sites.default]\n${moved.join('')}`;
  const expected = raw, site: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(expected, key)) { site[key] = expected[key]; delete expected[key]; }
  expected.sites = {default:site};
  const verified = parsed(result);
  if (!same(verified, expected)) throw new ConfigError('舊設定轉換結果不符，未修改');
  return {text:result, raw:verified};
}
export async function setupConfig(env: NodeJS.ProcessEnv): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new ConfigError('設定精靈需要互動式終端');
  const path = await configPath(env);
  const { captureSnapshot, writePrivate } = await import('./config-write.js');
  const snapshot = captureSnapshot(path);
  let source = '';
  try { if (snapshot.exists) source = new TextDecoder('utf-8',{fatal:true}).decode(snapshot.bytes); }
  catch { throw new ConfigError('無法讀取參數檔'); }
  let raw = parsed(source);
  const ask = async (label: string) => {
    const prompt = createInterface({input:process.stdin, output:process.stdout});
    try { return (await prompt.question(label)).trim(); } finally { prompt.close(); }
  };
  if (raw.url !== undefined || raw.api_key !== undefined) {
    if (!/^y(?:es)?$/i.test(await ask('偵測到舊格式，轉換成 sites.default？ [y/N] '))) throw new ConfigError('已取消，參數檔未修改');
    const converted = convertLegacyDocument(source, raw);
    source = converted.text;
    raw = converted.raw;
  }
  const name = (await ask('站台代號（預設 main）：')) || 'main';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw new ConfigError('站台代號無效');
  const old = raw.sites?.[name];
  const url = (await ask('Redmine HTTPS 網址：')) || old?.url;
  if (typeof url !== 'string' || !url) throw new ConfigError('網址不能留白');
  let key: string;
  if (old?.api_key && /^y(?:es)?$/i.test(await ask('沿用現有金鑰？ [y/N] '))) key = old.api_key;
  else key = await readSecret(process.stdin, process.stdout);
  if (old?.allow_insecure_http === true && url.replace(/\/+$/, '') !== String(old.url).replace(/\/+$/, '')) throw new ConfigError('變更網址時不可沿用 HTTP 例外');
  const expected = raw;
  if (!expected.sites) expected.sites = {};
  if (old) {
    expected.sites[name].url = url; expected.sites[name].api_key = key;
  } else expected.sites[name] = {url, api_key:key};
  const site = (await loadSettings({}, expected)).sites.get(name)!;
  const { createTransport } = await import('./transport.js');
  const client = createTransport(site);
  try {
    const response = await client.json('GET','/users/current.json');
    const user = (response.data as {user?:{login?:unknown}})?.user;
    if (!user || typeof user.login !== 'string' || !user.login) throw new Error();
  } catch { throw new ConfigError('站台金鑰驗證失敗，參數檔未修改'); } finally { client.close(); }
  const result = old ? editLines(source, name, {url, api_key:key}) : `${source}${source && !source.endsWith('\n') ? '\n' : ''}${source ? '\n' : ''}[sites.${name}]\nurl = ${JSON.stringify(url)}\napi_key = ${JSON.stringify(key)}\n`;
  if (!same(parsed(result), expected)) throw new ConfigError('設定編輯結果不符，未修改');
  if (!/^y(?:es)?$/i.test(await ask('驗證成功，確認寫入嗎？ [y/N] '))) throw new ConfigError('已取消，參數檔未修改');
  writePrivate(path, result, snapshot);
  console.log('已寫入參數檔；MCP 連線由 plugin 管理。');
}
