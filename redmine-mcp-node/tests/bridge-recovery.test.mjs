import assert from 'node:assert/strict';
import test from 'node:test';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createForwarder} from '../dist/bridge-recovery.js';

const init = {jsonrpc: '2.0', method: 'initialize', id: 0, params: {}};
const ready = {jsonrpc: '2.0', method: 'notifications/initialized'};
const read = {jsonrpc: '2.0', method: 'tools/call', id: 1, params: {name: 'get_issue'}};

test('SDK 收到 404 後等待非同步 SSE 握手，再使用新工作階段', {timeout: 5000}, async () => {
  let session = 0;
  const requests = [];
  const replies = [];
  let received = Promise.withResolvers();
  const forward = createForwarder(() => new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
    async fetch(_url, options) {
      if (options.method === 'GET') return new Response(null, {status: 405});
      const message = JSON.parse(options.body);
      const id = new Headers(options.headers).get('mcp-session-id');
      requests.push([message.method, id]);
      if (message.method === 'initialize') session++;
      if (message.method === 'notifications/initialized') return new Response(null, {status: 202});
      if (id === '1') return new Response(null, {status: 404});
      const event = JSON.stringify({jsonrpc: '2.0', id: message.id, result: {}});
      return new Response('event: message\ndata: ' + event + '\n\n', {
        headers: {'content-type': 'text/event-stream', 'mcp-session-id': String(session)},
      });
    },
  }), message => { replies.push(message.id); received.resolve(); });
  await forward.current().start();
  await forward(init);
  await received.promise;
  received = Promise.withResolvers();
  await forward(ready);
  await forward(read);
  await received.promise;
  assert.deepEqual(replies, [0, 1]);
  assert.deepEqual(requests, [
    ['initialize', null], ['notifications/initialized', '1'], ['tools/call', '1'],
    ['initialize', null], ['notifications/initialized', '2'], ['tools/call', '2'],
  ]);
  await forward.current().close();
});

/** 模擬各次 HTTP 送出結果並記錄握手與回覆。 */
function fixture(errors, repair, timeout) {
  const sent = [], replies = [];
  const forward = createForwarder(() => ({
    async start() {},
    async close() {},
    async send(message) {
      sent.push(message);
      const code = errors.shift();
      if (code) throw Object.assign(new Error('sensitive'), {code});
      if ('id' in message) this.onmessage({jsonrpc: '2.0', id: message.id, result: {}});
    },
  }), msg => replies.push(msg), async () => {}, repair, timeout);
  return {forward, sent, replies};
}

test('失效的工作階段只重新握手一次，不回傳內部握手', async () => {
  const {forward, sent, replies} = fixture([0, 0, 404, 404]);
  await forward(init);
  await forward(ready);
  await Promise.all([forward(read), forward({...read, id: 2})]);
  assert.deepEqual(sent, [init, ready, read, {...read, id: 2}, init, ready, read, {...read, id: 2}]);
  assert.deepEqual(replies.map(r => r.id), [0, 1, 2]);
});

test('暫時性失敗有上限，後續請求仍可成功', async () => {
  const {forward, sent, replies} = fixture([503, 502, 'ECONNREFUSED']);
  await forward(read);
  assert.equal(sent.length, 3);
  assert.ok(replies[0].error);
  assert.doesNotMatch(JSON.stringify(replies), /sensitive/);
  await forward(read);
  assert.ok(replies[1].result);
});

test('授權失敗、未知操作或寫入不重試', async () => {
  for (const [code, name] of [[401, 'get_issue'], [403, 'get_issue'], [503, 'create_issue'], [404, 'update_issue'], [502, 'unknown']]) {
    const {forward, sent, replies} = fixture([code]);
    await forward({...read, params: {name}});
    assert.equal(sent.length, 1);
    assert.ok(replies[0].error);
  }
});

test('兩次 503 後仍可更新過期工作階段，連續 404 最多更新一次', async () => {
  for (const code of [0, 404]) {
    const {forward, sent, replies} = fixture([0, 0, 503, 503, 404, 0, 0, code]);
    await forward(init);
    await forward(ready);
    await forward(read);
    assert.deepEqual(sent, [init, ready, read, read, read, init, ready, read]);
    assert.equal(Boolean(replies[1].error), code === 404);
  }
});

test('服務拒絕連線時並行唯讀共用一次修復，舊 session 重新握手', async () => {
  let calls = 0;
  const {forward, sent, replies} = fixture([0, 0, 'ECONNREFUSED', 'ECONNREFUSED', 404, 404],
    async () => { calls++; });
  await forward(init);
  await forward(ready);
  await Promise.all([forward(read), forward({...read, id: 2})]);
  assert.equal(calls, 1);
  assert.equal(sent.filter(m => m === init).length, 2);
  assert.deepEqual(replies.map(r => r.id), [0, 1, 2]);
});

test('初始化修復失敗後冷卻期間不再送出且不洩漏原因', async () => {
  let calls = 0;
  const {forward, sent, replies} = fixture(Array(3).fill('ECONNREFUSED'),
    async () => { calls++; throw new Error('private diagnostic'); });
  await forward(init);
  await forward(read);
  assert.equal(calls, 1);
  assert.equal(sent.length, 1);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].error.code, -32000);
  assert.doesNotMatch(JSON.stringify(replies), /private diagnostic/);
});

test('診斷卡住時並行請求限時失敗，不重複啟動', async () => {
  let calls = 0;
  const {forward, sent, replies} = fixture(['ECONNREFUSED'], () => {
    calls++;
    return new Promise(() => {});
  }, 10);
  const guard = setTimeout(() => {}, 1000);
  try {
    await forward(init);
    await Promise.all([forward(read), forward({...read, id: 2})]);
    assert.equal(calls, 1);
    assert.equal(sent.length, 1);
    assert.equal(replies.filter(m => m.error).length, 3);
  } finally { clearTimeout(guard); }
});

test('寫入、未知操作及授權錯誤不啟動修復', async () => {
  let calls = 0;
  const {forward, sent} = fixture(['ECONNREFUSED', 'ECONNREFUSED', 401, 403], async () => { calls++; });
  for (const name of ['update_issue', 'other', 'get_issue', 'get_issue']) await forward({...read, params: {name}});
  assert.equal(calls, 0);
  assert.equal(sent.length, 4);
});

test('冷卻後寫入不能觸發診斷，唯讀須先驗證成功才恢復送出', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const {forward, sent, replies} = fixture(['ECONNREFUSED'], async () => {
    if (++calls < 3) throw new Error('PORT_OCCUPIED');
  });
  await forward(init);
  now += 30000;
  await forward({...read, params: {name: 'update_issue'}});
  assert.equal(calls, 1);
  await forward(read);
  assert.equal(calls, 2);
  assert.deepEqual(sent, [init]);
  now += 30000;
  await forward(init);
  assert.equal(calls, 3);
  assert.deepEqual(sent, [init, init]);
  assert.ok(replies.at(-1).result);
});
