import { mock } from 'node:test';
import koffi from 'koffi';
import assert from 'node:assert/strict';
let directory = true, releases = 0, creating = true, failCreate = false;
let inspections = 0, layoutQueries = 0;
const writes = [];
const functions = {
  WriteFile(handle, buffer, size, count) {
    assert.equal(handle, 'handle');
    assert.equal(size, buffer.length);
    writes.push(buffer);
    count[0] = Math.min(3, size);
    return 1;
  },
  NtCreateFile(out, access, attributes) { assert.equal(attributes.SecurityDescriptor, creating ? 'owner-descriptor' : null); if (failCreate) throw new Error('injected creation failure'); out[0] = 'handle'; return 0; },
  GetFileInformationByHandle(h, info) {
    inspections++;
    Object.assign(info, {attributes:directory ? 0x10 : 0, links:1, volume:2, indexHigh:0, indexLow:31, sizeHigh:0, sizeLow:3});
    return 1;
  },
  ReadFile(handle, buffer, size, count) { buffer.write('abc'); count[0] = 3; return 1; },
  GetFileType() { return 1; },
};
mock.module('koffi', {defaultExport:{
  ...koffi,
  sizeof(type) { layoutQueries++; return koffi.sizeof(type); },
  load() { return {func(signature) { const name = Object.keys(functions).find(n => signature.includes(n+'(')); return functions[name] ?? (() => 1); }}; },
}});
mock.module(new URL('../dist/storage/windows-acl.js', import.meta.url), {namedExports:{
  ownerDescriptor() { return {descriptor:'owner-descriptor',release(){releases++;}}; },
  privateDescriptor() { throw new Error('Should inherit parent DACL'); }, verifyPrivateHandle() {},
}});
const native = await import('../dist/storage/windows-handles.js');
const initialQueries = layoutQueries;
native.createDirectory('parent','child');
directory = false;
native.openFile('parent','file','create');
native.openFile('parent','lock','openOrCreate');
native.openDurableFile('parent','durable','create');
native.tryLock('parent','item.lock');
creating = false;
native.openFile('parent','existing','open');
assert.equal(releases,5);

creating = true; failCreate = true;
assert.throws(() => native.openFile('parent','failed','create'), /injected creation failure/);
assert.equal(releases,6);

assert.equal(layoutQueries, initialQueries, 'recomputed a fixed ABI size during relative open');
const priorInspections = inspections;
assert.deepEqual(native.snapshotHandle('handle'), { identity: '2:0:31', bytes: Buffer.from('abc') });
assert.equal(inspections - priorInspections, 3, 'identity and size came from a second unguarded file inspection');
const source = Buffer.from('xabcdefghy').subarray(1, 9);
const beforeWrite = inspections;
native.writeHandle('handle', source);
assert.equal(writes[0], source, 'first native write uses the caller buffer directly');
assert.deepEqual(writes.map(view => view.toString()), ['abcdefgh', 'defgh', 'gh']);
assert.equal(inspections - beforeWrite, 3, 'short writes revalidate before each retry');
