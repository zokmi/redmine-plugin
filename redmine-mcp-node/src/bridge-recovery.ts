import type {JSONRPCMessage} from '@modelcontextprotocol/sdk/types.js';
import type {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {setTimeout as delay} from 'node:timers/promises';

type Remote = StreamableHTTPClientTransport;
const reads = new Set(['get_issue', 'list_issues', 'get_current_user', 'list_sites', 'list_projects', 'list_attachments']);

/** 僅重試握手、探索與明確允許的唯讀工具，未知操作視同寫入。 */
function replayable(message: JSONRPCMessage) {
  if (!('method' in message)) return false;
  if (message.method === 'tools/call') return reads.has(String(message.params?.name));
  return ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'resources/list', 'prompts/list'].includes(message.method);
}

/** 從 SDK 的 HTTP 錯誤或 Node fetch 的底層網路錯誤取得代碼。 */
function failureCode(error: unknown) {
  const failure = error as {code?: number | string; cause?: {code?: string}};
  return failure?.code ?? failure?.cause?.code;
}

/** 重新建立工作階段時攔截內部握手，避免將重複的初始化結果傳給主程式。 */
async function handshake(next: Remote, init: JSONRPCMessage) {
  await next.start();
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Handshake timeout')), 5000);
    next.onmessage = reply => {
      if ('id' in reply && 'id' in init && reply.id === init.id) {
        if ('result' in reply) resolve();
        else reject(new Error('Handshake rejected'));
      }
    };
  });
  try {
    await Promise.all([next.send(init), promise]);
    await next.send({jsonrpc: '2.0', method: 'notifications/initialized'});
  } finally {
    clearTimeout(timer);
  }
}

/** 將訊息轉送到本機服務；並行請求遇到過期工作階段時共用一次重新握手。 */
export function createForwarder(create: () => Remote, reply: (message: JSONRPCMessage) => void, wait = delay,
  repair?: () => Promise<void>, repairTimeout = 12000) {
  let repairing: Promise<boolean> | undefined;
  let blockedUntil = 0;

  /** 共用執行中的診斷，失敗時暫停送出，避免向身分不明的程序傳送權杖。 */
  async function verifyService() {
    if (Date.now() < blockedUntil) return false;
    if (!repairing) {
      repairing = Promise.resolve().then(repair).then(() => true, () => false);
      void repairing.then(ok => {
        blockedUntil = ok ? 0 : Date.now() + 30000;
        repairing = undefined;
      });
    }
    return Promise.race([repairing, delay(repairTimeout, false, {ref: false})]);
  }
  let remote = create();
  remote.onmessage = reply;
  let init: JSONRPCMessage | undefined;
  let recovery: Promise<void> | undefined;

  /** 只有新握手成功才替換連線，失敗時讓下一次請求仍有機會重連。 */
  async function renew(previous: Remote, original: JSONRPCMessage) {
    const next = create();
    try {
      await handshake(next, original);
    } catch (error) {
      await next.close();
      throw error;
    }
    next.onmessage = reply;
    remote = next;
    await previous.close();
  }

  /** 暫時性錯誤最多重試兩次，過期工作階段另外允許更新一次，失敗只回報固定錯誤，不洩露底層傳輸內容。 */
  async function forward(message: JSONRPCMessage) {
    if ('method' in message && message.method === 'initialize') init = message;
    let retries = 0;
    let hasAttemptedRepair = false;
    let hasRenewed = false;
    while (true) {
      const current = remote;
      try {
        if (repairing || blockedUntil) {
          if (!replayable(message) || !(await verifyService())) break;
          hasAttemptedRepair = true;
        }
        await current.send(message);
        return;
      } catch (error) {
        if (!replayable(message)) break;
        const code = failureCode(error);
        if (code === 404 && init && message !== init && !hasRenewed) {
          hasRenewed = true;
          if (current === remote) {
            recovery ??= renew(current, init).finally(() => { recovery = undefined; });
            try { await recovery; } catch { break; }
          }
          if ('method' in message && message.method === 'notifications/initialized') return;
        } else if (retries < 2 && [502, 503, 504, 'ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(code ?? '')) {
          if (code === 'ECONNREFUSED' && repair && !hasAttemptedRepair) {
            hasAttemptedRepair = true;
            if (!(await verifyService())) break;
          }
          await wait(retries === 0 ? 500 : 2000);
          retries++;
        } else break;
      }
    }
    if ('id' in message && 'method' in message) {
      reply({jsonrpc: '2.0', id: message.id, error: {code: -32000, message: 'Redmine MCP transport failed. Run doctor. Verify writes before retrying.'}});
    }
  }
  return Object.assign(forward, {current: () => remote});
}
