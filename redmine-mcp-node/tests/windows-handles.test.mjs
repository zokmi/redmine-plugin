import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDirectory, openChildDirectory, closeHandle, tryLock, openFile, createDirectory, readHandle, writeHandle, flushHandle, renameHandle, deleteHandle } from '../dist/storage/windows-handles.js';

test('relative directory open rejects a junction to an outside directory', {skip: process.platform !== 'win32'}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'rm-native-'));
  const parent = join(root, 'parent'), outside = join(root, 'outside');
  await mkdir(parent); await mkdir(outside);
  await symlink(outside, join(parent, 'link'), 'junction');
  let handle;
  try {
    handle = openDirectory(parent);
    assert.throws(() => openChildDirectory(handle, 'link'));
    const child = await mkdir(join(parent, 'child'));
    void child;
    const opened = openChildDirectory(handle, 'child'); closeHandle(opened);
  } finally { if (handle) closeHandle(handle); await rm(root, {recursive:true, force:true}); }
});

test('one-byte lock blocks Python msvcrt locking', {skip: process.platform !== 'win32' || !process.env.STORAGE_TEST_PYTHON}, async () => {
  const {spawnSync} = await import('node:child_process');
  const python = process.env.STORAGE_TEST_PYTHON;
  const root = await mkdtemp(join(tmpdir(), 'rm-lock-'));
  const handle = openDirectory(root);
  let lock;
  try {
    lock = tryLock(handle, 'item.lock');
    assert.ok(lock);
    const result = spawnSync(python, ['-c', 'import msvcrt,sys; f=open(sys.argv[1],"r+b");\ntry: msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1); print("acquired")\nexcept OSError: print("blocked")', join(root, 'item.lock')], {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'blocked');
  } finally { if (lock) closeHandle(lock); closeHandle(handle); await rm(root, {recursive:true, force:true}); }
});



test('held directory handle prevents replacement by junction', {skip: process.platform !== 'win32'}, async () => {
  const {rename} = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'rm-pin-'));
  await mkdir(join(root, 'parent')); await mkdir(join(root, 'outside'));
  const handle = openDirectory(join(root, 'parent'));
  try {
    await assert.rejects(rename(join(root, 'parent'), join(root, 'moved')));
    await assert.rejects(symlink(join(root, 'outside'), join(root, 'parent'), 'junction'));
  } finally { closeHandle(handle); await rm(root, {recursive:true, force:true}); }
});

test('Python one-byte lock blocks Node until release', {skip: process.platform !== 'win32' || !process.env.STORAGE_TEST_PYTHON}, async () => {
  const {spawn} = await import('node:child_process');
  const {once} = await import('node:events');
  const root = await mkdtemp(join(tmpdir(), 'rm-lock-reverse-'));
  const handle = openDirectory(root);
  const seed = tryLock(handle, 'item.lock'); closeHandle(seed);
  const child = spawn(process.env.STORAGE_TEST_PYTHON, ['-u', '-c', 'import msvcrt,sys; f=open(sys.argv[1],"r+b"); msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1); print("ready",flush=True); sys.stdin.read(1)', join(root, 'item.lock')], {stdio:['pipe','pipe','pipe']});
  try {
    const [data] = await once(child.stdout, 'data'); assert.equal(data.toString().trim(), 'ready');
    assert.equal(tryLock(handle, 'item.lock'), null);
    child.stdin.end('x'); await once(child, 'exit');
    const acquired = tryLock(handle, 'item.lock'); assert.ok(acquired); closeHandle(acquired);
  } finally { child.kill(); closeHandle(handle); await rm(root, {recursive:true, force:true}); }
});

test('pins ancestor chain and performs relative file operations', {skip: process.platform !== 'win32'}, async () => {
  const {rename, readFile} = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'rm-operations-'));
  await mkdir(join(root, 'ancestor')); await mkdir(join(root, 'ancestor', 'leaf'));
  const parent = openDirectory(join(root, 'ancestor', 'leaf'));
  try {
    await assert.rejects(rename(join(root, 'ancestor'), join(root, 'moved')));
    await symlink(root, join(root, 'ancestor', 'leaf', 'junction'), 'junction');
    assert.throws(() => openFile(parent, 'junction'));
    const sub = createDirectory(parent, 'sub'); closeHandle(sub);
    let file = openFile(parent, 'source', 'create');
    writeHandle(file, Buffer.from('hello')); flushHandle(file);
    renameHandle(file, parent, 'target'); closeHandle(file);
    assert.equal(await readFile(join(root, 'ancestor', 'leaf', 'target'), 'utf8'), 'hello');
    const readOnly = openFile(parent, 'target', 'open', 'read');
    assert.equal(readHandle(readOnly, 20).toString(), 'hello');
    assert.throws(() => writeHandle(readOnly, Buffer.from('x')));
    assert.throws(() => deleteHandle(readOnly)); closeHandle(readOnly);
    file = openFile(parent, 'target');
    assert.equal(readHandle(file, 20).toString(), 'hello');
    const other = openFile(parent, 'other', 'create'); closeHandle(other);
    assert.throws(() => renameHandle(file, parent, 'other'));
    renameHandle(file, parent, 'other', true);
    deleteHandle(file); closeHandle(file);
    await assert.rejects(readFile(join(root, 'ancestor', 'leaf', 'other')));
  } finally { closeHandle(parent); await rm(root, {recursive:true, force:true}); }
});

test('rejects hard-linked files and rechecks an already-open handle', {skip: process.platform !== 'win32'}, async () => {
  const {link, writeFile, readFile, unlink} = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'rm-hardlink-'));
  await mkdir(join(root, 'managed')); await writeFile(join(root, 'outside'), 'untouched');
  await link(join(root, 'outside'), join(root, 'managed', 'alias'));
  const parent = openDirectory(join(root, 'managed'));
  try {
    assert.throws(() => openFile(parent, 'alias'));
    assert.throws(() => openFile(parent, 'alias', 'open', 'read'));
    assert.throws(() => tryLock(parent, 'alias'));
    assert.equal(await readFile(join(root, 'outside'), 'utf8'), 'untouched');
    await unlink(join(root, 'managed', 'alias'));
    await writeFile(join(root, 'managed', 'file'), 'safe');
    const file = openFile(parent, 'file');
    try {
      await link(join(root, 'managed', 'file'), join(root, 'second'));
      assert.throws(() => writeHandle(file, Buffer.from('changed')));
      assert.throws(() => renameHandle(file, parent, 'renamed'));
      assert.throws(() => deleteHandle(file));
    } finally { closeHandle(file); }
    assert.equal(await readFile(join(root, 'second'), 'utf8'), 'safe');
  } finally { closeHandle(parent); await rm(root, {recursive:true, force:true}); }
});


test('private managed root rejects permissive ACL and protects inherited entries', {skip: process.platform !== 'win32'}, async () => {
  const { createPrivateDirectory, verifyPrivateHandle } = await import('../dist/storage/windows-handles.js');
  const root = await mkdtemp(join(tmpdir(), 'rm-acl-'));
  const parent = openDirectory(root);
  let managed, child, file, permissive;
  try {
    permissive = createDirectory(parent, 'permissive');
    execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [join(root, 'permissive'), '/grant', '*S-1-1-0:(OI)(CI)F'], {stdio:'ignore'});
    assert.throws(() => verifyPrivateHandle(permissive), /Unsafe owner or DACL|Unsafe DACL principal/);
    managed = createPrivateDirectory(parent, 'managed');
    verifyPrivateHandle(managed);
    child = createDirectory(managed, 'child'); verifyPrivateHandle(child);
    file = openFile(child, 'file', 'create'); verifyPrivateHandle(file);
  } finally {
    if (file) closeHandle(file); if (child) closeHandle(child); if (managed) closeHandle(managed); if (permissive) closeHandle(permissive);
    closeHandle(parent); await rm(root, {recursive:true, force:true});
  }
});

test('guarded file pins verified bytes and permits rereading before deletion', {skip: process.platform !== 'win32'}, async () => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const { openGuardedFile, seekHandle } = await import('../dist/storage/windows-handles.js');
  const root = await mkdtemp(join(tmpdir(), 'rm-guard-'));
  await writeFile(join(root, 'item'), 'private fixture');
  const parent = openDirectory(root);
  let guard;
  try {
    guard = openGuardedFile(parent, 'item');
    assert.equal(readHandle(guard, 7).toString(), 'private');
    await assert.rejects(writeFile(join(root, 'item'), 'changed'));
    seekHandle(guard, 0);
    assert.equal(readHandle(guard, 30).toString(), 'private fixture');
    deleteHandle(guard);
    closeHandle(guard); guard = undefined;
    await assert.rejects(readFile(join(root, 'item')));
  } finally { if (guard) closeHandle(guard); closeHandle(parent); await rm(root, {recursive:true, force:true}); }
});

test('file size uses the guarded handle without moving its read position', {skip: process.platform !== 'win32'}, async () => {
  const { writeFile } = await import('node:fs/promises');
  const { openGuardedFile, fileSize } = await import('../dist/storage/windows-handles.js');
  const root = await mkdtemp(join(tmpdir(), 'rm-size-'));
  const parent = openDirectory(root);
  let handle;
  try {
    await writeFile(join(root, 'item'), 'one two');
    handle = openGuardedFile(parent, 'item');
    assert.equal(readHandle(handle, 3).toString(), 'one');
    assert.equal(typeof fileSize, 'function', 'Windows file size must be available from an open handle');
    assert.equal(fileSize(handle), 7);
    assert.equal(readHandle(handle, 4).toString(), ' two');
    assert.throws(() => fileSize(parent), /Unsafe file handle/);
  } finally { if (handle) closeHandle(handle); closeHandle(parent); await rm(root, {recursive:true, force:true}); }
});

test('rejects a temporary directory with a null DACL', {skip: process.platform !== 'win32'}, async () => {
  const { default: koffi } = await import('koffi');
  const { verifyPrivateHandle } = await import('../dist/storage/windows-handles.js');
  const kernel = koffi.load('kernel32.dll'), adv = koffi.load('advapi32.dll');
  const open = kernel.func('void * __stdcall CreateFileW(const char16_t *, uint32, uint32, void *, uint32, uint32, void *)');
  const close = kernel.func('int __stdcall CloseHandle(void *)');
  const setSecurity = adv.func('uint32 __stdcall SetSecurityInfo(void *, int, uint32, void *, void *, void *, void *)');
  const root = await mkdtemp(join(tmpdir(), 'rm-null-dacl-'));
  const handle = open(root, 0x60000, 7, null, 3, 0x02000000, null);
  try {
    assert.ok(handle);
    assert.equal(setSecurity(handle, 1, 4, null, null, null, null), 0);
    assert.throws(() => verifyPrivateHandle(handle), /Cannot inspect security descriptor/);
  } finally { close(handle); await rm(root, {recursive:true, force:true}); }
});

test('repeated Windows renames of different lengths reuse their native layout', {
  skip: process.platform !== 'win32',
}, async t => {
  const { default: koffi } = await import('koffi');
  const { readFile } = await import('node:fs/promises');
  const base = await mkdtemp(join(tmpdir(), 'rm-native-rename-'));
  const parent = openDirectory(base);
  const handle = openFile(parent, 'source', 'create');
  const names = ['a', 'two', '多字元測試', 'x'.repeat(110), 'final'];
  const original = koffi.struct;
  let declarations = 0;
  const spy = t.mock.method(koffi, 'struct', function (...args) {
    declarations++; return original.apply(this, args);
  });
  try {
    writeHandle(handle, Buffer.from('rename payload'));
    for (const name of names) renameHandle(handle, parent, name);
  } finally {
    spy.mock.restore(); closeHandle(handle); closeHandle(parent);
  }
  try {
    assert.equal(await readFile(join(base, 'final'), 'utf8'), 'rename payload');
    assert.equal(declarations, 0, 'built a native type for each destination');
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('guarded Windows reads reuse a caller buffer and expose only bytes actually read', {
  skip: process.platform !== 'win32',
}, async t => {
  const { seekHandle } = await import('../dist/storage/windows-handles.js');
  const base = await mkdtemp(join(tmpdir(), 'rm-native-read-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const parent = openDirectory(base);
  const handle = openFile(parent, 'source', 'create');
  try {
    writeHandle(handle, Buffer.from('abcdef'));
    seekHandle(handle, 0);
    for (const invalid of [null, 'file', { length: 4 }, new Uint8Array(4)]) {
      assert.throws(() => readHandle(handle, invalid), /Invalid read length/);
    }
    const scratch = Buffer.alloc(4, 0x7f);
    assert.equal(readHandle(handle, scratch), scratch);
    assert.equal(scratch.toString(), 'abcd');
    const end = readHandle(handle, scratch);
    assert.equal(end.toString(), 'ef');
    assert.equal(end.buffer, scratch.buffer);
    assert.equal(readHandle(handle, scratch).length, 0);
  } finally { closeHandle(handle); closeHandle(parent); }
});
