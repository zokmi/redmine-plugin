import { test, after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';

// Never write the mocked upload receipts into a developer's service directory.
const home = mkdtempSync(join(tmpdir(),'attachment-receipts-'));
const previous = {HOME:process.env.HOME, USERPROFILE:process.env.USERPROFILE};
process.env.HOME = process.env.USERPROFILE = home;
after(() => {
  for (const [key,value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(home,{recursive:true,force:true});
});

test('tools/call reports the known Windows cache owner issue and hides other storage errors', async (t) => {
  const { AdministratorsOwnedItemError } = await import('../dist/storage/store.js');
  const settings = { sites: new Map([['one', { name: 'one', url: 'https://one.invalid',
    apiKey: 'fixture-key', maxAttachmentBytes: 100, allowInsecureHttp: false, attachmentUploadRoot: null }]]) };
  const store = {
    async stageDownload() { throw new AdministratorsOwnedItemError(); },
    async borrowSource(path) {
      if (path === 'legacy') throw new AdministratorsOwnedItemError();
      throw new Error('private path and internal failure');
    },
  };
  const server = createServer(settings, { attachmentStore: store, transportFactory: () => ({
    close() {}, async json() { return { status: 200, data: { attachment: { filename: 'file', content_url: 'https://one.invalid/file' } } }; },
  }) });
  const client = new Client({ name: 'owner-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b); await client.connect(a);
  for (const [name, args] of [['upload_attachment', { file_path: 'legacy' }], ['download_attachment', { attachment_id: 1 }]]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /owned by the Windows Administrators group/);
  }
  const unknown = await client.callTool({ name: 'upload_attachment', arguments: { file_path: 'unknown' } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /非預期錯誤/);
  assert.doesNotMatch(unknown.content[0].text, /private path/);
});

test('download publishes actual HTTP bytes through the Windows store', { skip: process.platform !== 'win32', timeout: 10000 }, async (t) => {
  const { createServer: httpServer } = await import('node:http');
  const { once } = await import('node:events');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openDirectory, createPrivateDirectory, closeHandle } = await import('../dist/storage/windows-handles.js');
  const { createWindowsAttachmentStore } = await import('../dist/storage/windows-store.js');
  const bytes = Buffer.from('actual attachment bytes\x00\xff', 'latin1');
  const http = httpServer((req, res) => {
    if (req.url === '/attachments/42.json') res.end(JSON.stringify({ attachment: { filename: 'sample.bin', content_url: `http://127.0.0.1:${http.address().port}/file` } }));
    else if (req.url === '/file') res.end(bytes);
    else res.writeHead(404).end();
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  t.after(() => { http.closeAllConnections(); return new Promise(resolve => http.close(resolve)); });
  const base = await mkdtemp(join(tmpdir(), 'rm-mcp-download-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const parent = openDirectory(base), root = createPrivateDirectory(parent, 'cache'); closeHandle(root); closeHandle(parent);
  const url = `http://127.0.0.1:${http.address().port}`;
  const settings = { sites: new Map([['one', { name: 'one', url, apiKey: 'local-key', maxAttachmentBytes: 100, allowInsecureHttp: true, attachmentUploadRoot: null }]]) };
  const store = createWindowsAttachmentStore({ root: join(base, 'cache') });
  const server = createServer(settings, { attachmentStore: store });
  const client = new Client({ name: 'test', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b); await client.connect(a);
  const result = await client.callTool({ name: 'download_attachment', arguments: { attachment_id: 42 } });
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
  assert.equal(result.structuredContent.bytes, bytes.length);
  assert.deepEqual(await readFile(result.structuredContent.path), bytes);
});

test('base64 image upload yields token and image reference', async (t) => {
  let uploads = 0;
  const settings = { sites: new Map([['one', { name: 'one', url: 'https://one.invalid', apiKey: 'key', maxAttachmentBytes: 100, allowInsecureHttp: false, attachmentUploadRoot: null }]]) };
  const server = createServer(settings, { transportFactory: () => ({ close() {}, async upload(name, bytes) { uploads++; assert.equal(name, 'image.png'); assert.equal(bytes.length, 8); return { status: 201, data: { upload: { token: 'token' } } }; } }) });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b); await client.connect(a);
  const result = await client.callTool({ name: 'upload_attachment', arguments: { content_base64: 'iVBORw0KGgo=', filename: 'image.jpg' } });
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
  assert.equal(result.structuredContent.token, 'token');
  assert.equal(result.structuredContent.filename, 'image.png');
  assert.equal(result.structuredContent.markdown, '![](image.png)');
  assert.equal(uploads, 1);
});

test('failed download discards staged output', async (t) => {
  const { Writable } = await import('node:stream');
  let discarded = 0, published = 0;
  const settings = { sites: new Map([['one', { name: 'one', url: 'https://one.invalid', apiKey: 'key', maxAttachmentBytes: 100, allowInsecureHttp: false, attachmentUploadRoot: null }]]) };
  const store = { async stageDownload() { return { writer: new Writable({ write(chunk, enc, cb) { cb(); } }) }; }, async discard() { discarded++; }, async publish() { published++; return 'bad'; } };
  const server = createServer(settings, { attachmentStore: store, transportFactory: () => ({ close() {}, async json() { return { status: 200, data: { attachment: { filename: 'x.png', content_url: 'https://one.invalid/x' } } }; }, async download() { throw new Error('interrupted'); } }) });
  const client = new Client({ name: 'test', version: '1' }); const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); }); await server.connect(b); await client.connect(a);
  const result = await client.callTool({ name: 'download_attachment', arguments: { attachment_id: 1 } });
  assert.equal(result.isError, true); assert.equal(discarded, 1); assert.equal(published, 0);
});

test('aborting while finalizing a download discards the stage', async () => {
  const { Writable } = await import('node:stream');
  const controller = new AbortController(); let discarded = 0, published = 0;
  const writer = new Writable({ write(_chunk, _enc, cb) { cb(); }, final() { controller.abort(); } });
  const handlers = await directHandlers({ json: async () => ({ data: { attachment: { content_url: 'https://one.invalid/file', filename: 'file' } } }), download: async (_url, output) => { output.write('data'); return 4; }, store: { async stageDownload() { return { writer }; }, async publish() { published++; }, async discard() { discarded++; writer.destroy(); } } });
  await assert.rejects(handlers.get('download_attachment')({ attachment_id: 2, site: null }, controller.signal));
  assert.equal(discarded, 1); assert.equal(published, 0);
});

test('upload rejects non-image base64 and over-limit images before transport', async (t) => {
  let uploads = 0;
  const settings = { sites: new Map([['one', { name: 'one', url: 'https://one.invalid', apiKey: 'key', maxAttachmentBytes: 7, allowInsecureHttp: false, attachmentUploadRoot: null }]]) };
  const server = createServer(settings, { transportFactory: () => ({ close() {}, async upload() { uploads++; } }) });
  const client = new Client({ name: 'test', version: '1' }); const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); }); await server.connect(b); await client.connect(a);
  for (const content_base64 of ['dGVzdA==', 'iVBORw0KGgo=', 'not-base64']) {
    assert.equal((await client.callTool({ name: 'upload_attachment', arguments: { content_base64 } })).isError, true);
  }
  assert.equal(uploads, 0);
});

async function directHandlers({ names = ['one'], json, upload, download, store, max = 100 } = {}) {
  const { registerAttachments } = await import('../dist/tools/attachments.js');
  const handlers = new Map();
  const settings = Object.fromEntries(names.map((name) => [name, { settings: { name, url: `https://${name}.invalid`, maxAttachmentBytes: max, attachmentUploadRoot: 'allowed' }, transport: { json: (...args) => json(name, ...args), upload, download } }]));
  const sites = { resolve: () => new Map(Object.entries(settings)), resolveForWrite: () => ['one', settings.one] };
  registerAttachments({ register(def, handler) { handlers.set(def.name, handler); } }, sites, store ?? {});
  return handlers;
}

test('base64 size check occurs before scanning excessive invalid tail', async () => {
  const handlers = await directHandlers({ max: 8 });
  await assert.rejects(handlers.get('upload_attachment')({ file_path: null, content_base64: 'A'.repeat(10000) + '!', site: null, filename: null }, new AbortController().signal), /超過/);
});

test('file upload recognizes legacy MIME and returns image references', async () => {
  let count = 0;
  const handlers = await directHandlers({ store: { async borrowSource(path, max, root) { assert.equal(root, 'allowed'); return Buffer.from('file'); } }, upload: async () => { count++; return { data: { upload: { token: 't' } } }; } });
  for (const [file_path, expected] of [['x.svg', 'image/svg+xml'], ['x.tiff', 'image/tiff'], ['x.csv', 'text/csv']]) {
    const result = await handlers.get('upload_attachment')({ file_path, content_base64: null, site: null, filename: null }, new AbortController().signal);
    assert.equal(result.content_type, expected); assert.equal(result.token, 't');
    assert.equal(result.markdown, expected.startsWith('image/') ? `![](${file_path})` : undefined);
  }
  assert.equal(count, 3);
});

test('no hits retain per-site error details', async () => {
  const { TransportError } = await import('../dist/transport.js');
  const handlers = await directHandlers({ names: ['one', 'two'], json: async (name) => { throw new TransportError(name === 'one' ? 'not_found' : 'network', name === 'one' ? 'missing' : 'connection failed'); } });
  await assert.rejects(handlers.get('download_attachment')({ attachment_id: 2, site: null }, new AbortController().signal), /two：connection failed/);
});

test('cancel after download discards without publishing', async () => {
  let discarded = 0, published = 0; const controller = new AbortController();
  const handlers = await directHandlers({ json: async () => ({ data: { attachment: { content_url: 'https://one.invalid/file', filename: 'file' } } }), download: async () => { controller.abort(); return 1; }, store: { async stageDownload() { return { writer: {} }; }, async publish() { published++; return 'path'; }, async discard() { discarded++; } } });
  await assert.rejects(handlers.get('download_attachment')({ attachment_id: 2, site: null }, controller.signal));
  assert.equal(discarded, 1); assert.equal(published, 0);
});

test('base64 accepts Python whitespace and data URI', async () => {
  const handlers = await directHandlers({ upload: async () => ({ data: { upload: { token: 't' } } }) });
  const result = await handlers.get('upload_attachment')({ file_path: null, content_base64: '\u0085data:image/png;base64, iVBO\u001cRw0K Ggo=\n', site: null, filename: 'x' }, new AbortController().signal);
  assert.equal(result.filename, 'x.png'); assert.equal(result.bytes, 8);
});

test('large image decoding lets a queued attachment query finish before transport upload', async () => {
  const raw = Buffer.alloc(2 * 1024 * 1024);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(raw);
  const encoded = raw.toString('base64');
  const calls = [];
  const handlers = await directHandlers({
    max: raw.length,
    json: async () => ({ data: { issue: { attachments: [] } } }),
    upload: async (_name, bytes) => {
      calls.push('upload');
      assert.deepEqual(bytes, raw);
      return { data: { upload: { token: 'ok' } } };
    },
  });
  const signal = new AbortController().signal;
  const query = new Promise((resolve, reject) => setImmediate(() => {
    handlers.get('list_attachments')({ issue_id: 1, site: 'one' }, signal)
      .then(() => { calls.push('query'); resolve(); }, reject);
  }));
  const wrapped = 'data:image/png;base64,' + encoded.match(/.{1,77}/g).join('\u0085');
  await Promise.all([handlers.get('upload_attachment')({ content_base64: wrapped }, signal), query]);
  assert.deepEqual(calls, ['query', 'upload']);
});

test('large upload cancellation and malformed padding never reach the transport', async () => {
  const raw = Buffer.alloc(1024 * 1024, 0);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(raw);
  const encoded = raw.toString('base64');
  let uploads = 0;
  const handlers = await directHandlers({ max: raw.length, upload: async () => {
    uploads++; return { data: { upload: { token: 'unexpected' } } };
  } });
  const upload = handlers.get('upload_attachment');
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await assert.rejects(upload({ content_base64: encoded }, controller.signal), { name: 'AbortError' });
  for (const invalid of [encoded + 'A', encoded.slice(0, 65535) + '=' + encoded.slice(65536), encoded + '\uFEFF']) {
    await assert.rejects(upload({ content_base64: invalid }, new AbortController().signal), /base64/);
  }
  assert.equal(uploads, 0);
});

test('cancel during staging skips transport and discards', async () => {
  let discarded = 0, downloads = 0; const controller = new AbortController();
  const handlers = await directHandlers({ json: async () => ({ data: { attachment: { content_url: 'https://one.invalid/file' } } }), download: async () => { downloads++; return 1; }, store: { async stageDownload() { controller.abort(); return { writer: {} }; }, async discard() { discarded++; } } });
  await assert.rejects(handlers.get('download_attachment')({ attachment_id: 2, site: null }, controller.signal));
  assert.equal(discarded, 1); assert.equal(downloads, 0);
});

test('loading attachment tools and uploading common images leave the MIME database on demand', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  // Isolate from earlier file uploads in this test process by importing a fresh module.
  const path = require.resolve('mime-types');
  const previous = require.cache[path];
  delete require.cache[path];
  try {
    const { registerAttachments } = await import('../dist/tools/attachments.js?attachment-cold-start');
    const handlers = new Map();
    const target = { settings: {maxAttachmentBytes:10}, transport: {upload:async () => ({data:{upload:{token:'ok'}}})} };
    registerAttachments({register(def, handler) { handlers.set(def.name, handler); }},
      {resolveForWrite: () => ['one', target]}, {borrowSource: async () => Buffer.from('x')});
    for (const [suffix, type] of Object.entries({PNG:'png',jpg:'jpeg',JPEG:'jpeg',gif:'gif',webp:'webp'})) {
      const result = await handlers.get('upload_attachment')({file_path:'picture.'+suffix},new AbortController().signal);
      assert.equal(result.content_type, 'image/'+type);
    }
    assert.ok(!require.cache[path], 'loaded MIME tables for a known image extension');
  } finally {
    if (previous) require.cache[path] = previous;
  }
});

test('a named attachment lookup handles mixed rows with one output pass', async () => {
  const files = Array.from({ length: 512 }, (_, i) => i % 8 ? { filename: 'other' } : null);
  files[1] = { filename: 'hit', id: 4 }; files[2] = { filename: 'hit', id: 2 };
  const handlers = await directHandlers({ json: async () => ({ data: { issue: { attachments: files } } }) });
  // Reading Redmine's array must not require an intermediate array of all valid rows.
  Object.defineProperty(files, 'filter', { value() { throw new Error('copied all metadata'); } });
  const result = await handlers.get('list_attachments')({ issue_id: 1, filename: 'hit' }, new AbortController().signal);
  assert.deepEqual(result.sites.one.attachments.map(x => x.id), [4, 2]);
  assert.equal(result.sites.one.total_attachments, 448);
});

test('upload uses the last component across slash styles and preserves image suffix selection', async () => {
  const handlers = await directHandlers({ upload: async (name) => {
    assert.equal(name, 'screen.png'); return { data: { upload: { token: 'ok' } } };
  } });
  const result = await handlers.get('upload_attachment')({ content_base64: 'iVBORw0KGgo=', filename: 'a\\b/c\\...scr<een.jpg..' }, new AbortController().signal);
  assert.equal(result.filename, 'screen.png');
});


test('partial download errors preserve numeric site order and special names as own JSON keys', async () => {
  const { TransportError } = await import('../dist/transport.js');
  const { Writable } = await import('node:stream');
  const handlers = await directHandlers({
    names: ['one', '11', '2', '__proto__'],
    json: async name => {
      if (name !== 'one') throw new TransportError('network', 'offline');
      return { data: { attachment: { filename: 'file', content_url: 'https://one.invalid/f' } } };
    },
    download: async () => 0,
    store: { async stageDownload() { return { writer: new Writable({ write(_c, _e, done) { done(); } }) }; },
      async publish() { return 'file'; } },
  });
  const result = await handlers.get('download_attachment')({ attachment_id: 1 }, new AbortController().signal);
  assert.deepEqual(Object.keys(result.site_errors), ['2', '11', '__proto__']);
  assert.equal(result.site_errors.__proto__, 'offline');
});

test('attachment projections and pagination use matching rows per site and preserve duplicate filenames', async () => {
  const rows = [null, {id:2,filename:'other'}, false, {id:3,filename:'<x>'}, [], {id:5,filename:'<x>',author:{id:1,name:'<member>'}}, {id:7,filename:'<x>'}];
  const tools = await directHandlers({json: async () => ({data:{issue:{attachments:rows}}})});
  const list = async opts => (await tools.get('list_attachments')({issue_id:1,...opts}, new AbortController().signal)).sites.one;
  const original = await list({});
  assert.deepEqual(await list({fields:null,limit:null,offset:0}), original);
  const page = await list({fields:['id','author'],filename:'<x>',limit:1,offset:1});
  assert.deepEqual(page, {total_attachments:4,matched_attachments:3,next_offset:2,attachments:[{id:5,author:'&lt;member&gt; (#1)'}]});
  assert.deepEqual(await list({fields:['filename'],filename:'<x>',limit:2,offset:page.next_offset}),
    {total_attachments:4,matched_attachments:3,attachments:[{filename:original.attachments[1].filename}]});
  assert.deepEqual(await list({fields:['id'],offset:Number.MAX_SAFE_INTEGER}), {total_attachments:4,attachments:[]});
});

test('image upload recognizes only complete magic bytes and preserves dotted filename interiors', async () => {
  const tools = await directHandlers({upload:async()=>({data:{upload:{token:'t'}}})});
  const call = (data,filename) => tools.get('upload_attachment')({content_base64:Buffer.from(data,'hex').toString('base64'),filename},new AbortController().signal);
  const dots = '.'.repeat(3000);
  for(const [hex,ext] of [['89504e470d0a1a0a','png'],['ffd8ff','jpg'],['474946383761','gif'],['474946383961','gif'],['524946460000000057454250','webp']]){
    assert.equal((await call(hex,'..a'+dots+'b.x..')).filename, 'a'+dots+'b.'+ext);
    await assert.rejects(call(hex.slice(0,-2),'x'), /只接受/);
  }
  await assert.rejects(call('c74946383961','x'), /只接受/);
});

test('attachment count and table outputs preserve per-site filtering, order and wrappers', async () => {
  const rows = [{id:7,filename:'hit'}, null, {id:8,filename:'other'}, {id:9,filename:'hit'}];
  const handlers = await directHandlers({ names:['one','two'], json: async () => ({ data:{ issue:{ attachments:rows } } }) });
  const list = (args) => handlers.get('list_attachments')({issue_id:1, ...args}, new AbortController().signal);
  const args = {filename:'hit', fields:['filename','id'], limit:1, offset:1};
  const named = await list(args), table = await list({...args,output:'table'});
  assert.deepEqual(table.columns, ['filename','id']);
  for (const key of ['one','two']) {
    const row = named.sites[key].attachments[0];
    assert.deepEqual(table.sites[key], {total_attachments:3, matched_attachments:2, attachments:[[row.filename,9]]});
  }
  const counts = await list({...args,output:'count',offset:999});
  assert.deepEqual(counts.sites.one, {total_attachments:3,matched_attachments:2});
  const missing = await list({filename:'nope',output:'count'});
  assert.deepEqual(missing.sites.two, {total_attachments:3,matched_attachments:0});
});

test('large base64 blocks preserve bytes across raw and normalized boundaries', async () => {
  const bytes = Buffer.alloc(220000);
  for (let i=0;i<bytes.length;i++) bytes[i]=i%251;
  bytes.write('GIF89a',0,'latin1');
  let uploaded=0;
  const handlers = await directHandlers({max:bytes.length, upload: async (_name,data) => {
    assert.deepEqual(data,bytes); uploaded++; return {data:{upload:{token:'ok'}}};
  }});
  const image=bytes.toString('base64'), signal=new AbortController().signal;
  for(const cut of [0,65535,65536,65537,131071]) {
    const wrapped=image.slice(0,cut)+'\u0085'+image.slice(cut);
    const receipt = await handlers.get('upload_attachment')({content_base64:wrapped},signal);
    assert.equal('sha256' in receipt, false);
  }
  assert.equal(uploaded,5);
  await assert.rejects(handlers.get('upload_attachment')({content_base64:'data:;base64,data:;base64,'+image.slice(0,12)},signal),/base64/);
});

test('attachment IDs keep filtered pagination and do not read formatted fields', async () => {
  const rows = [{id:2,filename:'other'}, {id:4,filename:'hit'}, null, {filename:'hit'}, {id:8,filename:'hit'}];
  for (const row of rows.filter(Boolean)) Object.defineProperty(row,'author',{get(){throw new Error('unrequested field');}});
  const tools = await directHandlers({json:async () => ({data:{issue:{attachments:rows}}})});
  const list = (args) => tools.get('list_attachments')({issue_id:1,output:'ids',filename:'hit',fields:['author'],...args},new AbortController().signal);
  const first = await list({limit:2});
  assert.deepEqual(first.sites.one,{total_attachments:4,matched_attachments:3,next_offset:2,attachments:[4,null]});
  assert.ok(!('columns' in first));
  assert.deepEqual((await list({limit:2,offset:2})).sites.one.attachments,[8]);
});

test('unrecognized plain images are rejected before allocating the decoded payload', async t => {
  const tools = await directHandlers({max:60000});
  const encoded = Buffer.alloc(32768, 63).toString('base64');
  const alloc = Buffer.allocUnsafe;
  const spy = t.mock.method(Buffer, 'allocUnsafe', size => {
    assert.ok(size < 32768, 'allocated the invalid payload');
    return alloc(size);
  });
  try {
    await assert.rejects(tools.get('upload_attachment')({content_base64:encoded},new AbortController().signal), /只接受/);
  } finally { spy.mock.restore(); }
});
