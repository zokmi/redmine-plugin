import { guardUpload } from '../bdd-guard.js';
import { basename, extname } from 'node:path';
import { createRequire } from 'node:module';
import { finished } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { array, flattenRef, formatAttachment, isObject, object, neutralizeUntrustedMarkers, wrapUntrusted, type JsonObject } from '../formatting.js';
import { fanOut, requestObject, type SiteRegistry } from '../sites.js';
import { ToolError, type ToolRegistry } from '../tool-registry.js';
import { attachmentContracts, attachmentFields } from './attachment-contracts.js';
import type { AttachmentStore } from '../storage/store.js';

function filename(value: string): string {
  const lastSeparator = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  const name = value.slice(lastSeparator + 1).replace(/[\x00-\x1f\x7f<>:"|?*]/g, '').trim();
  let start = 0, end = name.length;
  while (start < end && name[start] === '.') start++;
  while (end > start && name[end - 1] === '.') end--;
  return name.slice(start, end) || 'attachment';
}
const IMAGE_CHUNK = 64 * 1024;
// Python's str.isspace() also accepts U+001C–U+001F and excludes the BOM.
const whitespace = /[\p{White_Space}\u001c-\u001f]+/gu;
const nonWhitespace = /[^\p{White_Space}\u001c-\u001f]/u;

async function findInChunks(payload: string, start: number, pattern: RegExp, signal: AbortSignal): Promise<number> {
  for (let pos = start; pos < payload.length; pos += IMAGE_CHUNK) {
    if (pos > start) await nextTurn(undefined, { signal });
    const match = payload.slice(pos, pos + IMAGE_CHUNK).search(pattern);
    if (match !== -1) return pos + match;
  }
  return payload.length;
}

function imageType(data: Buffer): [string, string] {
  const magic = data.toString('latin1', 0, 12);
  if (magic.startsWith('\x89PNG\r\n\x1a\n')) return ['image/png', '.png'];
  if (magic.startsWith('\xff\xd8\xff')) return ['image/jpeg', '.jpg'];
  if (magic.startsWith('GIF87a') || magic.startsWith('GIF89a')) return ['image/gif', '.gif'];
  if (magic.startsWith('RIFF') && magic.startsWith('WEBP', 8)) return ['image/webp', '.webp'];
  throw new ToolError('content_base64 只接受 PNG／JPEG／GIF／WebP 圖片');
}

const shortDataUri = /^data:[^;,]{0,128};base64,/i;

async function image(payload: string, max: number, signal: AbortSignal): Promise<[Buffer, string, string]> {
  signal.throwIfAborted();
  const cap = Math.ceil(max / 3) * 4 + 4;
  // Most browser image uploads have a short data URI header. Strip only a
  // complete header and leave unusual forms to the bounded scanner below.
  let plain = payload;
  if (payload.length <= IMAGE_CHUNK + 142 && (payload[0] === 'd' || payload[0] === 'D')) {
    const header = shortDataUri.exec(payload);
    if (header) plain = payload.slice(header[0].length);
  }
  // A complete plain block can be validated, sized and decoded in one turn.
  if (plain.length <= IMAGE_CHUNK && plain.length <= cap && plain.length % 4 === 0
      && /^[A-Za-z0-9+/]+={0,2}$/.test(plain)) {
    const padding = plain.endsWith('==') ? 2 : plain.endsWith('=') ? 1 : 0;
    const size = plain.length / 4 * 3 - padding;
    if (size > max) throw new ToolError('圖片內容為空或超過大小上限');
    const type = size > 1024 ? imageType(Buffer.from(plain.slice(0, 16), 'base64')) : undefined;
    const data = Buffer.allocUnsafe(size);
    data.write(plain, 0, 'base64');
    return [data, ...(type ?? imageType(data))];
  }
  let pos = await findInChunks(payload, 0, nonWhitespace, signal);
  if (payload.slice(pos, pos + 5).toLowerCase() === 'data:') {
    const cursor = await findInChunks(payload, pos + 5, /[;,]/, signal);
    if (payload.slice(cursor, cursor + 8).toLowerCase() === ';base64,') pos = cursor + 8;
  }
  const chunks: string[] = [];
  let plainEnd = pos, count = 0, padding = 0;
  for (let offset = pos; offset < payload.length; offset += IMAGE_CHUNK) {
    if (offset > pos) await nextTurn(undefined, { signal });
    const block = payload.slice(offset, offset + IMAGE_CHUNK);
    // Ordinary base64 needs only one validation pass per block. The general
    // path below also preserves which error wins when invalid input exceeds the cap.
    if (!padding && block.length <= cap - count && /^[A-Za-z0-9+/]+={0,2}$/.test(block)) {
      count += block.length;
      padding = block.endsWith('==') ? 2 : block.endsWith('=') ? 1 : 0;
      if (offset === plainEnd) plainEnd += block.length;
      else chunks.push(block);
      continue;
    }
    const clean = block.replace(whitespace, '');
    if (!clean) continue;
    // Match the single-character parser's error order even at the size boundary.
    const allowed = clean.slice(0, cap - count);
    const padAt = allowed.indexOf('=');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(allowed) || (padding && /[^=]/.test(allowed))) {
      throw new ToolError('content_base64 不是合法的 base64 內容');
    }
    if (padAt !== -1) padding += allowed.length - padAt;
    if (padding > 2) throw new ToolError('content_base64 不是合法的 base64 內容');
    if (allowed.length < clean.length) throw new ToolError('圖片內容超過大小上限');
    count += clean.length;
    chunks.push(clean);
  }
  if (!count || count % 4 !== 0 || (padding && count < 4)) throw new ToolError('content_base64 不是合法的 base64 內容');
  const size = count / 4 * 3 - padding;
  if (!size || size > max) throw new ToolError('圖片內容為空或超過大小上限');
  // Once the entire input is validated, at most 16 base64 characters identify
  // its format. Reject unsupported files before allocating their decoded size.
  let prefix = payload.slice(pos, Math.min(plainEnd, pos + 16));
  for (const chunk of chunks) {
    if (prefix.length >= 16) break;
    prefix += chunk.slice(0, 16 - prefix.length);
  }
  const type = imageType(Buffer.from(prefix, 'base64'));
  const data = Buffer.allocUnsafe(size);
  let written = 0;
  // The ordinary prefix is contiguous and quartet aligned at every block boundary.
  // Native decoding can consume several validated blocks per event-loop turn.
  const decodeChunk = IMAGE_CHUNK * 4;
  for (let offset = pos; offset < plainEnd; offset += decodeChunk) {
    if (offset > pos) await nextTurn(undefined, { signal });
    written += data.write(payload.slice(offset, Math.min(offset + decodeChunk, plainEnd)), written, 'base64');
  }
  let carry = '', sinceYield = 0;
  for (const chunk of chunks) {
    if (sinceYield >= decodeChunk) {
      await nextTurn(undefined, { signal });
      sinceYield = 0;
    }
    sinceYield += chunk.length;
    let start = 0;
    if (carry) {
      start = Math.min(4 - carry.length, chunk.length);
      carry += chunk.slice(0, start);
      if (carry.length < 4) continue;
      written += data.write(carry, written, 'base64');
    }
    const end = chunk.length - (chunk.length - start) % 4;
    if (end > start) written += data.write(chunk.slice(start, end), written, 'base64');
    carry = chunk.slice(end);
  }
  return [data, ...type];
}
let lookupMime: ((name: string) => string | false) | undefined;
const imageExtensions = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);
function mime(name: string): string {
  if (!lookupMime) {
    const common = imageExtensions.get(extname(name).toLowerCase());
    if (common) return common;
  }
  lookupMime ??= (createRequire(import.meta.url)('mime-types') as { lookup(name: string): string | false }).lookup;
  return lookupMime(name) || 'application/octet-stream';
}
function attachmentValue(row: JsonObject, key: typeof attachmentFields[number]): unknown {
  if (key === 'filename') return wrapUntrusted(row.filename);
  if (key === 'author') return flattenRef(row.author);
  return row[key] ?? null;
}
function projectAttachment(row: JsonObject, fields: readonly typeof attachmentFields[number][]): JsonObject {
  const out: JsonObject = {};
  for (const key of fields) out[key] = attachmentValue(row, key);
  return out;
}

export function registerAttachments(tools: ToolRegistry, sites: SiteRegistry, store: AttachmentStore, timeoutMs?: number): void {
  tools.register(attachmentContracts.list_attachments, async ({ issue_id, site, filename, fields, limit, offset = 0, output }, signal) => {
    const columns = fields ?? attachmentFields;
    const result = await fanOut(sites.resolve(site), async (target, signal) => {
      const raw = await requestObject(target, 'GET', `/issues/${issue_id}.json`, { signal, query: { include: 'attachments' } });
      const attachments = [];
      const paged = limit != null || offset !== 0;
      let total = 0, matched = 0;
      for (const row of array(object(raw.issue).attachments)) {
        if (!isObject(row)) continue;
        total++;
        if (filename != null && row.filename !== filename) continue;
        matched++;
        if (output === 'count' || matched <= offset || (limit != null && attachments.length >= limit)) continue;
        if (output === 'ids') attachments.push(row.id ?? null);
        else if (output === 'table') attachments.push(columns.map(key => attachmentValue(row, key)));
        else attachments.push(fields ? projectAttachment(row, fields) : formatAttachment(row));
      }
      if (output === 'count') return { total_attachments: total, ...(filename != null && { matched_attachments: matched }) };
      const next = offset + attachments.length;
      return {
        ...((filename != null || paged) && { total_attachments: total }),
        ...(paged && filename != null && { matched_attachments: matched }),
        ...(paged && next < matched && { next_offset: next }),
        attachments,
      };
    }, { signal, timeoutMs, noneOnNotFound: true });
    return { issue_id, found_in: result.foundIn, ...(output === 'table' && { columns: [...columns] }), sites: result.payload };
  });
  tools.register(attachmentContracts.download_attachment, async ({ attachment_id, site }, signal) => {
    const targets = sites.resolve(site);
    const result = await fanOut(targets, async (target, signal) => object((await requestObject(target, 'GET', `/attachments/${attachment_id}.json`, { signal })).attachment), { signal, timeoutMs, noneOnNotFound: true });
    if (result.foundIn.length > 1) throw new ToolError(`附件 ${attachment_id} 在多個站台都存在（${result.foundIn.join('、')}），請明寫 site 指定要下載哪一個`);
    let errors: [string, string][] | undefined;
    for (const name of Object.keys(result.payload)) {
      const value = result.payload[name];
      if (isObject(value) && typeof value.error === 'string') (errors ??= []).push([name, value.error]);
    }
    if (!result.foundIn.length) throw new ToolError(errors ? `查詢附件 ${attachment_id} 時沒有任何站台命中，且部分站台查詢失敗（${errors.map(([name, reason]) => `${neutralizeUntrustedMarkers(name)}：${reason}`).join('；')}）` : `在所有已設定的站台都找不到附件 ${attachment_id}`);
    const name = result.foundIn[0]; const target = targets.get(name)!; const meta = object(result.payload[name]);
    if (typeof meta.content_url !== 'string') throw new ToolError('Redmine 未提供該附件的下載網址');
    let source: URL;
    try { source = new URL(meta.content_url); if (source.origin !== new URL(target.settings.url).origin || source.username || source.password) throw new Error(); } catch { throw new ToolError('附件下載網址與 Redmine 站台不同來源，基於安全考量拒絕下載'); }
    let safe = filename(typeof meta.filename === 'string' ? meta.filename : '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = '_' + safe;
    const staged = await store.stageDownload(target.settings.url, `${attachment_id}_${safe}`);
    try {
      signal.throwIfAborted();
      const bytes = await target.transport.download(source.href, staged.writer, target.settings.maxAttachmentBytes, signal);
      signal.throwIfAborted();
      const completion = finished(staged.writer, { cleanup: true, signal });
      staged.writer.end();
      await completion;
      signal.throwIfAborted();
      const path = await store.publish(staged);
      return { site: name, attachment_id, filename: neutralizeUntrustedMarkers(basename(path)), path, bytes, ...(errors && { site_errors: Object.fromEntries(errors) }) };
    } catch (error) { await store.discard(staged); throw error; }
  });
  tools.register(attachmentContracts.upload_attachment, async ({ review_key, file_path, content_base64, site, filename: requested }, signal) => {
    const [name, target] = sites.resolveForWrite(site);
    if (file_path && content_base64) throw new ToolError('file_path 與 content_base64 只能給一個');
    let bytes: Uint8Array, contentType: string, display: string;
    if (content_base64) {
      let ext: string; [bytes, contentType, ext] = await image(content_base64, target.settings.maxAttachmentBytes, signal);
      const candidate = filename(requested || 'attachment'); const suffix = extname(candidate).toLowerCase();
      display = suffix === ext || (ext === '.jpg' && suffix === '.jpeg') ? candidate : (suffix ? candidate.slice(0, -suffix.length) : candidate) + ext;
    } else if (file_path) {
      bytes = await store.borrowSource(file_path, target.settings.maxAttachmentBytes, target.settings.attachmentUploadRoot);
      if (!bytes.length || bytes.length > target.settings.maxAttachmentBytes) throw new ToolError('檔案內容為空或超過大小上限');
      display = filename(requested || file_path); contentType = mime(display);
    } else throw new ToolError('請給 file_path 或 content_base64 其中一個');
    const approval = guardUpload(review_key, name, display, bytes, contentType, undefined, target.reviewAliases,
      file_path && requested ? basename(file_path) : undefined);
    const response = await target.transport.upload(display, bytes, signal); const token = object(object(response.data).upload).token;
    if (!token) throw new ToolError('Redmine 未回傳 upload token，請確認站台是否允許附件上傳');
    approval.receipt(token);
    const reference = /[\s()<>]/.test(display) ? `![](<${display}>)` : `![](${display})`;
    return { site: name, token, filename: display, content_type: contentType, bytes: bytes.length, ...(approval.reviewed && {sha256: approval.sha256, review_key}), ...(contentType.startsWith('image/') ? { markdown: reference } : {}) };
  });
}
