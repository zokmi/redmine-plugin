import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { reserve } from '../dist/write-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeWrite } from '../dist/safe-write.js';
import { TransportError } from '../dist/transport.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'redmine-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = { account: 3, timestamp: '2026-12-14T00:00:00Z', reads: 0 };
  const target = {
    settings: { url: 'https://north.invalid/', apiKey: 'secret-key' },
    transport: { async json(method, path) {
      assert.equal(method, 'GET');
      if (path === '/users/current.json') return { data: { user: { id: state.account } } };
      state.reads++;
      return { data: { issue: { id: 7, updated_on: state.timestamp } } };
    } },
  };
  const op = { siteName: 'north', tool: 'update_issue', id: 7, target, directory,
    issue: { notes: 'private-note', status_id: 2 }, signal: new AbortController().signal };
  const options = { idempotency_key: 'unique-operation', expected_updated_on: state.timestamp };
  return { op, state, options };
}

test('expired receipts can be reused but abandoned and uncertain operations stay blocked', async t => {
  const { op } = await fixture(t);
  const now = Date.now();
  const stale = await reserve('stale', 'hash', op.directory);
  (await reserve('sent', 'hash', op.directory)).finish('sent', 7);
  (await reserve('unknown', 'hash', op.directory)).finish('unknown');
  t.mock.method(Date, 'now', () => now + 8 * 86400000);
  try {
    assert.equal((await reserve('stale', 'hash', op.directory)).prior.status, 'unknown');
    assert.equal((await reserve('unknown', 'hash', op.directory)).prior.status, 'unknown');
    (await reserve('sent', 'hash', op.directory)).finish('release');
  } finally {
    stale.finish('unknown');
  }
});

test('another process cannot take a live claim and its completed receipt survives exit', async t => {
  const { op } = await fixture(t);
  const held = await reserve('held', 'hash', op.directory);
  const moduleUrl = new URL('../dist/write-ledger.js', import.meta.url).href;
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { reserve } from ${JSON.stringify(moduleUrl)};
      import assert from 'node:assert/strict';
      const dir = process.argv[1];
      const duplicate = await reserve('held', 'hash', dir);
      assert.equal(duplicate.prior.status, 'in_progress');
      (await reserve('done', 'other', dir)).finish('sent', 123);
      await reserve('crash', 'unfinished', dir);
    `, op.directory], { stdio: 'pipe' });
    assert.equal((await reserve('done', 'other', op.directory)).prior.id, 123);
    assert.equal((await reserve('crash', 'unfinished', op.directory)).prior.status, 'in_progress');
  } finally {
    held.finish('release');
  }
});

test('concurrent claim, changed content, durable replay before precheck, site and user isolation', async t => {
  const { op, options, state } = await fixture(t);
  let count = 0;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const send = async () => { count++; started.resolve(); await release.promise; return { updated: true }; };
  const first = safeWrite(op, options, send);
  await started.promise;
  assert.equal((await safeWrite(op, options, send)).status, 'in_progress');
  release.resolve();
  assert.equal((await first).status, 'sent');
  state.timestamp = '2026-12-15T00:00:00Z';
  const replay = await safeWrite({ ...op, issue: { status_id: 2, notes: 'private-note' } }, options, send);
  assert.equal(replay.replayed, true);
  assert.equal(replay.id, 7);
  assert.equal(state.reads, 1);
  await assert.rejects(safeWrite({ ...op, issue: { status_id: 1 } }, options, send), /不同內容/);
  assert.equal(count, 1);
  state.account++;
  assert.equal((await safeWrite(op, options, send)).status, 'conflict');
  state.timestamp = options.expected_updated_on;
  await safeWrite(op, options, send);
  op.target.settings.url = 'https://south.invalid/';
  await safeWrite(op, options, send);
  assert.equal(count, 3);
  const bytes = await readFile(join(op.directory, 'operations.sqlite'));
  assert.doesNotMatch(bytes.toString(), /private-note|unique-operation|secret-key/);
});

test('after dispatch non-JSON 401/403 retain an unknown receipt across tools and processes', async t => {
  const { op } = await fixture(t);
  const probes = [];
  for (const tool of ['create_issue','update_issue','add_issue_note']) {
    for (const status of [401,403]) {
      const request = { ...op, tool, id: tool === 'create_issue' ? undefined : 7 };
      const options = { dry_run:false, idempotency_key:tool + status };
      let sends = 0;
      const send = async () => { sends++; throw new TransportError('challenge','secret-key',status); };
      const result = await safeWrite(request, options, send);
      assert.equal(result.status,'unknown');
      assert.equal(result.error_code,'challenge');
      assert.equal(result.http_status,status);
      assert.ok(!JSON.stringify(result).includes('secret-key'));
      assert.equal((await safeWrite(request,options,send)).status,'unknown');
      assert.equal(sends,1);
      probes.push({ tool, id: request.id, options });
    }
  }
  const url = new URL('../dist/safe-write.js', import.meta.url).href;
  execFileSync(process.execPath,['--input-type=module','-e',`
    import { safeWrite } from ${JSON.stringify(url)};
    import assert from 'node:assert/strict';
    let sends = 0;
    for (const {tool,id,options} of JSON.parse(process.argv[2])) {
      const result = await safeWrite({tool,id,siteName:'north',directory:process.argv[1],
        target:{settings:{url:'https://north.invalid/'},transport:{json:async()=>({data:{user:{id:3}}})}},
        signal:new AbortController().signal,issue:{notes:'private-note',status_id:2}},options,
        async()=>{sends++;return {id:7}});
      assert.equal(result.status,'unknown');
    }
    assert.equal(sends,0);
  `,op.directory,JSON.stringify(probes)],{stdio:'pipe'});
});

test('precheck challenge releases an unused key and confirmed API denial permits corrected retry', async t => {
  const { op, options } = await fixture(t);
  const json = op.target.transport.json;
  op.target.transport.json = async (method,path) => {
    if (path.startsWith('/issues/')) throw new TransportError('challenge','secret-key',403);
    return json(method,path);
  };
  let sends = 0;
  const send = async () => { sends++; return {updated:true}; };
  assert.equal((await safeWrite(op,options,send)).status,'precheck_failed');
  assert.equal(sends,0);
  op.target.transport.json = json;
  await assert.rejects(safeWrite(op,options,async()=>{throw new TransportError('auth','denied',403)}),/denied/);
  assert.equal((await safeWrite(op,options,send)).status,'sent');
  assert.equal(sends,1);
});

test('timeout blocks retries, rejected requests release the key, failed verification preserves success', async t => {
  const { op, options } = await fixture(t);
  let attempts = 0;
  const send = async () => { attempts++; throw new Error('timeout'); };
  for (let i = 0; i < 2; i++) assert.equal((await safeWrite(op, options, send)).status, 'unknown');
  assert.equal(attempts, 1);
  options.idempotency_key = 'other';
  await assert.rejects(safeWrite(op, options, async () => { throw new TransportError('validation','invalid',422); }), /invalid/);
  const verified = { error: 'read failed' };
  const result = await safeWrite(op, options, async () => ({ updated: true, verified }));
  assert.equal(result.status, 'sent');
  assert.deepEqual(result.verified, verified);
  assert.equal((await safeWrite(op, options, send)).replayed, true);
  assert.equal(attempts, 1);
});

test('preview never claims the key, failed storage blocks dispatch, missing create ID stays unknown', async t => {
  const { op, options } = await fixture(t);
  op.tool = 'create_issue';
  delete op.id;
  delete options.expected_updated_on;
  op.issue = { subject: 'new' };
  const send = async () => ({ id: null });
  const blocked = { ...op, directory: import.meta.filename };
  assert.equal((await safeWrite(blocked, { ...options, dry_run: true }, send)).status, 'preview');
  await assert.rejects(safeWrite(blocked, options, send), /操作紀錄/);
  assert.equal((await safeWrite(op, options, send)).status, 'unknown');
  assert.equal((await safeWrite(op, options, async () => ({ id: 44 }))).status, 'unknown');
});
