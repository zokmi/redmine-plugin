import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {serviceToken} from './local-token.mjs';

// Forward MCP messages without registering a second Redmine server or opening another port.
const token = serviceToken();
if (!token || !/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error('Missing local credential');
const local = new StdioServerTransport();
const remote = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:18765/mcp'), {
  requestInit: {headers: {Authorization: 'Bearer ' + token}, redirect: 'error'},
});
let closing = false;
async function stop(failed = false) {
  if (closing) return;
  closing = true;
  if (failed) console.error('Redmine MCP transport failed. Run doctor.');
  try {
    if (remote.sessionId) await remote.terminateSession();
  } catch { /* Service may already be unavailable. */ }
  await remote.close();
  await local.close();
  process.exit(failed ? 1 : 0);
}
local.onmessage = message => { void remote.send(message).catch(() => stop(true)); };
remote.onmessage = message => { void local.send(message).catch(() => stop(true)); };
local.onclose = () => { void stop(); };
remote.onclose = () => { void stop(true); };
process.stdin.once('end', () => { void stop(); });
await remote.start();
await local.start();
