import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {buildHeaders, main, readUserRegistryToken, resolveRegistryToken, systemRegPath} from '../../scripts/mcp-auth-header.mjs';

const script = fileURLToPath(new URL('../../scripts/mcp-auth-header.mjs', import.meta.url));
const registryToken = 'R'.repeat(40);

function capture() {
  const out = {text: ''};
  return {out, write: chunk => { out.text += chunk; }};
}

test('Windows resolves a valid user registry token', () => {
  assert.equal(resolveRegistryToken({platform: 'win32', readRegistry: () => registryToken}), registryToken);
});

test('missing or malformed registry values resolve to null', () => {
  for (const value of ['', 'short', 'has space'.padEnd(40, 'x'), `${'a'.repeat(32)}\n`]) {
    assert.equal(resolveRegistryToken({platform: 'win32', readRegistry: () => value}), null, JSON.stringify(value));
  }
});

test('non-Windows hosts never query the registry', () => {
  let calls = 0;
  assert.equal(resolveRegistryToken({platform: 'darwin', readRegistry: () => { calls++; return registryToken; }}), null);
  assert.equal(calls, 0);
});

test('registry reader parses REG_SZ and REG_EXPAND_SZ output and swallows failures', () => {
  const sample = type => `\r\nHKEY_CURRENT_USER\\Environment\r\n    REDMINE_MCP_LOCAL_TOKEN    ${type}    ${registryToken}\r\n\r\n`;
  assert.equal(readUserRegistryToken(() => sample('REG_SZ')), registryToken);
  assert.equal(readUserRegistryToken(() => sample('REG_EXPAND_SZ')), registryToken);
  assert.equal(readUserRegistryToken(() => 'HKEY_CURRENT_USER\\Environment\r\n'), '');
  assert.equal(readUserRegistryToken(() => { throw new Error('ERROR: unable to find the registry value'); }), '');
});

test('headers carry the bearer token or stay empty so static headers apply', () => {
  assert.deepEqual(JSON.parse(buildHeaders(registryToken)), {Authorization: `Bearer ${registryToken}`});
  assert.deepEqual(JSON.parse(buildHeaders(null)), {});
});

test('main always prints a JSON object and exits successfully', () => {
  for (const token of [registryToken, null]) {
    const stdout = capture();
    assert.equal(main({resolve: () => token, stdout}), 0);
    assert.deepEqual(JSON.parse(stdout.out.text), token ? {Authorization: `Bearer ${token}`} : {});
  }
});

test('registry reader runs the system reg.exe by absolute path', () => {
  let file = '';
  readUserRegistryToken(command => { file = command; return ''; });
  assert.ok(win32.isAbsolute(file), file);
  assert.equal(file, systemRegPath());
  assert.equal(systemRegPath({SystemRoot: 'D:\\Win'}), 'D:\\Win\\System32\\reg.exe');
  assert.equal(systemRegPath({windir: 'E:\\W'}), 'E:\\W\\System32\\reg.exe');
  assert.equal(systemRegPath({}), 'C:\\Windows\\System32\\reg.exe');
});

test('CLI exits 0 and prints a JSON object with at most a well-formed Authorization header', () => {
  // Windows 上會讀到本機實際登錄檔；所有斷言訊息都不帶輸出內容，避免權杖印進測試紀錄。
  const output = execFileSync(process.execPath, [script], {encoding: 'utf8', windowsHide: true});
  let headers;
  try { headers = JSON.parse(output); } catch { assert.fail('helper output must be JSON'); }
  assert.ok(headers && typeof headers === 'object' && !Array.isArray(headers), 'helper output must be a JSON object');
  assert.ok(Object.keys(headers).every(key => key === 'Authorization'), 'helper may only emit Authorization');
  if ('Authorization' in headers) {
    assert.ok(/^Bearer [A-Za-z0-9_-]{32,}$/.test(headers.Authorization), 'Authorization must be a well-formed bearer token');
  }
  if (process.platform !== 'win32') assert.ok(output === '{}', 'non-Windows helper must print {}');
});

test('Claude MCP config keeps the static header fallback and adds the plugin helper', async () => {
  const config = JSON.parse(await readFile(new URL('../../mcp/claude.json', import.meta.url), 'utf8'));
  const server = config.mcpServers.redmine;
  assert.equal(server.headers.Authorization, 'Bearer ${REDMINE_MCP_LOCAL_TOKEN}');
  assert.equal(server.headersHelper, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/mcp-auth-header.mjs"');
});
