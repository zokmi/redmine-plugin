import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatIssueDetail } from '../dist/issue-formatting.js';
import { attachUploads, issuePayload, verifyPayload } from '../dist/issue-writes.js';
import { formatIssueSection } from '../dist/issue-section.js';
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

test('a description without any possible heading can return absence before splitting paragraphs', t => {
  const body = '驗收紀錄，版本 2026-12。\r\n'.repeat(128);
  const match = String.prototype.match;
  t.mock.method(String.prototype, 'match', function (pattern) {
    assert.ok(this.valueOf() !== body, 'materialized every line in a heading-free description');
    return match.call(this, pattern);
  });
  const section = description => formatIssueSection({id: 7, description}, '驗收');
  assert.deepEqual(section(body), {id: 7, updated_on: null, section_status: 'not_found'});
  for (const heading of ['   ## 驗收', 'h2(foo). 驗收', '驗收\r   ---']) {
    assert.equal(section(body + '\r\n' + heading + '\r內文').section_status, 'found');
  }
  assert.equal(section('## 其他\rh2. 驗收').section_status, 'mixed_format');
});

test('ordinary numeric custom field IDs bypass Unicode digit conversion', t => {
  const codePointAt = String.prototype.codePointAt;
  const mock = t.mock.method(String.prototype, 'codePointAt', function (index) {
    assert.ok(!/^[0-9]$/.test(this.valueOf()), 'walked the Unicode digit table for an ASCII ID');
    return codePointAt.call(this, index);
  });
  const payload = key => issuePayload({description: null, custom_fields: {[key]: '內容'}}).custom_fields;
  assert.deepEqual(payload('00217'), [{id: 217, value: '內容'}]);
  mock.mock.restore();
  assert.deepEqual(payload('  +２_١٧  '), [{id: 217, value: '內容'}]);
  for (const invalid of ['9007199254740992', '21x7', '１２__３']) assert.throws(() => payload(invalid), /custom_fields/);
});

test('an identical Redmine description verifies before allocating normalized copies', t => {
  const text = ' 既有說明\r\n'.repeat(512);
  const replace = String.prototype.replace;
  const mock = t.mock.method(String.prototype, 'replace', function (...args) {
    assert.ok(this.valueOf() !== text, 'normalized an exact round trip');
    return replace.apply(this, args);
  });
  const verify = (sent, actual) => verifyPayload({description: sent}, {description: actual});
  assert.deepEqual(verify(text, text), {applied: ['description'], ignored: [], unchecked: []});
  mock.mock.restore();
  assert.deepEqual(verify('說明\r\n完成 ', ' 說明\n完成'), {applied: ['description'], ignored: [], unchecked: []});
  assert.equal(verify('說明\r\n完成', '說明\n未完成').ignored[0].field, 'description');
});

test('bullet lists and hash identifiers cannot be headings', t => {
  const body = '- 追蹤 #51\n   - 待辦\n#12345\n=======x\n'.repeat(300);
  const match = String.prototype.match;
  t.mock.method(String.prototype, 'match', function(pattern) {
    assert.ok(this.valueOf() !== body, 'split a list with no heading syntax');
    return match.call(this, pattern);
  });
  const section = description => formatIssueSection({description}, '驗收');
  assert.equal(section(body).section_status, 'not_found');
  for (const ending of ['\r\n   ### 驗收', '\nh3{color:red}. 驗收', '\r驗收\r===\t']) {
    assert.equal(section(body + ending).section_status, 'found');
  }
});

test('mixed headings end the section scan as soon as both formats are established', t => {
  const tail = '這一行毋須解析\n';
  const replace = String.prototype.replace;
  t.mock.method(String.prototype, 'replace', function(...args) {
    assert.ok(this.valueOf() !== tail, 'parsed content after a conclusive mixed-format result');
    return replace.apply(this, args);
  });
  for (const prefix of ['# 同名\n## 同名\nh2. 其他\n', 'h1. 標題\r\n同名\r\n---\r\n']) {
    assert.deepEqual(formatIssueSection({description: prefix + tail.repeat(100)}, '同名'),
      {id: null, updated_on: null, section_status: 'mixed_format'});
  }
});

test('a sparse astral character preserves exact previews without visiting the entire scalar tail', t => {
  const body = '文'.repeat(599) + '🚀\ud800' + '尾'.repeat(12000);
  const codePointAt = String.prototype.codePointAt;
  let visits = 0;
  t.mock.method(String.prototype, 'codePointAt', function(index) {
    if (this.valueOf() === body) visits++;
    return codePointAt.call(this, index);
  });
  const {description} = formatIssueDetail({description: body}, {summary: true, journals_limit: 1, journals_offset: 0});
  assert.deepEqual(description, {length: 12601, preview: wrapUntrusted('文'.repeat(599) + '🚀'), truncated: true});
  assert.ok(visits <= 600, 'walked the whole long tail');
});

test('a section lookup streams the description and preserves multi-line Setext source offsets', t => {
  const padding = 'unused prose and a Chinese label 課程\r\n'.repeat(4000);
  const body = '## Earlier\r\n' + padding + '\n  First   \rSecond\n---\r\n後續！\r' + '## Done';
  const wholeMatch = String.prototype.match;
  t.mock.method(String.prototype, 'match', function (pattern) {
    assert.notEqual(this.valueOf() === body, true, 'allocated all lines before reading any heading');
    return wholeMatch.call(this, pattern);
  });
  const result = formatIssueSection({id:2, description:body}, 'First Second');
  assert.deepEqual(result, {id:2, updated_on:null, section_status:'found', start_line:4003, end_line:4006,
    content:wrapUntrusted('  First   \rSecond\n---\r\n後續！\r')});
  assert.equal(formatIssueSection({description:'## x\rh2. y\r'+padding}, 'x').section_status, 'mixed_format');
});

test('compact journal tables preserve first occurrence order without serializing previews to price references', t => {
  const body = '文'.repeat(800);
  const raw = {journals:[{details:[{old_value:'',new_value:body},{old_value:body,new_value:''}]}]};
  const stringify = JSON.stringify;
  t.mock.method(JSON,'stringify',function(value,...rest){
    if (typeof value === 'string' || value?.truncated) assert.fail('serialized a wrapped value just to estimate savings');
    return stringify(value,...rest);
  });
  const page=formatIssueDetail(raw,{summary:false,journals_limit:20,journals_offset:0,compact_journal_values:true});
  assert.equal(page.journal_detail_values[0],wrapUntrusted(''));
  assert.equal(page.journal_detail_values[1].length,800);
  assert.deepEqual(page.journals[0].details.map(d=>[d.原值_ref,d.新值_ref]),[[0,1],[1,0]]);
});

test('repeated long journal previews remain independent within one call', () => {
  const s='資料'.repeat(800);
  const raw={journals:[{details:[{old_value:s,new_value:s}]}]};
  const result=formatIssueDetail(raw,{summary:false,journals_limit:20,journals_offset:0});
  const detail=result.journals[0].details[0];
  assert.deepEqual(detail.原值,detail.新值); detail.原值.preview='changed';
  assert.notEqual(detail.新值.preview,'changed');
});

async function issueReadTools(request) {
  const {registerIssues} = await import('../dist/tools/issues.js');
  const {createSiteRegistry} = await import('../dist/sites.js');
  const registry = createSiteRegistry({sites:new Map([['one',{name:'one',url:'https://example.invalid',apiKey:'fixture'}]])},()=>({json:request,close(){}}));
  const calls = new Map();
  registerIssues({register(def,handler){calls.set(def.name,async input=>{
    const args=Object.fromEntries(Object.entries(def.fields).map(([key,field])=>[key,field.read(input[key],key)]));
    return handler(args,new AbortController().signal);
  });}},registry);
  return calls;
}

test('journal column reads retain pagination and allow a different projection on the same snapshot', async () => {
  const journals=Array.from({length:4}, (_,i)=>({id:i+1,user:{id:9,name:'<U>'},created_on:'today',
    notes:'<note'+i+'>',details:[{name:'large',old_value:'s'.repeat(501),new_value:'s'.repeat(501)}]}));
  let gets=0;
  const tools=await issueReadTools(async()=>{gets++;return {status:200,data:{issue:{id:1,updated_on:'D',journals}}};});
  const read=async extra=>(await tools.get('get_issue')({issue_id:1,site:'one',include:['journals'],journals_only:true,journals_limit:2,...extra})).sites.one;
  const first=await read({journal_fields:['notes'],compact_journal_values:true});
  assert.deepEqual(first.journals,[{id:3,notes:wrapUntrusted('<note2>')},{id:4,notes:wrapUntrusted('<note3>')}]);
  assert.equal(first.journals_total,4);assert.equal(first.journals_next_offset,2);assert.equal(first.journal_detail_values,undefined);
  const next=await read({journal_fields:['user','created_on'],journals_snapshot:first.journals_snapshot,journals_offset:2});
  assert.deepEqual(next.journals,[1,2].map(id=>({id,user:'&lt;U&gt; (#9)',created_on:'today'})));assert.equal(gets,1);
  assert.deepEqual((await read({journal_fields:['id']})).journals,[{id:3},{id:4}]);
  const empty=await read({journal_fields:['details'],journals_offset:20});
  assert.deepEqual(empty.journals,[]);assert.equal(empty.journals_total,4);
  await assert.rejects(read({journal_fields:['notes'],include:null}),/include.*journals/);
});
