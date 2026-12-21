import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {main, readToken} from '../../scripts/mcp-auth-header.mjs';

test('Claude and Codex use the same stdio bridge', async () => {
  const config = JSON.parse(await readFile(new URL('../../mcp/claude.json', import.meta.url), 'utf8'));
  const server = config.mcpServers.redmine;
  const codex = JSON.parse(await readFile(new URL('../../mcp/codex.json', import.meta.url), 'utf8'));
  assert.deepEqual(config, codex);
  assert.deepEqual(Object.keys(server).sort(), ['args', 'command']);
  assert.equal(server.command, 'node');
  assert.equal(server.args[0], '-e');
  assert.ok(server.args[1].includes('bridge.js'));
});

test('Windows reads fresh encrypted credentials and fails closed on error', () => {
  for (const value of ['A'.repeat(40), 'B'.repeat(40), '', 'short', 'Z'.repeat(40) + '\n', null]) {
    let output, command;
    const run = (file, args) => {
      command = args.at(-1);
      if (value === null) throw new Error('missing file');
      return value;
    };
    const code = main({resolve: () => readToken({platform: 'win32', run, native: () => null}), stdout: {write: text => { output = text; }}});
    assert.match(command, /claude-token\.dpapi/);
    assert.doesNotMatch(command, /REDMINE_MCP_LOCAL_TOKEN|HKCU/);
    const valid = value?.length === 40;
    assert.equal(code, valid ? 0 : 1);
    assert.deepEqual(JSON.parse(output), valid ? {Authorization: `Bearer ${value}`} : {});
  }
});

test('installed Node service uses DPAPI without starting PowerShell', () => {
  let launches = 0;
  const run = () => { launches++; return 'X'.repeat(40); };
  for (const result of ['A'.repeat(40), '', 'B'.repeat(40)]) {
    assert.equal(readToken({platform: 'win32', native: () => result, run}), result);
  }
  assert.equal(launches, 0);
});

test('Codex launches the active deployment with no credential in the manifest', async t => {
  const config = JSON.parse(await readFile(new URL('../../mcp/codex.json', import.meta.url), 'utf8'));
  const server = config.mcpServers.redmine;
  assert.equal(server.command, 'node');
  assert.doesNotMatch(JSON.stringify(server), /bearer_token|REDMINE_MCP_.*TOKEN|Authorization/i);
  const home = await mkdtemp(join(tmpdir(), 'redmine-launcher-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const root = join(home, 'redmine-mcp', 'service');
  const deployment = 'a'.repeat(32);
  const dist = process.platform === 'win32' ? join(root, deployment, 'dist')
    : join(home, '.config', 'redmine-mcp', 'runtime', 'dist');
  await mkdir(dist, {recursive:true});
  await mkdir(root, {recursive:true});
  const manifest = join(root, 'active.json');
  await writeFile(manifest, '\uFEFF' + JSON.stringify({deployment}));
  await writeFile(join(dist, 'bridge.js'), "console.log('ready')");
  const run = () => spawnSync(process.execPath, server.args, {
    env:{...process.env, HOME:home, LOCALAPPDATA:home}, encoding:'utf8', windowsHide:true, timeout:15000,
  });
  assert.equal(run().stdout.trim(), 'ready');
  if (process.platform === 'win32') {
    await writeFile(manifest, JSON.stringify({deployment:'../other'}));
    assert.equal(run().status, 1);
  }
});

test('a stale environment cannot replace a missing credential', async t => {
  const home = await mkdtemp(join(tmpdir(), 'redmine-no-token-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const script = fileURLToPath(new URL('../../scripts/mcp-auth-header.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [script], {
    env:{...process.env, HOME:home, LOCALAPPDATA:home, REDMINE_MCP_LOCAL_TOKEN:'X'.repeat(40)},
    encoding:'utf8', windowsHide:true, timeout:15000,
  });
  assert.equal(child.status, 1);
  assert.ok(child.stdout === '{}', 'helper must not disclose a credential');
});
