import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import test from 'node:test';

test('Windows token inheritance only broadcasts for missing process values', {skip:process.platform !== 'win32'}, () => {
  const script = `
    $ErrorActionPreference = 'Stop'
    . ../scripts/token-inheritance.ps1
    $script:calls = 0
    function Send-RedmineEnvironmentChange {
        $script:calls++
        if ($script:mode -eq 'throw') { throw 'private detail' }
        return $script:mode -eq 'ok'
    }
    $token = 'a' * 32
    $env:REDMINE_MCP_LOCAL_TOKEN = $token
    Repair-RedmineTokenInheritance $token
    Repair-RedmineTokenInheritance ('A' * 32)
    $env:REDMINE_MCP_LOCAL_TOKEN = $null
    Repair-RedmineTokenInheritance ''
    Repair-RedmineTokenInheritance 'invalid'
    Write-Output $script:calls
    foreach ($script:mode in 'ok','timeout','throw') {
        Repair-RedmineTokenInheritance $token
        Write-Output $script:calls
    }
    if ($env:REDMINE_MCP_LOCAL_TOKEN) { throw 'Mutated environment' }
  `;
  const output = execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',script],
    {encoding:'utf8', windowsHide:true});
  assert.deepEqual(output.trim().split(/\r?\n/), [
    'TOKEN_OVERRIDE','0','ENV_REFRESH_SENT','1','ENV_REFRESH_FAILED','2','ENV_REFRESH_FAILED','3',
  ]);
});
