import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {serviceToken} from './local-token.mjs';
import {createForwarder} from './bridge-recovery.js';
import {recoverInstalledService} from './doctor.js';

// Forward MCP messages without registering a second Redmine server or opening another port.
const token = serviceToken();
if (!token || !/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error('Missing local credential');
const local = new StdioServerTransport();
const forward = createForwarder(() => new StreamableHTTPClientTransport(new URL('http://127.0.0.1:18765/mcp'), {
  requestInit: {headers: {Authorization: 'Bearer ' + token}, redirect: 'error'},
}), message => { void local.send(message).catch(() => stop(true)); },
undefined, process.platform === 'win32' ? recoverInstalledService : undefined);
let isClosing = false;
/** 關閉目前使用中的遠端工作階段及本機管線。 */
async function stop(failed = false) {
  if (isClosing) return;
  isClosing = true;
  if (failed) console.error('Redmine MCP transport failed. Run doctor.');
  const remote = forward.current();
  try {
    if (remote.sessionId) await remote.terminateSession();
  } catch { /* Service may already be unavailable. */ }
  await remote.close();
  await local.close();
  process.exit(failed ? 1 : 0);
}
local.onmessage = message => { void forward(message).catch(() => stop(true)); };
local.onclose = () => { void stop(); };
process.stdin.once('end', () => { void stop(); });
await forward.current().start();
await local.start();
