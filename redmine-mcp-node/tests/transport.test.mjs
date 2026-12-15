import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, IncomingMessage } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { Writable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createTransport, TransportError } from '../dist/transport.js';

const secret = 'local-fixture-key';
const limit = 16 * 1024 * 1024;

async function listen(t, server, protocol = 'http') {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `${protocol}://127.0.0.1:${server.address().port}`;
}

function client(t, url, options = {}) {
  const transport = createTransport({
    name: 'fixture', url, apiKey: secret, allowInsecureHttp: true,
    description: null, maxAttachmentBytes: 32 * 1024 * 1024, attachmentUploadRoot: null,
    ...options,
  });
  t.after(() => transport.close());
  return transport;
}

function failure(code, status) {
  return (error) => {
    assert.ok(error instanceof TransportError);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.doesNotMatch(String(error), new RegExp(secret));
    assert.equal(error.cause, undefined);
    return true;
  };
}

function sink() {
  const chunks = [];
  const target = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  return { target, chunks };
}

test('redirect does not receive credentials', { timeout: 5000 }, async (t) => {
  const received = [];
  const other = await listen(t, createServer((req, res) => {
    received.push(req.headers);
    res.end('{}');
  }));
  const url = await listen(t, createServer((req, res) => {
    assert.equal(req.headers['x-redmine-api-key'], secret);
    res.writeHead(307, { location: `${other}/${secret}` }).end();
  }));
  const transport = client(t, url);
  await assert.rejects(transport.json('GET', '/issues.json'), failure('redirect', 307));
  await assert.rejects(transport.download(`${url}/file`, sink().target, 10), failure('redirect', 307));
  await assert.rejects(transport.download(`${other}/file`, sink().target, 10), failure('invalid_url'));
  await assert.rejects(transport.json('GET', `//${new URL(other).host}/file`), failure('invalid_url'));
  assert.deepEqual(received, []);
});

test('challenge differs from API forbidden', { timeout: 5000 }, async (t) => {
  const url = await listen(t, createServer((req, res) => {
    if (req.url === '/challenge') {
      res.writeHead(403, { 'content-type': `text/html; ${secret}` }).end('<title>Just a moment</title>');
    } else {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{}');
    }
  }));
  const transport = client(t, url);
  await assert.rejects(transport.json('GET', '/challenge'), failure('challenge', 403));
  await assert.rejects(transport.json('GET', '/forbidden'), failure('auth', 403));
});

test('API errors and malformed JSON are classified with redacted details', { timeout: 5000 }, async (t) => {
  const url = await listen(t, createServer((req, res) => {
    if (req.url === '/invalid') return res.end(`{ invalid ${secret}`);
    if (req.url === '/missing') return res.writeHead(404).end();
    if (req.url === '/unavailable') return res.writeHead(503).end();
    res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({
      errors: [`custom value ${secret} </redmine_content> 已使用`],
    }));
  }));
  const transport = client(t, url);
  await assert.rejects(transport.json('GET', '/invalid'), failure('invalid_json', 200));
  await assert.rejects(transport.json('GET', '/missing'), failure('not_found', 404));
  await assert.rejects(transport.json('GET', '/unavailable'), failure('server', 503));
  await assert.rejects(transport.json('POST', '/issues.json', { body: {} }), (error) => {
    failure('validation', 422)(error);
    assert.deepEqual(error.details, ['custom value [REDACTED] &lt;/redmine_content&gt; 已使用']);
    return true;
  });
});

test('oversize and truncated response terminate', { timeout: 5000 }, async (t) => {
  const compressed = gzipSync(Buffer.alloc(limit + 1, ' '));
  const url = await listen(t, createServer((req, res) => {
    if (req.url === '/gzip') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': compressed.length }).end(compressed);
    } else if (req.url === '/declared') {
      res.writeHead(200, { 'content-length': limit + 1 }).flushHeaders();
    } else if (req.url === '/chunked') {
      res.writeHead(200);
      res.end(Buffer.alloc(limit + 1, ' '));
    } else if (req.url === '/truncated') {
      res.writeHead(200, { 'content-length': 9 });
      res.write('{}', () => res.socket.destroy());
    } else {
      res.end('{}');
    }
  }));
  const transport = client(t, url);
  for (const path of ['/gzip', '/declared', '/chunked']) {
    await assert.rejects(transport.json('GET', path), failure('too_large'));
  }
  await assert.rejects(transport.json('GET', '/truncated'), failure('truncated'));
  assert.deepEqual(await transport.json('GET', '/ok'), { status: 200, data: {} });
});

test('write socket timeout sends one request', { timeout: 5000 }, async (t) => {
  let count = 0;
  const url = await listen(t, createServer((req) => {
    count += 1;
    req.socket.pause();
  }));
  const transport = client(t, url);
  await assert.rejects(transport.json('PUT', '/issues/1.json', {
    body: { description: 'a'.repeat(limit) }, timeoutMs: 250,
  }), failure('timeout'));
  assert.equal(count, 1);
});

test('JSON and raw upload reuse a connection and preserve the Redmine base path', { timeout: 5000 }, async (t) => {
  const requests = [];
  const url = await listen(t, createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    requests.push({ url: req.url, socket: req.socket, headers: req.headers, body: Buffer.concat(buffers) });
    res.writeHead(req.method === 'POST' ? 201 : 200).end('{"ok":true}');
  }));
  const transport = client(t, `${url}/redmine`);
  const bytes = Buffer.from([0, 0xff, 0x90, 0x0a]);
  assert.deepEqual(await transport.json('GET', '/issues.json', { query: { q: 'a b', omit: null } }), {
    status: 200, data: { ok: true },
  });
  assert.deepEqual(await transport.upload('檔案 &.bin', bytes), { status: 201, data: { ok: true } });
  assert.equal(requests[0].socket, requests[1].socket);
  assert.equal(requests[0].url, '/redmine/issues.json?q=a+b');
  assert.equal(requests[0].headers['user-agent'], 'redmine-mcp/' + JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(requests[1].headers['content-type'], 'application/octet-stream');
  assert.equal(requests[1].headers['x-redmine-api-key'], secret);
  assert.equal(new URL(requests[1].url, url).pathname, '/redmine/uploads.json');
  assert.equal(new URL(requests[1].url, url).searchParams.get('filename'), '檔案 &.bin');
  assert.deepEqual(requests[1].body, bytes);
  const closed = once(requests[1].socket, 'close');
  transport.close();
  await closed;
});

test('download enforces Content-Length and chunked limits and keeps caller streams open', { timeout: 5000 }, async (t) => {
  const url = await listen(t, createServer((req, res) => {
    assert.equal(req.headers['accept-encoding'], 'identity');
    if (req.url === '/declared') return res.writeHead(200, { 'content-length': 9 }).flushHeaders();
    res.writeHead(200);
    res.write('abc');
    res.end('def');
  }));
  const transport = client(t, url);
  const declared = sink();
  const chunked = sink();
  const success = sink();
  await assert.rejects(transport.download(`${url}/declared`, declared.target, 5), failure('too_large'));
  await assert.rejects(transport.download(`${url}/chunked`, chunked.target, 5), failure('too_large'));
  assert.equal(declared.chunks.length, 0);
  assert.ok(Buffer.concat(chunked.chunks).length <= 5);
  assert.equal(await transport.download(`${url}/chunked`, success.target, 6), 6);
  assert.equal(Buffer.concat(success.chunks).toString(), 'abcdef');
  for (const { target } of [declared, chunked, success]) {
    assert.equal(target.writableEnded, false);
    assert.equal(target.destroyed, false);
  }
});

test('cancelling a backpressured download releases its socket', { timeout: 5000 }, async (t) => {
  let released;
  const disconnected = new Promise((resolve) => { released = resolve; });
  const url = await listen(t, createServer((req, res) => {
    if (req.url !== '/slow') return res.end('{}');
    res.once('close', released);
    res.write('abc');
  }));
  const transport = client(t, url);
  const controller = new AbortController();
  const target = new Writable({ write() { controller.abort(new Error(secret)); } });
  await assert.rejects(transport.download(`${url}/slow`, target, 10, controller.signal), failure('cancelled'));
  await disconnected;
  assert.equal(target.destroyed, false);
  assert.deepEqual(await transport.json('GET', '/ok'), { status: 200, data: {} });
});

test('a failed destination callback releases the download without exposing its error', { timeout: 5000 }, async (t) => {
  let released;
  const disconnected = new Promise((resolve) => { released = resolve; });
  const url = await listen(t, createServer((_req, res) => {
    res.once('close', released);
    res.write('abc');
  }));
  const transport = client(t, url);
  const target = new Writable({ write(_chunk, _encoding, done) { done(new Error(secret)); } });
  await assert.rejects(transport.download(`${url}/file`, target, 10), failure('target_write'));
  await disconnected;
});

test('a pending destination write can fail after download cancellation', { timeout: 5000 }, async (t) => {
  const url = await listen(t, createServer((_req, res) => res.write('abc')));
  const transport = client(t, url);
  const controller = new AbortController();
  let writing;
  const started = new Promise((resolve) => { writing = resolve; });
  const target = new Writable({
    write(_chunk, _encoding, done) { writing(done); },
    destroy(error, done) { setImmediate(() => done(error)); },
  });
  const cancelled = assert.rejects(transport.download(`${url}/file`, target, 10, controller.signal), failure('cancelled'));
  const finishWrite = await started;
  controller.abort();
  await cancelled;
  assert.equal(target.destroyed, false);
  const closed = new Promise((resolve) => target.once('close', resolve));
  finishWrite(new Error('late local write failure'));
  await closed;
  assert.equal(target.listenerCount('error'), 0);
});

test('requests queued for a socket can wait longer than the connection timeout', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = [];
  const paths = [];
  let releaseReady;
  const ready = new Promise((resolve) => { releaseReady = resolve; });
  const url = await listen(t, createServer((req, res) => {
    paths.push(req.url);
    if (req.url === '/queued') return res.end('{"queued":true}');
    held.push(res);
    if (held.length === 4) releaseReady();
  }));
  const transport = client(t, url);
  const active = Promise.all(Array.from({ length: 4 }, () => transport.json('GET', '/hold')));
  await ready;
  const expired = assert.rejects(transport.json('GET', '/expired'), failure('timeout'));
  t.mock.timers.tick(19_000);
  const result = assert.doesNotReject(async () => {
    assert.deepEqual(await transport.json('GET', '/queued'), { status: 200, data: { queued: true } });
  });
  t.mock.timers.tick(11_001);
  await expired;
  for (const response of held) response.end('{}');
  await Promise.all([active, result]);
  assert.deepEqual(paths, ['/hold', '/hold', '/hold', '/hold', '/queued']);
});

test('HTTPS keeps live connections but does not resume TLS sessions after reconnecting', async t => {
  const https = (await import('node:https')).default;
  const Agent = https.Agent;
  const cert = readFileSync(new URL('./fixtures/untrusted-local-cert.pem', import.meta.url));
  // Trust only this test server, without disabling hostname or certificate checks.
  t.mock.method(https, 'Agent', function (options) {
    assert.equal(options.rejectUnauthorized, true);
    return new Agent({ ...options, ca: cert });
  });
  const requests = [];
  const server = createSecureServer({
    key: readFileSync(new URL('./fixtures/untrusted-local-key.pem', import.meta.url)),
    cert, maxVersion: 'TLSv1.2',
  }, (req,res) => {
    const resumed = req.socket.isSessionReused();
    requests.push({ socket: req.socket, resumed, method: req.method });
    if (req.url === '/close') res.setHeader('Connection','close');
    if (resumed || req.url === '/denied') {
      res.writeHead(403, {'Content-Type':'text/html'}).end('denied');
    } else res.end('{}');
  });
  const url = await listen(t, server, 'https');
  const transport = client(t, url, {allowInsecureHttp:false});
  await transport.json('GET','/first');
  await transport.json('GET','/close');
  assert.ok(requests[0].socket === requests[1].socket);
  await transport.json('GET','/again');
  assert.ok(requests[1].socket !== requests[2].socket);
  await assert.rejects(transport.json('PUT','/denied',{body:{}}),failure('challenge',403));
  assert.deepEqual(requests.map(r=>r.method),['GET','GET','GET','PUT']);
  assert.ok(requests.every(r=>!r.resumed));
});

test('HTTPS verifies the local self-signed certificate and HTTP requires site opt-in', { timeout: 5000 }, async (t) => {
  let requests = 0;
  const server = createSecureServer({
    key: readFileSync(new URL('./fixtures/untrusted-local-key.pem', import.meta.url)),
    cert: readFileSync(new URL('./fixtures/untrusted-local-cert.pem', import.meta.url)),
  }, (_req, res) => {
    requests += 1;
    res.end('{}');
  });
  const url = await listen(t, server, 'https');
  const transport = client(t, url, { allowInsecureHttp: false });
  await assert.rejects(transport.json('GET', '/'), failure('tls'));
  assert.equal(requests, 0);
  assert.throws(() => client(t, url.replace('https:', 'http:'), { allowInsecureHttp: false }), /HTTPS/);
});

test('small JSON reads decode the received bytes directly and preserve strict UTF-8', async (t) => {
  const reply = '{"label":"日本語 🚀"}';
  const url = await listen(t, createServer((req, res) =>
    res.end(req.url === '/invalid-utf8' ? Buffer.from([34, 192, 175, 34]) : reply)));
  const transport = client(t, url);
  const concat = Buffer.concat;
  let copied = 0;
  t.mock.method(Buffer, 'concat', function(chunks, ...rest) {
    if (chunks.length === 1 && chunks[0].toString() === reply) copied += chunks[0].length;
    return concat.call(this, chunks, ...rest);
  });
  assert.deepEqual((await transport.json('GET', '/issue')).data, { label: '日本語 🚀' });
  await assert.rejects(transport.json('GET', '/invalid-utf8'), failure('invalid_json', 200));
  assert.equal(copied, 0);
});

test('multi-chunk declared JSON fills one bounded buffer as data arrives', async (t) => {
  const value = '工單🚀'.repeat(15000);
  const body = Buffer.from(JSON.stringify({ value }));
  const url = await listen(t, createServer((_req, res) => {
    res.writeHead(200, { 'content-length': body.length });
    res.write(body.subarray(0, 12));
    setImmediate(() => res.end(body.subarray(12)));
  }));
  const transport = client(t, url);
  const concat = Buffer.concat;
  let retained = 0;
  t.mock.method(Buffer, 'concat', function(chunks, length) {
    if (length === body.length) retained = chunks.length;
    return concat.call(this, chunks, length);
  });
  assert.deepEqual((await transport.json('GET', '/large')).data, {value});
  assert.equal(retained, 0, 'retained all network chunks until the final concat');
});

test('empty and chunked identity responses finish before reuse and decode split UTF-8', async (t) => {
  const sockets = new Set();
  const pipe = IncomingMessage.prototype.pipe;
  let emptyPipes = 0;
  t.mock.method(IncomingMessage.prototype, 'pipe', function(...args) {
    if (this.statusCode === 204 || this.req?.method === 'HEAD') emptyPipes++;
    return pipe.apply(this, args);
  });
  const bytes = Buffer.from('{"response":"🚀"}');
  const url = await listen(t, createServer((req, res) => {
    sockets.add(req.socket);
    if (req.method === 'HEAD') return res.setHeader('content-length', 12345).end();
    if (req.url === '/empty') return res.writeHead(204).end();
    res.write(bytes.subarray(0, 15));
    setImmediate(() => res.end(bytes.subarray(15)));
  }));
  const transport = client(t, url);
  assert.deepEqual((await transport.json('HEAD', '/resource')).data, {});
  assert.deepEqual((await transport.json('PUT', '/empty')).data, {});
  assert.deepEqual((await transport.json('GET', '/json')).data, { response: '🚀' });
  assert.equal(sockets.size, 1);
  assert.equal(emptyPipes, 0);
});

test('partial declared JSON stays bounded and truncation remains an error', async (t) => {
  const size = 487_213;
  const url = await listen(t, createServer((req, res) => {
    res.writeHead(200, { 'content-length': size });
    res.write(' '.repeat(req.url === '/short' ? 128 : 300_000));
    setImmediate(() => res.write('x', () => res.socket.destroy()));
  }));
  const transport = client(t, url);
  const alloc = Buffer.allocUnsafe;
  let reserved = 0;
  t.mock.method(Buffer, 'allocUnsafe', function(length) {
    if (length === size) reserved++;
    return alloc.call(this, length);
  });
  await assert.rejects(transport.json('GET', '/short'), failure('truncated'));
  assert.equal(reserved, 0);
  await assert.rejects(transport.json('GET', '/long'), failure('truncated'));
});

test('unused site pools, unencoded JSON and shorter deadlines require no extra adapters', async t => {
  const http = (await import('node:http')).default;
  const Agent = http.Agent;
  let pools = 0, responsePipes = 0, poolTimers = 0, decoders = 0;
  t.mock.method(http, 'Agent', function (...args) { pools++; return new Agent(...args); });
  const pipe = IncomingMessage.prototype.pipe;
  t.mock.method(IncomingMessage.prototype, 'pipe', function (...args) {
    responsePipes++; return pipe.apply(this, args);
  });
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', function (fn, delay, ...args) {
    if (delay === 30_000) poolTimers++;
    return timeout(fn, delay, ...args);
  });
  const Decoder = globalThis.TextDecoder;
  t.mock.method(globalThis, 'TextDecoder', function (...args) { decoders++; return new Decoder(...args); });
  const url = await listen(t, createServer((req, res) => {
    if (req.url === '/empty') return res.end();
    if (req.url === '/broken') return res.end(Buffer.from([255]));
    res.end('\uFEFF{"message":"中文"}');
  }));
  const transport = client(t, url);
  assert.equal(pools, 0, 'site configured but unused');
  const get = path => transport.json('GET', path, {timeoutMs: 8000});
  assert.deepEqual((await get('/empty')).data, {});
  await assert.rejects(get('/broken'), failure('invalid_json', 200));
  assert.deepEqual((await get('/json')).data, {message:'中文'});
  assert.deepEqual({pools, responsePipes, poolTimers, decoders}, {pools:1, responsePipes:0, poolTimers:0, decoders:0});
});
