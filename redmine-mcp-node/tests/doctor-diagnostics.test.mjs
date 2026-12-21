import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('doctor reports safe version evidence without claiming client connectivity', {skip:process.platform !== 'win32'}, t => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-status-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const scripts = join(root, 'scripts');
  const doctor = join(scripts, 'doctor.ps1');
  const service = join(root, 'redmine-mcp', 'service');
  const deployment = 'b'.repeat(32);
  const runtime = join(service, deployment);
  mkdirSync(join(runtime, 'dist'), {recursive:true});
  mkdirSync(scripts);
  copyFileSync(new URL('../../scripts/doctor.ps1', import.meta.url), doctor);
  writeFileSync(join(root, 'plugin.json'), '{"version":"1.1.2"}');
  writeFileSync(join(scripts, 'install-local-service.ps1'), 'param([switch]$Doctor) Write-Output $env:TEST_STATUS');
  writeFileSync(join(service, 'active.json'), JSON.stringify({deployment,port:18765}));
  writeFileSync(join(runtime, 'package.json'), '{"version":"1.1.0"}');
  // 用隔離目錄模擬各種部署，避免碰觸實際服務。
  const run = (status = 'HEALTHY') => {
    const result = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',doctor], {
      encoding:'utf8', env:{...process.env, LOCALAPPDATA:root, USERPROFILE:root, TEST_STATUS:status},
    });
    assert.equal(result.status, status === 'TOKEN_UNAVAILABLE' ? 1 : 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(run(), /^HEALTHY: .*plugin=1\.1\.2 .*service=1\.1\.0 .*stdio-bridge=missing .*compatibility=upgrade-required .*authenticated-initialize=ok$/);
  writeFileSync(join(runtime, 'dist', 'bridge.js'), '');
  assert.match(run('RECOVERED'), /^RECOVERED: .*compatibility=version-drift /);
  writeFileSync(join(runtime, 'package.json'), '{"version":"1.1.2"}');
  assert.match(run(), /compatibility=matched /);
  writeFileSync(join(runtime, 'package.json'), '{"version":"invalid-secret"}');
  assert.match(run(), /service=unknown .*compatibility=unknown /);
  assert.doesNotMatch(run('TOKEN_UNAVAILABLE'), /authenticated-initialize=ok/);
});
