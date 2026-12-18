import {execFileSync} from 'node:child_process';
import {win32} from 'node:path';
import {pathToFileURL} from 'node:url';
import {decryptNative, readPrivateFile} from '../redmine-mcp-node/src/local-token.mjs';

const decrypt = `
  $ErrorActionPreference = 'Stop'
  $path = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'redmine-mcp/service/claude-token.dpapi')
  [void][Reflection.Assembly]::LoadWithPartialName('System.Security')
  # Windows ConvertFrom-SecureString stores DPAPI ciphertext as hex.
  $hex = [IO.File]::ReadAllText($path)
  if ($hex -notmatch '^(?:[0-9a-f]{2}){1,4096}$') { exit 1 }
  $bytes = [byte[]]::new($hex.Length / 2)
  for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring(2 * $i, 2), 16) }
  $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')
  [Console]::Write([Text.Encoding]::Unicode.GetString($plain))
`;

export function readToken({platform = process.platform, run = execFileSync, native = decryptNative} = {}) {
  try {
    if (platform === 'win32') {
      const token = native();
      if (token !== null) return token;
      const shell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return run(shell, ['-NoProfile', '-NonInteractive', '-Command', decrypt], {
        encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000,
      });
    }
    return readPrivateFile();
  } catch {
    return '';
  }
}

export function main({resolve = readToken, stdout = process.stdout} = {}) {
  const token = resolve();
  const valid = typeof token === 'string' && /^[A-Za-z0-9_-]{32,}$/.test(token);
  stdout.write(JSON.stringify(valid ? {Authorization: `Bearer ${token}`} : {}));
  return valid ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.exitCode = main();
