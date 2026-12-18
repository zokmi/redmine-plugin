import {readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, win32} from 'node:path';

import {createRequire} from 'node:module';

// Use the installed Node service's native bindings within Claude's helper timeout.
export function decryptNative(installed = false) {
  const root = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'redmine-mcp', 'service');
  const require = createRequire(import.meta.url);
  let koffi;
  if (installed) {
    koffi = require('koffi');
  } else {
    const state = readFileSync(join(root, 'active.json'), 'utf8').replace(/^\uFEFF/, '');
    const {deployment, engine} = JSON.parse(state);
    if (engine !== 'node' || !/^[a-f0-9]{32}$/.test(deployment)) return null;
    koffi = require(join(root, deployment, 'node_modules', 'koffi'));
  }
  const hex = readFileSync(join(root, 'claude-token.dpapi'), 'utf8');
  if (!/^(?:[0-9a-f]{2}){1,4096}$/i.test(hex)) return '';
  const data = Buffer.from(hex, 'hex');
  const blob = koffi.struct({size: 'uint32_t', data: 'void *'});
  const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const unprotect = koffi.load(join(system, 'crypt32.dll')).func('CryptUnprotectData', 'int', [
    koffi.pointer(blob), 'void *', 'void *', 'void *', 'void *', 'uint32_t', koffi.out(koffi.pointer(blob)),
  ]);
  const free = koffi.load('kernel32.dll').func('LocalFree', 'void *', ['void *']);
  const output = {};
  if (!unprotect({size: data.length, data}, null, null, null, null, 1, output)) return '';
  try {
    return Buffer.from(koffi.view(output.data, output.size)).toString('utf16le');
  } finally {
    free(output.data);
  }
}

export function readPrivateFile() {
  const path = join(homedir(), '.config', 'redmine-mcp', 'local-token');
  const info = statSync(path);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) return '';
  return readFileSync(path, 'utf8').trimEnd();
}

export function serviceToken() {
  return process.platform === 'win32' ? decryptNative(true) : readPrivateFile();
}
