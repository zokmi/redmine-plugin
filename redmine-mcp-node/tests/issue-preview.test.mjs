import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatIssueDetail } from '../dist/issue-formatting.js';
import { attachUploads, issuePayload } from '../dist/issue-writes.js';
import { wrapUntrusted } from '../dist/formatting.js';

test('journal-only response skips issue fields and represents an empty history explicitly', () => {
  const detail = formatIssueDetail({
    id: 42, updated_on: '2026-11-30', journals: [],
    get description() { assert.fail('unrequested description was read'); },
    get attachments() { assert.fail('unrequested attachments were read'); },
  }, { journals_only: true, summary: false, journals_limit: 20, journals_offset: 0 });
  assert.deepEqual(detail, { id: 42, updated_on: '2026-11-30', journals_only: true, journals: [] });
});

test('long previews retain Python code-point lengths and prefixes without a full character array', (t) => {
  const prefix = 'x'.repeat(198) + '<😀';
  const description = prefix + '𠮷'.repeat(400) + '\ud800' + '尾'.repeat(100_000);
  const from = Array.from;
  t.mock.method(Array, 'from', function (input, ...args) {
    assert.notEqual(input === description, true, 'allocated an array for the whole description');
    return Reflect.apply(from, this, [input, ...args]);
  });
  const detail = formatIssueDetail({
    description,
    journals: [{ details: [{ old_value: description, new_value: '😀'.repeat(500) }] }],
  }, { summary: true, journals_limit: 1, journals_offset: 0 });
  assert.deepEqual(detail.description, { length: 100_601, preview: wrapUntrusted(prefix + '𠮷'.repeat(400)), truncated: true });
  assert.deepEqual(detail.journals[0].details[0].原值, { length: 100_601, preview: wrapUntrusted(prefix), truncated: true });
  assert.equal(detail.journals[0].details[0].新值, wrapUntrusted('😀'.repeat(500)));
});

test('description validation bounds its character count and still checks the entire submission', (t) => {
  const long = '驗收'.repeat(16000);
  const from = Array.from;
  t.mock.method(Array, 'from', function (input, ...args) {
    assert.ok(typeof input !== 'string' || input.length <= 20, 'counted the entire description');
    return Reflect.apply(from, this, [input, ...args]);
  });
  assert.equal(issuePayload({ description: long }).description, long);
  assert.throws(() => issuePayload({ description: '  ' + '🙂'.repeat(9) + '  ' }), /9 字/);
  const boundary = '🙂'.repeat(9) + '\ud800';
  assert.equal(issuePayload({ description: boundary }).description, boundary);
  assert.throws(() => issuePayload({ description: long + '\nh2. title' }), /textile/);
});

test('BMP and unpaired surrogate previews use exact UTF-16 offsets without a scalar loop', (t) => {
  const prefix = '文'.repeat(197) + '<\ud800>';
  const value = prefix + '尾'.repeat(1800);
  const codePointAt = String.prototype.codePointAt;
  t.mock.method(String.prototype, 'codePointAt', function (index) {
    assert.ok(this.valueOf() !== value, 'walked a preview without surrogate pairs');
    return codePointAt.call(this, index);
  });
  const detail = formatIssueDetail({
    description: value, journals: [{ details: [{ old_value: value }] }],
  }, { summary: true, journals_limit: 1, journals_offset: 0 });
  assert.deepEqual(detail.description, { length: 2000, preview: wrapUntrusted(value.slice(0, 600)), truncated: true });
  assert.deepEqual(detail.journals[0].details[0].原值, { length: 2000, preview: wrapUntrusted(prefix), truncated: true });
});

test('documents attached to a note skip Markdown scans while mixed uploads still embed images', (t) => {
  const notes = '驗收紀錄 '.repeat(4096) + '\n`capture.png`';
  const document = { token: 'doc', filename: 'report.png', content_type: 'application/pdf' };
  const replace = String.prototype.replace;
  const mock = t.mock.method(String.prototype, 'replace', function (...args) {
    assert.ok(this.valueOf() !== notes, 'scanned Markdown for a non-image attachment');
    return Reflect.apply(replace, this, args);
  });
  const payload = { notes };
  assert.equal(attachUploads(payload, [document]), 1);
  assert.equal(payload.notes, notes);
  mock.mock.restore();
  const mixed = { notes };
  const image = { token: 'img', filename: 'capture.png' };
  assert.equal(attachUploads(mixed, [document, image]), 2);
  assert.deepEqual(mixed.uploads, [document, image]);
  assert.equal(mixed.notes, notes + '\n\n![](capture.png)');
});
