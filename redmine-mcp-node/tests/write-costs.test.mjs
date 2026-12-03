import assert from 'node:assert/strict';
import test from 'node:test';
import { attachUploads, issuePayload, uncheckedFields, verifyPayload } from '../dist/issue-writes.js';
import { pythonRepr, wrapUntrusted } from '../dist/formatting.js';

test('valid dates skip diagnostic quoting, invalid input still escapes markup', t => {
  const value = '2024-02-29', includes = String.prototype.includes;
  const spy = t.mock.method(String.prototype, 'includes', function(...args) {
    assert.notEqual(this.valueOf(), value, 'quoted a valid date');
    return includes.apply(this, args);
  });
  assert.equal(issuePayload({description:null, start_date:value}).start_date, value);
  spy.mock.restore();
  assert.throws(() => issuePayload({description:null, start_date:'<bad>'}), /&lt;bad&gt;/);
  assert.throws(() => issuePayload({description:null, start_date:'2023-02-29'}), /有效日期/);
});

test('new image names skip Markdown scans on plain notes while quoted filenames still get embedded', t => {
  const text = '紀錄\n其餘內容\n'.repeat(200);
  const replace = String.prototype.replace;
  const spy = t.mock.method(String.prototype, 'replace', function(...args) {
    assert.notEqual(this.valueOf(), text, 'stripped Markdown for a name absent from the source');
    return replace.apply(this, args);
  });
  const image = {filename:'new.png',token:'abc'};
  const first = {notes:text};
  attachUploads(first,[image,image]);
  assert.equal(first.notes, text.trimEnd()+'\n\n![](new.png)');
  spy.mock.restore();
  const code = {notes:'~~~\nnew.png\n~~~'};
  attachUploads(code,[image]); assert.ok(code.notes.endsWith('![](new.png)'));
  const prose = {notes:'參見 new.png'};
  attachUploads(prose,[image]); assert.equal(prose.notes,'參見 new.png');
});

test('single field verification reads the last matching field without materializing the catalogue', () => {
  const record = {id:9, get value(){ assert.fail('read an unrelated field'); }};
  const payload = { custom_fields: [{id:2,value:'last'}] };
  const result = verifyPayload(payload, {custom_fields:[record,{id:2,value:'earlier'},null,{id:2,value:'last'},record]});
  assert.deepEqual(result,{applied:['custom_fields'],ignored:[],unchecked:[]});
  assert.deepEqual(verifyPayload(payload,{custom_fields:[record]}).ignored,
    [{field:'custom_field_2',sent:wrapUntrusted('last'),actual:null}]);
});

test('equal multiselect values verify without building a Python representation', t => {
  const sent = Array.from({length:550}, (_,i)=>'值'+i), actual=sent.slice();
  Object.defineProperty(sent,'map',{ configurable:true, value:()=>assert.fail('formatted an equal multiselect') });
  const verify = value => verifyPayload({custom_fields:[{id:7,value:sent}]},{custom_fields:[{id:7,value}]});
  assert.deepEqual(verify(actual).applied,['custom_fields']);
  delete sent.map;
  assert.equal(verify(actual.reverse()).ignored.length,1);
});

test('warning representations skip escape passes on plain text and preserve Python quoting', t => {
  const plain='說明'.repeat(500);
  const replace=String.prototype.replaceAll;
  const spy=t.mock.method(String.prototype,'replaceAll',function(...args) {
    assert.notEqual(this.valueOf(),plain,'ran escape passes on ordinary text');
    return replace.apply(this,args);
  });
  assert.equal(pythonRepr(plain), "'"+plain+"'");
  spy.mock.restore();
  assert.equal(pythonRepr("it's"), '"it\'s"');
  assert.equal(pythonRepr('a\\\n\t\x7f'), "'a\\\\\\n\\t\\x7f'");
});

test('removing inline code can join parts of an image name regardless of upload order', () => {
  const notes = 'logo.png: photo' + String.fromCharCode(96) + 'hint' + String.fromCharCode(96) + '.png';
  const logo = { filename: 'logo.png', token: 'abc' };
  const photo = { filename: 'photo.png', token: 'def' };
  for (const images of [[photo], [photo, logo], [logo, photo]]) {
    const payload = { notes };
    attachUploads(payload, images);
    assert.equal(payload.notes, notes);
  }
});

test('compact verification checks all values while suppressing large mismatch echoes', () => {
  const sent = '作業紀錄'.repeat(300), actual = '先前內容'.repeat(300);
  const verified = verifyPayload({description:sent, status_id:1, notes:'a'}, {description:actual,status:{id:1}}, true);
  assert.deepEqual(verified, {applied:['status_id'], ignored:[{field:'description'}], unchecked:['notes']});
  assert.ok(!JSON.stringify(verified).includes(sent));
});

test('multi-field verification only reads requested values and uses the last duplicate', () => {
  const other = {id:9,get value(){ assert.fail('read unrelated custom field'); }};
  const result = verifyPayload({custom_fields:[{id:2,value:'last'}, {id:3,value:'yo'}]},
    {custom_fields:[other,{id:2,value:'first'},null,{id:3,value:'yo'},{id:2,value:'last'},other]});
  assert.deepEqual(result, {applied:['custom_fields'],ignored:[],unchecked:[]});
});

test('image names with long dotted stems keep their extension without splitting the full name', t => {
  const filename = 'attachment' + '.a'.repeat(1024) + '.png';
  const split = String.prototype.split;
  t.mock.method(String.prototype,'split',function(...args){
    assert.notEqual(this.valueOf(),filename);
    return split.apply(this,args);
  });
  const payload = {notes:'見附件'};
  attachUploads(payload,[{token:'demo',filename}]);
  assert.ok(payload.notes.endsWith('![](' + filename + ')'));
});

test('standalone unchecked-field classification and custom ID equality preserve existing callers', () => {
  assert.deepEqual(uncheckedFields({uploads:[],notes:'n',subject:'s'}),['notes','uploads']);
  const custom_fields = [{id:'4',value:'x'}, {id:4,value:'y'}];
  assert.deepEqual(verifyPayload({custom_fields},{custom_fields}).ignored,[]);
});
