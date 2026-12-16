import type { Settings, SiteSettings } from './config.js';
import { QueryLimiter } from './query-limiter.js';
import { isObject, neutralizeUntrustedMarkers, pythonRepr, type JsonObject } from './formatting.js';
import { ToolError } from './tool-registry.js';
import { createTransport, TransportError, type JsonOptions, type JsonResponse, type RedmineTransport } from './transport.js';

const MAX_CONCURRENT_SITES = 8;
const PER_SITE_TIMEOUT_MS = 20_000;
const BATCH_TIMEOUT_MS = 25_000;

export type TransportFactory = (site: SiteSettings) => RedmineTransport;

export interface Site {
  readonly reviewAliases?: readonly string[];
  readonly settings: SiteSettings;
  readonly transport: RedmineTransport;
  readonly queries?: QueryLimiter;
}

export interface SiteRegistry {
  readonly names: readonly string[];
  resolve(site?: string | null): ReadonlyMap<string, Site>;
  resolveForWrite(site?: string | null): readonly [string, Site];
  close(): void;
}

export function createSiteRegistry(settings: Settings, factory: TransportFactory = createTransport): SiteRegistry {
  // Site selection stays exact. Only the checks for bypassing BDD review span aliases.
  const aliases = new Map<string,string[]>();
  for (const [name, settingsForSite] of settings.sites) {
    if (!URL.canParse(settingsForSite.url)) continue;
    const url = new URL(settingsForSite.url);
    const endpoint = url.origin + url.pathname.replace(/\/+$/, '');
    const group = aliases.get(endpoint) ?? [];
    group.push(name);
    aliases.set(endpoint,group);
  }
  const reviewAliases = new Map<string,readonly string[]>();
  for (const group of aliases.values()) for (const name of group) reviewAliases.set(name,group);
  const sites = new Map<string, Site>();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const { transport, queries } of sites.values()) {
      queries?.close();
      try {
        transport.close();
      } catch {
        // Continue closing the other sites.
      }
    }
  }
  try {
    for (const [name, site] of settings.sites) {
      sites.set(name, { settings: site, reviewAliases:reviewAliases.get(name), transport: factory(site), queries: new QueryLimiter(site.maxConcurrentQueries) });
    }
  } catch (error) {
    close();
    throw error;
  }
  const names = Object.freeze([...sites.keys()]);
  const available = names.join('、');
  function lookup(name: string): Site {
    const site = sites.get(name);
    if (!site) throw new ToolError(`沒有名為 ${neutralizeUntrustedMarkers(pythonRepr(name))} 的站台（可用：${available}）`);
    return site;
  }
  return {
    names,
    resolve: (site) => site == null ? new Map(sites) : new Map([[site, lookup(site)]]),
    resolveForWrite(site) {
      if (site != null) return [site, lookup(site)];
      if (names.length !== 1) throw new ToolError(`已設定多個站台，寫入前請明寫 site（可用：${available}）`);
      return [names[0], sites.get(names[0])!];
    },
    close,
  };
}

export async function requestObject(
  site: Site, method: string, path: string, options: JsonOptions,
): Promise<JsonObject> {
  const { data } = await requestJson(site, method, path, options);
  return isObject(data) ? data : { data };
}

function httpErrorMessage(error: TransportError, path: string, site: SiteSettings): string {
  const { code, status, details } = error;
  if (code === 'validation' && status === 422) {
    const detail = details.map(neutralizeUntrustedMarkers).join('；') || '未提供詳細原因';
    return `Redmine 驗證失敗（HTTP 422）：${detail}`;
  }
  if (code === 'redirect' && status) {
    return `Redmine 回應非預期的轉址（HTTP ${status}），基於安全考量不跟隨`;
  }
  if (code === 'auth' && status) {
    return `API key 無效或權限不足（HTTP ${status}），請確認該站台參數檔 [sites.<代號>] 的 ` +
      'api_key 與該帳號權限（只設定單一站台時亦可用環境變數 REDMINE_API_KEY）';
  }
  if (code === 'not_found' && status === 404) {
    const basePath = new URL(site.url).pathname.replace(/\/+$/, '');
    return `找不到指定資源（HTTP 404）：${basePath}/${path.replace(/^\//, '')}`;
  }
  return error.message;
}

export async function requestJson(site: Site, method: string, path: string, options: JsonOptions): Promise<JsonResponse> {
  try {
    const send = () => site.transport.json(method, path, options);
    return await (method === 'GET' && site.queries ? site.queries.run(send, options.signal) : send());
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    const message = redactSiteSecret(httpErrorMessage(error, path, site.settings), site.settings);
    throw new TransportError(error.code, message, error.status);
  }
}

export function redactSiteSecret(text: string, site: SiteSettings): string {
  if (!site.apiKey) return text;
  const redacted = text.replaceAll(site.apiKey, '[REDACTED]');
  if (redacted === text && !/[<>]/.test(site.apiKey)) return text;
  return redacted.replaceAll(neutralizeUntrustedMarkers(site.apiKey), '[REDACTED]');
}

type SiteResult<T> = { value: T | null } | { error: string };

export async function fanOut<T>(
  sites: ReadonlyMap<string, Site>,
  operation: (site: Site, signal: AbortSignal) => Promise<T>,
  options: { signal: AbortSignal; timeoutMs?: number; noneOnNotFound?: boolean },
): Promise<{ payload: Record<string, T | { error: string } | null>; foundIn: string[] }> {
  options.signal.throwIfAborted();
  if (!sites.size) {
    // Match the cancellation window of an empty Promise.all batch.
    await Promise.resolve();
    options.signal.throwIfAborted();
    return { payload: {}, foundIn: [] };
  }
  const entries = [...sites];
  const timeoutMs = options.timeoutMs ?? PER_SITE_TIMEOUT_MS;
  // The batch timer wins any equal or longer valid per-site deadline. Preserve Node's
  // existing handling for out-of-range delays, which it clamps to a short timeout.
  const useSiteTimer = !(timeoutMs >= BATCH_TIMEOUT_MS && timeoutMs <= 2_147_483_647);
  const batch = new AbortController();
  const deadlineAt = performance.now() + BATCH_TIMEOUT_MS;
  const batchTimer = setTimeout(() => batch.abort(), BATCH_TIMEOUT_MS);
  const results: SiteResult<T>[] = [];
  let next = 0;
  async function worker() {
    while (next < entries.length && !options.signal.aborted && !batch.signal.aborted) {
      if (performance.now() >= deadlineAt) {
        batch.abort();
        break;
      }
      const index = next++;
      const [, site] = entries[index];
      const controller = useSiteTimer ? new AbortController() : undefined;
      const signal = AbortSignal.any(controller ? [options.signal, batch.signal, controller.signal] : [options.signal, batch.signal]);
      const timer = controller && setTimeout(() => controller.abort(), timeoutMs);
      let abort: () => void;
      try {
        const deadline = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        });
        const request = Promise.resolve().then(() => {
          signal.throwIfAborted();
          return operation(site, signal);
        });
        results[index] = { value: await Promise.race([request, deadline]) };
      } catch (error) {
        if (batch.signal.aborted) {
          results[index] = { error: '整批查詢逾時（25 秒），此站已開始，尚未完成' };
        } else if (controller?.signal.aborted) {
          results[index] = { error: `此站台於 ${(timeoutMs / 1000).toFixed(0)} 秒內未回應（查詢逾時）` };
        } else if (error instanceof TransportError) {
          results[index] = options.noneOnNotFound && error.code === 'not_found'
            ? { value: null }
            : { error: redactSiteSecret(error.message, site.settings),
                ...(error.code === 'challenge' ? { error_code: error.code, http_status: error.status } : {}) };
        } else {
          results[index] = { error: '查詢此站台時發生非預期錯誤' };
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort!);
      }
    }
  }
  try {
    if (entries.length === 1) await worker();
    else await Promise.all(Array.from({ length: Math.min(entries.length, MAX_CONCURRENT_SITES) }, worker));
  } finally {
    clearTimeout(batchTimer);
  }
  options.signal.throwIfAborted();
  const foundIn: string[] = [];
  const payload: Record<string, T | { error: string } | null> = {};
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i][0];
    const result = results[i] ?? { error: '整批查詢逾時（25 秒），此站仍在排隊，尚未開始' };
    const value = 'error' in result ? result : result.value;
    if ('value' in result && result.value !== null) foundIn.push(name);
    if (name === '__proto__') Object.defineProperty(payload, name, { value, writable: true, enumerable: true, configurable: true });
    else payload[name] = value;
  }
  return { payload, foundIn };
}

export function clampLimit(limit: number): number {
  return Math.min(100, Math.max(1, limit));
}
