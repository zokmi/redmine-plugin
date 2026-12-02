import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as records from '../dist/storage/record.js';
import { fingerprint } from '../dist/storage/posix-archive.js';

const input=JSON.parse(readFileSync(new URL('./fixtures/storage-v1-python.json',import.meta.url)));
test('repeated timestamps share calendar validation and still reject invalid unique dates', t => {
  let passes=0;const exec=RegExp.prototype.exec;
  const spy=t.mock.method(RegExp.prototype,'exec',function(str){
    if(str===input.created_at)passes++;
    return exec.call(this,str);
  });
  assert.deepEqual(records.parseItemRecord({...input,archived_at:input.created_at}),{...input,archived_at:input.created_at});
  spy.mock.restore();
  assert.equal(passes,1);
  assert.throws(()=>records.parseItemRecord({...input,archived_at:'2001-02-29T00:00:00+00:00'}),/Invalid/);
});
test('fresh records need only one timestamp parse and retain precise seven/thirty-day transitions',t=>{
  const start=Date.parse(input.created_at)+1,day=86400000;
  const parse=Date.parse;let calls=0;
  const spy=t.mock.method(Date,'parse',function(...args){calls++;return parse(...args)});
  assert.equal(records.isSweepDue(input,start+day),false);
  spy.mock.restore();assert.equal(calls,1);
  assert.equal(records.isSweepDue(input,start+7*day-1),false);
  assert.equal(records.isSweepDue(input,start+7*day),true);
  const archived={...input,state:'archived',archived_at:input.created_at};
  assert.equal(records.isSweepDue(archived,start+30*day-1),false);
  assert.equal(records.isSweepDue(archived,start+30*day),true);
  for(const key of ['last_used_at','created_at','archived_at']){
    assert.equal(records.isSweepDue({...archived,[key]:'2037-01-01T00:00:00+00:00'},start+40*day),false);
  }
});
test('publication barriers compare every normalized v1 field without serializing the records',t=>{
  assert.equal(typeof records.sameRecord,'function');
  const spy=t.mock.method(JSON,'stringify',()=>assert.fail('encoded a record while comparing'));
  assert.equal(records.sameRecord(input,{...input}),true);
  for(const [key,value] of Object.entries(input)){
    assert.equal(records.sameRecord(input,{...input,[key]:value===null?'now':typeof value==='number'?value+1:value+'x'}),false,key);
  }
  spy.mock.restore();
});
test('fingerprinting a file uses one chunk buffer and preserves exact bytes past the chunk boundary',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'redmine-hash-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const data=Buffer.alloc(1024*1024+31,0x63);data[65536]=45;data[data.length-1]=0x31;
  const path=join(dir,'fixture');await writeFile(path,data);
  const fd=await open(path,'r');t.after(()=>fd.close());
  const alloc=Buffer.allocUnsafe;let full=0;
  const spy=t.mock.method(Buffer,'allocUnsafe',function(size){if(size>=65536)full++;return alloc(size)});
  try {
    assert.deepEqual(await fingerprint(fd.fd),{size:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex')});
  } finally {spy.mock.restore();await fd.close();}
  assert.ok(full<=1,'allocated '+full+' full chunk buffers');
});
test('repeated site URLs reuse their storage key and invalid URLs remain rejected',async t=>{
  const {siteStorageKey}=await import('../dist/storage/site-key.js?key-cache-test');
  const hash=crypto.createHash;let calls=0;
  const spy=t.mock.method(crypto,'createHash',function(...args){calls++;return hash.apply(this,args)});
  syncBuiltinESMExports();
  try{
    const urls=['https://local-a.invalid/r/','https://local-b.invalid/r'];
    const keys=urls.map(siteStorageKey);
    assert.notEqual(keys[0],keys[1]);for(let i=0;i<5;i++)assert.deepEqual(urls.map(siteStorageKey),keys);
    assert.throws(()=>siteStorageKey('https://user@local-a.invalid/r/'),/Invalid/);
    assert.equal(calls,2);
  }finally{spy.mock.restore();syncBuiltinESMExports();}
});

test('large fingerprints capture two file snapshots and batch complete reads', async t => {
  const fs = (await import('node:fs')).default;
  const dir = await mkdtemp(join(tmpdir(), 'redmine-batched-fingerprint-'));
  const path = join(dir, 'source');
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 31, 0x5e);
  bytes[65536] = 4; bytes[1048576] = 0;
  const expected = crypto.createHash('sha256').update(bytes).digest('hex');
  await writeFile(path, bytes);
  const fd = await open(path, 'r');
  let stats = 0, reads = 0;
  const stat = fs.fstatSync, read = fs.read;
  const statHook = t.mock.method(fs, 'fstatSync', function (target, ...options) {
    if (target === fd.fd) stats++;
    return stat.call(this, target, ...options);
  });
  const readHook = t.mock.method(fs, 'read', function (target, ...args) {
    if (target === fd.fd) {
      reads++;
      // A valid short read can precede more data at the next position.
      if (reads === 1) args[2] = Math.min(args[2], 1027);
    }
    return read.call(this, target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const { fingerprint } = await import('../dist/storage/posix-archive.js?fd-cost');
    assert.deepEqual(await fingerprint(fd.fd), { size: bytes.length, sha256: expected });
    assert.ok(reads < 20, 'issued ' + reads + ' reads for 2 MiB');
    assert.equal(stats, 2, 'one snapshot on each side of the hash');
  } finally {
    statHook.mock.restore(); readHook.mock.restore(); syncBuiltinESMExports();
    await fd.close(); await rm(dir, { recursive: true, force: true });
  }
});
