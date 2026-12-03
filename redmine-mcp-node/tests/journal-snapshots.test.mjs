import assert from 'node:assert/strict';
import test from 'node:test';
import { journalSnapshots } from '../dist/journal-snapshots.js';

test('snapshot entry, byte and age limits keep the current page available', async (t) => {
  const cache = journalSnapshots({});
  const site = {};
  t.after(() => cache.invalidate(site));
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const key = { site, issueId: 42, includes: 'journals' };
  const signal = new AbortController().signal;
  const format = () => ({journals_next_offset: 1});
  const save = async (notes = '') => cache.page(key, null, signal,
    async () => ({journals: [{id: 1, notes}, {id: 2}]}), format);
  const read = async token => cache.page(key, token, signal, () => assert.fail('unexpected GET'), format);

  const tokens = [];
  for (let i = 0; i < 33; i++) tokens.push((await save()).journals_snapshot);
  await assert.rejects(read(tokens[0]), /快照/);
  assert.equal((await read(tokens[1])).journals_snapshot, tokens[1]);
  const large = '字'.repeat(9 * 1024 * 1024);
  const first = (await save(large)).journals_snapshot;
  const second = (await save(large)).journals_snapshot;
  assert.ok(first && second);
  await assert.rejects(read(first), /快照/);
  assert.deepEqual(await save(large + large), {journals_next_offset: 1});
  assert.equal((await read(second)).journals_snapshot, second);
  now = 60_001;
  await assert.rejects(read(second), /快照/);
});

test('discarded malformed journals still count toward the original snapshot size limit', async (t) => {
  const cache = journalSnapshots({});
  const site = {};
  t.after(() => cache.invalidate(site));
  const first = await cache.page({ site, issueId: 7, includes: 'journals' }, null, new AbortController().signal,
    async () => ({ journals: [{ id: 1 }, 'x'.repeat(17 * 1024 * 1024), { id: 2 }] }),
    () => ({ journals_next_offset: 1 }));
  assert.deepEqual(first, { journals_next_offset: 1 });
});

test('snapshot admission rejects the minimum retained size before reading oversized collections', async t => {
  const cache = journalSnapshots({}), site = {}, signal = new AbortController().signal;
  t.after(() => cache.invalidate(site));
  const query = {site, issueId: 1, includes:'journals'};
  const save = extra => cache.page(query, null, signal, async () => ({ journals:[{}], ...extra }), () => ({journals_next_offset:1}));
  const slots = new Array(1024 * 1024);
  Object.defineProperty(slots, 0, { get: () => assert.fail('read oversized array') });
  assert.deepEqual(await save({slots}), {journals_next_offset:1});
  const fields = Object.fromEntries(Array.from({length:128}, (_,i) => ['field'+i,1]));
  Object.defineProperty(fields, 'field0', { get: () => assert.fail('read oversized dictionary') });
  assert.deepEqual(await save({marker:'x'.repeat(16 * 1024 * 1024 - 1024), fields}), {journals_next_offset:1});
  assert.ok((await save({empty:{values:[{}, [], {}]}})).journals_snapshot);
});

test('one timer expires adjacent snapshots without expiring newer reads', async t => {
  const cache = journalSnapshots({}), site = {};
  t.after(() => cache.invalidate(site));
  let now = 0;
  const timers = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    timers.push({fn,delay});
    return {unref(){return this;}};
  });
  const query = {site,issueId:1,includes:'journals'};
  const page = token => cache.page(query, token, new AbortController().signal,
    async () => ({journals:[{},{}]}), () => ({journals_next_offset:1}));
  const first = (await page(null)).journals_snapshot;
  now = 50;
  const second = (await page(null)).journals_snapshot;
  assert.deepEqual(timers.map(t => t.delay), [60_000]);
  now = 60_000;
  timers[0].fn();
  assert.deepEqual(timers.map(t => t.delay), [60_000, 50]);
  await assert.rejects(page(first), /快照/);
  assert.equal((await page(second)).journals_snapshot, second);
  now += 50;
  timers[1].fn();
  await assert.rejects(page(second), /快照/);
});
