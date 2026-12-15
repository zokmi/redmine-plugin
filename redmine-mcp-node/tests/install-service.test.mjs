import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { openSync, closeSync } from 'node:fs';
import { access, mkdtemp, readFile, writeFile, mkdir, cp, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const sourceScript = resolve('../scripts/install-local-service.ps1');
const sourceNode = resolve('.');
const environmentFixture = resolve('tests/fixtures/installer-environment.ps1');

describe('installer environment and recovery probes', {concurrency: 2}, () => {
  for (const shell of ['pwsh.exe', 'powershell.exe']) {
    test(`${shell} preserves PYTHONUTF8 and restores encrypted launch context`, {skip:process.platform !== 'win32'}, async t => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PYTHONUTF8|REDMINE_CONFIG)$/i.test(name)));
      env.PYTHONUTF8 = ''; // Both shell versions must receive a genuinely empty inherited value.
      const {stdout} = await promisify(execFile)(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        environmentFixture, sourceScript], {env, encoding:'utf8', windowsHide:true});
      const result = JSON.parse(stdout);
      for (const scenario of ['absent', 'empty', 'nonempty', 'launch-restore-failure', 'encrypted-recovery', 'startup-retries', 'validator-pipes']) {
        await t.test(scenario, () => assert.equal(result[scenario], 'pass', result[scenario]));
      }
    });
  }
});

test('doctor reports an absent installation from the bundled helper', {skip:process.platform !== 'win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'redmine-no-service-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const child = spawn(process.execPath, [join(sourceNode, 'dist', 'cli.js'), 'doctor'], {
    env:{...process.env, LOCALAPPDATA:root},
  });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stderr.on('data', chunk => chunks.push(chunk));
  const [code] = await once(child, 'close');
  const output = Buffer.concat(chunks).toString('utf8').trim();
  assert.equal(code, 1, output);
  assert.match(output, /^NOT_INSTALLED: [^\r\n]+$/);
  await assert.rejects(access(join(root, 'redmine-mcp')), {code:'ENOENT'});
});

// Keep a hard limit on each process. The cold build and subsequent 33 launches
// have independent costs, so a slow build must not consume the recovery budget.
async function runLifecycleProcess(program, args, options, signal, timeout, label) {
  signal.throwIfAborted();
  const child = spawn(program, args, options);
  let expired = false;
  const stop = () => child.kill();
  const timer = setTimeout(() => { expired = true; stop(); }, timeout);
  signal.addEventListener('abort', stop, {once:true});
  try {
    const [code] = await once(child, 'exit');
    signal.throwIfAborted();
    assert.ok(!expired, `${label} exceeded ${timeout}ms`);
    return code;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

test('lifecycle process deadline and cancellation stop a stalled probe', async () => {
  const run = (signal, ms) => runLifecycleProcess(process.execPath,
    ['-e', 'setInterval(()=>{}, 1000)'], {stdio:'ignore'}, signal, ms, 'fixture step');
  await assert.rejects(run(new AbortController().signal, 100), /fixture step exceeded 100ms/);
  const controller = new AbortController();
  const pending = run(controller.signal, 30000);
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  await assert.rejects(run(controller.signal, 30000), {name:'AbortError'});
});

test('default Node installation without Python preserves verified context across restart and migration rollback', {skip:process.platform !== 'win32', timeout:16*60_000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'redmine-install-'));
  let pid;
  t.after(async () => { if (pid) { try { process.kill(pid); } catch {} } await rm(root, {recursive:true, force:true, maxRetries:10, retryDelay:200}); });
  await mkdir(join(root, 'scripts'));
  const nodeFixture = join(root, 'redmine-mcp-node');
  await mkdir(nodeFixture);
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'src']) {
    await cp(join(sourceNode, name), join(nodeFixture, name), {recursive:true});
  }
  const supervisor = join(nodeFixture, 'src', 'supervisor.ts');
  const supervisorSource = await readFile(supervisor, 'utf8');
  const stuckSupervisor = supervisorSource.replace(
    "import { createServer, request } from 'node:http';",
    "import { existsSync } from 'node:fs';\nimport { createServer, request } from 'node:http';",
  ).replace(
    '  const headers = forwardedHeaders(incoming.headers);',
    "  if (existsSync('.fixture-unavailable-' + process.pid)) return end(outgoing, 503);\n  const headers = forwardedHeaders(incoming.headers);",
  ) + `
const watchFixtureClose = setInterval(() => {
  if (!existsSync('.fixture-close-' + process.pid)) return;
  clearInterval(watchFixtureClose);
  server.close();
  server.closeAllConnections();
}, 100);
watchFixtureClose.unref();
`;
  assert.match(stuckSupervisor, /existsSync\('\.fixture-unavailable-'/);
  await writeFile(supervisor, stuckSupervisor);
  const script = join(root, 'scripts', 'install-local-service.ps1');
  for (const name of ['validate-service-config.mjs', 'validate-service-config.py']) {
    await copyFile(resolve('../scripts', name), join(root, 'scripts', name));
  }
  const original = await readFile(sourceScript, 'utf8');
  let fixtureScript = original.replace("[Environment]::GetEnvironmentVariable($tokenName, 'User')", '$env:INSTALL_FIXTURE_USER_TOKEN');
  assert.notEqual(fixtureScript, original);
  const beforeInjection = fixtureScript;
  fixtureScript = fixtureScript.replace('    $started = Start-ServiceDeployment $item', "    if ($env:INSTALL_FIXTURE_FAIL) { throw 'fixture startup failure' }\n    $started = Start-ServiceDeployment $item");
  assert.notEqual(fixtureScript, beforeInjection);
  const beforeResolverInjection = fixtureScript;
  fixtureScript = fixtureScript.replace('function Resolve-ServiceConfig($item, [bool]$legacyCombined = $false) {', "function Resolve-ServiceConfig($item, [bool]$legacyCombined = $false) {\n    if ($env:INSTALL_FIXTURE_DIFFERENT_SOURCE -and $item.deployment -ne $env:INSTALL_FIXTURE_OLD_DEPLOYMENT) { return $env:INSTALL_FIXTURE_DIFFERENT_SOURCE }");
  assert.notEqual(fixtureScript, beforeResolverInjection);
  fixtureScript = fixtureScript.replace("$ErrorActionPreference = 'Stop'", `$ErrorActionPreference = 'Stop'
# Reuse the already installed dependency tree so the lifecycle fixture can run offline.
function npm.cmd {
    if ($args[0] -eq 'ci') {
        $modules = Join-Path (Get-Location) 'node_modules'
        try {
            $null = New-Item -ItemType Junction -Path $modules -Target $env:INSTALL_FIXTURE_NODE_MODULES
        } catch {
            $null = & robocopy.exe $env:INSTALL_FIXTURE_NODE_MODULES $modules /E /MT:16
            if ($LASTEXITCODE -ge 8) { throw 'Preparing the offline dependency fixture failed.' }
        }
        $script:LASTEXITCODE = 0
    } elseif ($args[0] -eq 'prune') {
        $script:LASTEXITCODE = 0
    } elseif ($args.Count -eq 2 -and $args[0] -eq 'run' -and $args[1] -eq 'build') {
        & node.exe $env:INSTALL_FIXTURE_BUILD_HELPER (Join-Path $env:LOCALAPPDATA 'fixture-build-cache')
    } else {
        & (Get-Command npm.cmd -CommandType Application | Select-Object -First 1).Source @args
    }
}`);
  await writeFile(script, fixtureScript);
  const inheritance = await readFile(resolve('../scripts/token-inheritance.ps1'), 'utf8');
  await writeFile(join(root, 'scripts', 'token-inheritance.ps1'), inheritance +
    '\nfunction Send-RedmineEnvironmentChange { return $true }\n');
  await copyFile(resolve('../scripts/doctor.ps1'), join(root, 'scripts', 'doctor.ps1'));
  const s = createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const port = s.address().port; await new Promise(r => s.close(r));
  const config = join(root, '使用者設定.toml'); const fixture = 'download_dir = "unused-legacy-setting"\n[sites.test]\nurl = "https://example.invalid"\napi_key = "fixture-key"\n'; await writeFile(config, fixture);
  const storage = join(root, 'redmine-mcp', 'attachments');
  const pwsh = execFileSync('where.exe', ['pwsh.exe'], {encoding:'utf8'}).trim().split(/\r?\n/)[0];
  const env = {...process.env};
  for (const name of Object.keys(env)) if (/^redmine_/i.test(name) || /^path$/i.test(name) || /^(pythonpath|pythonhome|node_options|node_path|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|requests_ca_bundle|curl_ca_bundle|https_proxy|http_proxy|all_proxy|no_proxy)$/i.test(name)) delete env[name];
  const systemPath = [join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';');
  env.INSTALL_FIXTURE_BUILD_HELPER = resolve('test-support/installer-build.mjs');
  const buildEvents = [];
  Object.assign(env, {PATH:[dirname(process.execPath), systemPath].join(';'), LOCALAPPDATA:root, INSTALL_FIXTURE_USER_TOKEN:'a'.repeat(32), INSTALL_FIXTURE_NODE_MODULES:join(sourceNode, 'node_modules'), REDMINE_CONFIG:config});
  let step = 0;
  const run = async (program, args, expected = 0, extra = {}) => {
    t.signal.throwIfAborted();
    const start = performance.now();
    const label = args.includes(script) ? 'install' : 'doctor';
    const phase = [label, ...args.filter(arg => ['-Restart','-UseNode','-AdoptEnvironment'].includes(arg))].join(' ');
    const log = join(root, 'installer.log');
    const fd = openSync(log, 'w');
    const childEnv = {...env, ...extra};
    for (const name of Object.keys(childEnv)) if (childEnv[name] === undefined) delete childEnv[name];
    const stage = `Lifecycle ${++step} ${phase}`;
    let code;
    try {
      code = await runLifecycleProcess(program, args, {env:childEnv, stdio:['ignore',fd,fd]},
        t.signal, step === 1 ? 480_000 : 180_000, stage);
    } finally {
      closeSync(fd);
    }
    t.signal.throwIfAborted();
    console.log(`${stage} exit=${code} elapsed=${Math.round(performance.now()-start)}ms`);
    const output = await readFile(log, 'utf8');
    for (const [, action, deployment] of output.matchAll(/^Fixture build (built|restored) ([a-f0-9]{32})\r?$/gm)) {
      buildEvents.push({action, deployment});
    }
    assert.equal(code, expected, output);
    return output;
  };
  const invoke = (args, expected, extra) =>
    run(pwsh, ['-NoProfile', '-File', script, ...args, ...(args.includes('-Port') ? [] : ['-Port', String(port)])], expected, extra);
  const initialize = () => fetch(`http://127.0.0.1:${port}/mcp`, {method:'POST', headers:{Authorization:`Bearer ${'a'.repeat(32)}`, Accept:'application/json, text/event-stream', 'Content-Type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'fixture',version:'1'}}})});
  for (const program of ['python.exe', 'uv.exe']) {
    assert.throws(() => execFileSync('where.exe', [program], { env, stdio: 'ignore' }), { status: 1 });
  }
  await invoke([]);
  const manifest = join(root, 'redmine-mcp', 'service', 'active.json');
  let state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  pid = state.pid; assert.equal(state.engine, 'node');
  await assert.rejects(access(join(dirname(manifest), state.deployment, '.venv')), {code:'ENOENT'});
  assert.equal(state.servicePaths.REDMINE_MCP_STORAGE_ROOT, undefined);
  assert.doesNotMatch(JSON.stringify(state), /fixture-key|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  const attachment = join(storage, 'fixture.bin'); await writeFile(attachment, 'attachment fixture');
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  const {envHash: adoptedHash, ...combinedState} = state;
  await writeFile(manifest, JSON.stringify(combinedState));
  await writeFile(config, fixture + '# changed\n');
  await invoke(['-Restart'], 1);
  assert.match(await readFile(join(root, 'installer.log'), 'utf8'), /combined context fingerprint cannot be verified/i);
  await writeFile(config, fixture);
  await invoke(['-Restart']);
  state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  assert.ok(state.envHash); pid = state.pid;
  let reached = false;
  const hostile = createServer(socket => { reached = true; socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); }).listen(0, '127.0.0.1');
  await once(hostile, 'listening');
  await writeFile(manifest, JSON.stringify({...state, port:hostile.address().port}));
  await invoke(['-Restart'], 1); assert.equal(reached, false);
  await new Promise(r => hostile.close(r));
  const {contextSalt, contextHash, envHash, port: savedPort, ...legacy} = state;
  await writeFile(manifest, JSON.stringify(legacy));
  await invoke(['-UseNode', '-Port', String(port)], 1);
  await invoke(['-Restart', '-Port', String(port)], 1);
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  await writeFile(manifest, JSON.stringify(state));
  await invoke(['-Restart'], 1, {INSTALL_FIXTURE_USER_TOKEN:'b'.repeat(32)});
  await invoke(['-Restart'], 1, {PYTHONPATH:join(root, 'different-python-path')});
  await writeFile(config, '[sites.broken\n');
  await invoke(['-Restart'], 1);
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  const updatedFixture = fixture.replace('sites.test', 'sites.changed');
  await writeFile(config, updatedFixture);
  await invoke(['-UseNode'], 1);
  assert.match(await readFile(join(root, 'installer.log'), 'utf8'), /restart the existing deployment before upgrading/i);
  await invoke(['-Restart']);
  state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  pid = state.pid;
  const client = new Client({name:'installer-fixture', version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {requestInit:{headers:{Authorization:`Bearer ${'a'.repeat(32)}`}}}));
  const sites = await client.callTool({name:'list_sites', arguments:{}});
  assert.equal(sites.structuredContent.configured_sites[0].name, 'changed');
  await client.close();
  const heldLock = openSync(join(root, 'redmine-mcp', 'service', 'install.lock'), 'r+');
  try { await invoke(['-Restart'], 1); } finally { closeSync(heldLock); }
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  await invoke(['-Restart'], 0, {REDMINE_MCP_LOCAL_TOKEN:'b'.repeat(32)});
  state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  assert.equal(state.engine, 'node'); assert.notEqual(state.pid, pid); pid = state.pid;
  await invoke(['-UseNode'], 1, {INSTALL_FIXTURE_OLD_DEPLOYMENT:state.deployment, INSTALL_FIXTURE_DIFFERENT_SOURCE:join(root, 'other.toml')});
  assert.match(await readFile(join(root, 'installer.log'), 'utf8'), /configuration source differs/i);
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  assert.equal(JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, '')).pid, pid);
  const blocker = createServer().listen(0, '127.0.0.1'); await once(blocker, 'listening');
  const occupied = blocker.address().port; t.after(() => blocker.close());
  // Model an existing Python deployment's launcher contract without requiring
  // Python in the test runner. The fixture serves the real authenticated MCP endpoint.
  const oldDeployment = state.deployment;
  const oldDir = join(dirname(manifest), oldDeployment);
  const oldPython = join(oldDir, '.venv', 'Scripts', 'python.exe');
  await mkdir(dirname(oldPython), {recursive: true});
  await writeFile(oldPython, 'fixture runtime marker');
  await writeFile(join(oldDir, 'local-service.mjs'), `
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
if (process.argv[2] !== ${JSON.stringify(oldPython)}) throw Error('Wrong legacy runtime');
writeFileSync('legacy-launch.pid', String(process.pid));
process.argv = [process.execPath, fileURLToPath(new URL('./dist/cli.js', import.meta.url)), 'serve', '--port', process.argv[3]];
await import('./dist/cli.js');
`);
  await writeFile(manifest, JSON.stringify({...state, engine:'python'}));
  await invoke(['-Port', String(occupied)], 1);
  state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  assert.equal(state.engine, 'python'); assert.equal(state.deployment, oldDeployment);
  assert.equal(state.port, port); assert.notEqual(state.pid, pid); pid = state.pid;
  assert.equal(await readFile(join(oldDir, 'legacy-launch.pid'), 'utf8'), String(pid));
  assert.equal((await initialize()).status, 200);
  await invoke([]);
  state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  assert.equal(state.engine, 'node'); assert.notEqual(state.deployment, oldDeployment); pid = state.pid;
  await access(oldPython);
  assert.deepEqual(buildEvents.map(event => event.action), ['built', 'restored', 'restored', 'restored']);
  assert.equal(new Set(buildEvents.map(event => event.deployment)).size, 4);
  t.diagnostic('Four independent deployments: one npm build, three verified dist copies');
  assert.equal(await readFile(config, 'utf8'), updatedFixture); assert.equal(await readFile(attachment, 'utf8'), 'attachment fixture');
  const initialized = await initialize(); assert.equal(initialized.status, 200); assert.match(await initialized.text(), /serverInfo/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  await writeFile(manifest, JSON.stringify({...state, startedAt:'1'}));
  await invoke(['-Restart'], 1);
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 401);
  await writeFile(manifest, JSON.stringify(state));
  // A cancelled parent can already have removed the sandbox and stopped its PID.
  const doctorTest = async (name, probe) => {
    t.signal.throwIfAborted();
    let completed = false;
    await t.test(name, async () => {
      await probe();
      completed = true;
    });
    t.signal.throwIfAborted();
    assert.ok(completed, `Stopping lifecycle after failed probe: ${name}`);
  };
  await doctorTest('doctor verifies an owned listener with an authenticated MCP initialize', async () => {
    const doctor = (expected, extra) => run(process.execPath, [join(sourceNode, 'dist', 'cli.js'), 'doctor'], expected, extra);
    assert.match(await doctor(0), /^HEALTHY\b.*ENV_REFRESH_SENT/);
    assert.match(await doctor(0, {REDMINE_MCP_LOCAL_TOKEN:'b'.repeat(32)}), /^HEALTHY\b.*TOKEN_OVERRIDE/);
    assert.match(await doctor(1, {INSTALL_FIXTURE_USER_TOKEN:'b'.repeat(32)}), /^AUTHENTICATED_PROBE_FAILED\b/);
    const {envHash, ...beforeMigration} = state;
    await writeFile(manifest, JSON.stringify(beforeMigration));
    assert.match(await doctor(0), /^HEALTHY\b/);
    await writeFile(manifest, JSON.stringify(state));
    assert.equal(JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, '')).pid, pid);
  });

  await doctorTest('doctor repairs an identified supervisor that persistently returns 503', async () => {
    const deployment = join(dirname(manifest), state.deployment);
    await writeFile(join(deployment, '.fixture-unavailable-' + pid), '');
    assert.equal((await initialize()).status, 503);
    const doctor = (expected, extra) => run(process.execPath, [join(deployment, 'dist', 'cli.js'), 'doctor'], expected, extra);
    assert.match(await doctor(0, {HOME:join(root, 'other-shell'), PYTHONPATH:join(root, 'different-python-path')}), /^RECOVERED\b/);
    const restarted = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
    assert.notEqual(restarted.pid, pid);
    pid = restarted.pid;
    assert.equal(restarted.deployment, state.deployment);
    assert.equal(restarted.port, port);
    assert.equal((await initialize()).status, 200);
    state = restarted;
  });

  await doctorTest('doctor repairs an identified supervisor that lost its listener', async () => {
    const deployment = join(dirname(manifest), state.deployment);
    await writeFile(join(deployment, '.fixture-close-' + pid), '');
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await initialize().then(() => false, () => true)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await assert.rejects(initialize());
    process.kill(pid, 0);
    assert.match(await run(process.execPath, [join(deployment, 'dist', 'cli.js'), 'doctor']), /^RECOVERED\b/);
    const restarted = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
    assert.notEqual(restarted.pid, pid);
    pid = restarted.pid;
    assert.equal(restarted.deployment, state.deployment);
    assert.equal((await initialize()).status, 200);
    state = restarted;
  });

  await doctorTest('doctor restarts a dead supervisor in place after verifying the installed context', async () => {
    const helper = join(dirname(manifest), 'doctor', 'doctor.ps1');
    const windowsPowerShell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const doctorEnv = {HOME:join(root, 'other-shell'), PATH:systemPath, REDMINE_CONFIG:undefined, REDMINE_MCP_STORAGE_ROOT:undefined, REDMINE_MCP_LOCAL_TOKEN:'b'.repeat(32), INSTALL_FIXTURE_NODE_MODULES:undefined};
    const doctor = (expected, extra) => run(windowsPowerShell, ['-NoProfile', '-File', helper], expected, {...doctorEnv, ...extra});

    process.kill(pid);
    // Never target a terminated supervisor's PID during cleanup. Windows can
    // reuse it while the subsequent recovery probes start other processes.
    pid = undefined;
    const absentPid = 0x7fffffff;
    assert.throws(() => process.kill(absentPid, 0), {code:'ESRCH'});
    state = {...state, pid:absentPid};
    await writeFile(manifest, JSON.stringify(state));
    const occupiedPort = createServer();
    t.after(() => occupiedPort.close());
    let reached = false;
    occupiedPort.on('connection', socket => { reached = true; socket.destroy(); });
    for (let attempt = 0; ; ++attempt) {
      try {
        occupiedPort.listen(port, '127.0.0.1');
        await once(occupiedPort, 'listening');
        break;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || attempt === 49) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    assert.match(await doctor(1), /^PORT_OCCUPIED\b/);
    assert.equal(reached, false);
    await new Promise(resolve => occupiedPort.close(resolve));

    await writeFile(manifest, JSON.stringify({...state, pid:process.pid, startedAt:'1'}));
    assert.match(await doctor(1), /^PID_IDENTITY_MISMATCH\b/);
    const {envHash, ...beforeMigration} = state;
    await writeFile(manifest, JSON.stringify(beforeMigration));
    assert.match(await doctor(1), /^LEGACY_MANIFEST\b.*-Restart/);
    await writeFile(manifest, JSON.stringify(state));
    assert.match(await doctor(1, {INSTALL_FIXTURE_USER_TOKEN:undefined}), /^TOKEN_UNAVAILABLE\b/);
    const {environmentSnapshot, ...withoutSnapshot} = state;
    await writeFile(manifest, JSON.stringify(withoutSnapshot));
    assert.match(await doctor(1, {PYTHONPATH:join(root, 'different-python-path')}), /^ENVIRONMENT_CHANGED\b/);
    await writeFile(manifest, JSON.stringify({...state, environmentSnapshot:'invalid ciphertext'}));
    assert.match(await doctor(1), /^ENVIRONMENT_CHANGED\b/);
    await writeFile(manifest, JSON.stringify(state));
    await writeFile(config, updatedFixture + '# unverified configuration\n');
    assert.match(await doctor(1), /^CONFIGURATION_CHANGED\b/);
    await writeFile(config, updatedFixture);
    const installedCli = join(dirname(manifest), state.deployment, 'dist', 'cli.js');
    const output = await run(process.execPath, [installedCli, 'doctor'], 0, doctorEnv);
    assert.match(output, /^RECOVERED\b/);
    assert.doesNotMatch(output, /fixture-key|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/);
    const recovered = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
    assert.notEqual(recovered.pid, absentPid);
    pid = recovered.pid;
    assert.equal(recovered.deployment, state.deployment);
    assert.equal(recovered.port, port);
    assert.equal(recovered.engine, 'node');
    assert.doesNotMatch(JSON.stringify(recovered), /fixture-key|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
    assert.equal((await initialize()).status, 200);
    state = recovered;
  });
  await invoke(['-Restart', '-AdoptEnvironment'], 1);
  assert.match(await readFile(join(root, 'installer.log'), 'utf8'), /requires the recorded service to be stopped/i);
  assert.equal((await initialize()).status, 200);
  const laterFixture = updatedFixture.replace('sites.changed', 'sites.later');
  await writeFile(config, laterFixture);
  await invoke(['-Restart'], 1, {INSTALL_FIXTURE_FAIL:'1'});
  assert.match(await readFile(join(root, 'installer.log'), 'utf8'), /previous service was not restored/i);
  assert.equal(await readFile(config, 'utf8'), laterFixture);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/mcp`));
  await invoke(['-Restart', '-AdoptEnvironment'], 0, {HOME:join(root, 'adopted-shell')});
  state = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, ''));
  pid = state.pid;
  assert.ok(state.environmentSnapshot);
  assert.equal((await initialize()).status, 200);
});

test('encrypted snapshot fingerprints survive both PowerShell versions including empty values', {skip:process.platform !== 'win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'redmine-snapshot-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const modern = join(root, 'pwsh.json'), legacy = join(root, 'powershell.json');
  const fixture = resolve('tests/fixtures/installer-snapshot.ps1');
  function run(shell, ...args) {
    execFileSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, sourceScript, ...args], {encoding:'utf8'});
  }
  await t.test('pwsh.exe to powershell.exe', () => {
    run('pwsh.exe', 'write', modern);
    run('powershell.exe', 'exchange', modern, legacy);
  });
  await t.test('powershell.exe to pwsh.exe', () => run('pwsh.exe', 'read', legacy));
});
