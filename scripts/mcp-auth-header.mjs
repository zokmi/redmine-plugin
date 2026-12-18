// Claude Code MCP headersHelper：連線時才讀取 Redmine 本機服務權杖。
// Windows 從 HKCU\Environment 讀取，避免宿主啟動早於權杖建立而沿用舊環境；
// 讀不到時輸出空物件，由 mcp/claude.json 的靜態 headers（環境變數展開）接手。
// Claude Code 執行 plugin helper 時會移除名稱含 TOKEN 的環境變數，因此這裡不讀 process.env。
import {execFileSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {basename, win32} from 'node:path';
import {fileURLToPath} from 'node:url';

const NAME = 'REDMINE_MCP_LOCAL_TOKEN';
const VALID_TOKEN = /^[A-Za-z0-9_-]{32,}$/;

/**
 * 取得系統目錄下 reg.exe 的絕對路徑，避免 Windows 先搜尋工作目錄而執行專案內的同名檔案。
 * @param {NodeJS.ProcessEnv} [env] 環境變數（測試時可替換）
 * @returns {string} reg.exe 絕對路徑
 */
export function systemRegPath(env = process.env) {
  return win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'reg.exe');
}

/**
 * 以系統 reg.exe 讀取目前使用者登錄檔 HKCU\Environment 中的本機權杖。
 * @param {typeof execFileSync} run 執行外部指令的函式（測試時可替換）
 * @returns {string} 權杖原始值；查無或讀取失敗時回傳空字串
 */
export function readUserRegistryToken(run = execFileSync) {
  try {
    const output = run(systemRegPath(), ['query', 'HKCU\\Environment', '/v', NAME], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    });
    return String(output).match(/^\s*REDMINE_MCP_LOCAL_TOKEN\s+REG_(?:EXPAND_)?SZ\s+(\S+)\s*$/mi)?.[1] ?? '';
  } catch {
    return '';
  }
}

/**
 * 解析可用的登錄檔權杖；非 Windows 或格式不符（至少 32 個 URL-safe 字元）時回傳 null。
 * @param {{platform?: string, readRegistry?: () => string}} [options] 平台與登錄檔讀取函式
 * @returns {string | null} 有效權杖或 null
 */
export function resolveRegistryToken({platform = process.platform, readRegistry = readUserRegistryToken} = {}) {
  if (platform !== 'win32') return null;
  const token = readRegistry();
  return VALID_TOKEN.test(token) ? token : null;
}

/**
 * 產生 headersHelper 的 JSON 輸出；沒有權杖時輸出空物件，讓靜態 headers 生效。
 * @param {string | null} token 本機權杖
 * @returns {string} JSON 字串
 */
export function buildHeaders(token) {
  return JSON.stringify(token ? {Authorization: `Bearer ${token}`} : {});
}

/**
 * 命令列進入點：輸出標頭 JSON，一律以 0 結束，避免 helper 失敗阻斷靜態標頭退路。
 * @param {{resolve?: () => string | null, stdout?: {write: (chunk: string) => unknown}}} [options] 權杖解析與輸出目標
 * @returns {number} 結束代碼
 */
export function main({resolve = resolveRegistryToken, stdout = process.stdout} = {}) {
  stdout.write(buildHeaders(resolve()));
  return 0;
}

/**
 * 判斷本檔是否被直接執行（而非被測試 import）；路徑無法正規化時改比對檔名，確保 helper 仍會輸出 JSON。
 * @returns {boolean} 直接執行時為 true
 */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    const [a, b] = [realpathSync(self), realpathSync(process.argv[1])];
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return basename(process.argv[1]).toLowerCase() === basename(self).toLowerCase();
  }
}

if (isEntryPoint()) process.exitCode = main();
