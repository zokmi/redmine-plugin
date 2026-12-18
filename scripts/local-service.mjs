import {readToken} from './mcp-auth-header.mjs';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { createInterface } from 'node:readline';

const host = '127.0.0.1';
const [python, portArgument = '18765'] = process.argv.slice(2);
const port = Number(portArgument);
// The supervisor consumes one line. Leaving stdin active prevents POSIX shutdown
// when the launcher keeps its end of the pipe open.
async function readStartupToken() {
  const lines = createInterface({input: process.stdin});
  try {
    return (await lines[Symbol.asyncIterator]().next()).value;
  } finally {
    lines.close();
    process.stdin.destroy();
  }
}
const localToken = process.argv.at(-1) === '--token-stdin' ? await readStartupToken() : readToken();
if (!python || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Usage: node local-service.mjs <python executable> [port]');
}
if (!/^[A-Za-z0-9_-]{32,}$/.test(localToken)) {
  throw new Error('Local credential must contain at least 32 URL-safe characters.');
}

const expected = Buffer.from(`Bearer ${localToken}`);
const allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`]);
const allowedOrigins = new Set([...allowedHosts].map(value => `http://${value}`));
const workerToken = randomBytes(32).toString('hex');
let worker;
let workerPort;
let startupTimeout;
let restartTimeout;
let stopping = false;

function end(response, status, headers) {
  response.writeHead(status, headers);
  response.end();
}

function forwardedHeaders(headers) {
  const copy = { ...headers };
  const connectionHeaders = (copy.connection ?? '').toLowerCase().split(',');
  for (const name of [
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', ...connectionHeaders,
  ]) {
    delete copy[name.trim()];
  }
  return copy;
}

const server = createServer((incoming, outgoing) => {
  let upstream;
  const abort = () => {
    upstream?.destroy();
    if (!outgoing.destroyed) outgoing.destroy();
  };
  incoming.on('aborted', abort);
  incoming.on('error', abort);
  incoming.on('close', () => { if (!incoming.complete) abort(); });
  if (incoming.url !== '/mcp') return end(outgoing, 404);
  const auth = incoming.headersDistinct.authorization ?? [];
  const supplied = Buffer.from(auth[0] ?? '');
  if (auth.length !== 1 || supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)) {
    if (!workerPort) return end(outgoing, 503);
    return end(outgoing, 401, { 'www-authenticate': 'Bearer' });
  }

  const origins = incoming.headersDistinct.origin ?? [];
  if (incoming.headersDistinct.host?.length !== 1 || !allowedHosts.has(incoming.headers.host) ||
      origins.length > 1 || (origins.length === 1 && !allowedOrigins.has(origins[0]))) {
    return end(outgoing, 403);
  }
  if (!workerPort) return end(outgoing, 503);

  const headers = forwardedHeaders(incoming.headers);
  delete headers.host;
  delete headers.origin;
  headers.authorization = `Bearer ${workerToken}`;
  upstream = request({
    host, port: workerPort, path: '/mcp', method: incoming.method, headers,
  }, response => {
    outgoing.writeHead(response.statusCode, forwardedHeaders(response.headers));
    response.on('error', () => outgoing.destroy());
    response.pipe(outgoing);
  });
  outgoing.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (outgoing.headersSent) outgoing.destroy();
    else if (!outgoing.destroyed) end(outgoing, 502);
  });
  incoming.pipe(upstream);
});

function stop(message) {
  if (stopping) return;
  stopping = true;
  clearTimeout(startupTimeout);
  clearTimeout(restartTimeout);
  if (message) {
    console.error(message);
    process.exitCode = 1;
  }
  server.close();
  server.closeAllConnections();
  worker?.kill();
}

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
server.on('error', error => stop(`無法監聽 ${host}:${port} (${error.code})`));
function startWorker() {
  const env = {...process.env};
  delete env.REDMINE_MCP_LOCAL_TOKEN;
  delete env.REDMINE_MCP_WORKER_TOKEN;
  env.PYTHONUTF8 = '1';
  worker = spawn(python, ['-u', '-m', 'redmine_mcp.local_worker'], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  worker.stdin.on('error', () => {}); // A failed spawn or early exit also closes the pipe.
  worker.stdin.write(workerToken + '\n');
  worker.on('error', error => console.error(`Redmine worker 錯誤 (${error.code})`));
  worker.on('exit', () => {
    workerPort = undefined;
    clearTimeout(startupTimeout);
  });
  worker.on('close', (code, signal) => {
    workerPort = undefined;
    clearTimeout(startupTimeout);
    worker = undefined;
    if (stopping) return;
    console.error(`Redmine worker 已結束 (${code ?? signal})，2 秒後重啟`);
    restartTimeout = setTimeout(startWorker, 2_000);
  });
  const child = worker;
  function abortStartup(message) {
    console.error(message);
    child.kill();
  }
  startupTimeout = setTimeout(() => abortStartup('Redmine worker 啟動逾時'), 90_000);
  const lines = createInterface({ input: worker.stdout });
  lines.once('line', line => {
    const readyPort = Number(line);
    if (!/^\d+$/.test(line) || readyPort < 1 || readyPort > 65535) {
      abortStartup('Redmine worker 回傳無效連接埠');
      return;
    }
    workerPort = readyPort;
    clearTimeout(startupTimeout);
    console.log(`Redmine MCP Node.js listening at http://${host}:${port}/mcp`);
  });
}

server.listen(port, host, startWorker);
