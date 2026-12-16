import { createHash } from 'node:crypto';
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { object, records, type JsonObject } from './formatting.js';
import { ToolError } from './tool-registry.js';

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const digest = (data: unknown) => hash(JSON.stringify(data));
const denied = () => new ToolError('BDD 審核未通過、憑證缺失或內容已變更。請停止上傳與寫入，核對全文及預覽。');
const root = () => join(homedir(), '.redmine-mcp', 'bdd-reviews');

// Public labels and observations remain significant even inside a request.
// Mentioning plans, configuration or documentation alone is ordinary work.
function bddPublication(line: string) {
  if (!/BDD/i.test(line)) return false;
  if (/(?:補充|更正)BDD:|BDD(?:結果|回覆|回寫|驗收|複測|實測|驗證|更正|修正後複測):/i.test(line)) return true;
  if (/BDD.{0,48}(?:已(?:全數|全部)?(?:通過|失敗|修正)|未重跑|未執行|部分驗證|(?:實測|驗證)(?:PASS|FAIL|通過|失敗)|\d+項(?:通過|失敗|符合))/i.test(line)) return true;
  for (const part of line.split(/[，,]/u)) {
    if (!/BDD/i.test(part)) continue;
    if (/^(?:\[BDD\])?(?:請(?:先|問|等|待|安排|附|提供|整理|確認|補|協助|於|在)|待|等到|何時)|(?:完成|通過)後(?:再|請)/i.test(part)) continue;
    if (/BDD.{0,12}(?:測試計畫|測試規劃|設定|驗收標準|驗收規格|操作說明|結果欄位)/i.test(part) &&
        !/(?:回報|複測|實測|PASS|FAIL|驗證完成)/i.test(part)) continue;
    if (/^\[BDD\](?!請|待|需求|規格)|BDD.{0,24}(?:回寫|回覆|回報|報告|結論|註記|結果|驗收|實測|複測|更正|完成|PASS|FAIL|通過|失敗|未驗證)/i.test(part)) return true;
  }
  return false;
}

// Legacy calls have no purpose flag. Match publication formats, not every
// mention of BDD, expected behaviour, error messages or a request for a report.
function looksLikeResult(value: string) {
  const text = value.normalize('NFKC').replace(/[\p{Cf} \t*_\x60]/gu,'');
  if (/^#{1,6}(?:修正結果|IT修正驗證完成|BDD(?:驗證|驗收|測試結果|複測|階段回覆)?$)/im.test(text) ||
      /未於本版重跑|測試:.{1,360}通過\d+、失敗\d+/.test(text)) return true;
  const compact = text.replace(/BDD\s*\r?\n\s*(?=驗證|驗收|實測|複測|回覆|結果|通過|失敗|PASS|FAIL)/gi,'BDD');
  for (const sentence of compact.split(/[。！？!?；;\r\n]/u)) {
    if (bddPublication(sentence)) return true;
    if (/(?:受測版本|驗收註記|補充更正).{0,80}(?:實測|已修正|未驗證|未重跑|全數通過)/.test(sentence)) return true;
    if (/(?:測試|回歸|驗證).{0,16}(?:沒有|未見|未發現|無|零|0(?:項|筆|例)?)(?:任何)?失敗(?!次數|上限|限制)/.test(sentence)) return true;
    if (/測試.{0,30}偶發失敗|含前置準備列/.test(sentence)) return true;
    if (/(?:測試|回歸|情境|實測|\d+(?:筆|列|項)).{0,40}(?:全數|全部|全都)(?:驗證)?通過(?!檢核)/.test(sentence) &&
        !/(?:必須|應該|預期|須要|應當|必需|需|須)(?:全數|全部|全都)/.test(sentence)) return true;
  }
  return false;
}

function evidenceFilename(name: string) {
  const stem = name.normalize('NFKC').replace(/\.[^.]+$/, '');
  return /(?:^|[-_ .])bdd[-_ .]*(?:results?|proof|evidence|驗收|驗證|實測|回歸)/i.test(stem) &&
    !/(?:[-_ .](?:schema|guide|template|spec)|操作說明|規格書|範本|模板)$/i.test(stem);
}

// These hashes are registered by the local draft checker before review.
// The same protection applies to legacy calls and the earlier "general" value.
function registered(directory: string, parts: unknown[], prefix = 'bound-') {
  try {
    return statSync(join(directory,prefix + digest(parts)), {throwIfNoEntry:false}) !== undefined;
  } catch { throw denied(); }
}

function ordinary(key: string | null | undefined): key is null | undefined | 'general' {
  return key == null || key === 'general';
}

// Only accept a local approval from the same OS account. Never resolve client-supplied paths.
function approval(key: string, site: string, directory = root()) {
  try {
    if (!/^[a-f0-9]{64}$/.test(key)) throw denied();
    const dir = join(directory, key);
    const path = join(dir, 'approved');
    const age = Date.now() - statSync(path).mtimeMs;
    const raw = readFileSync(path, 'utf8');
    const manifest = object(JSON.parse(raw));
    if (age < -1000 || age > 3600000 || hash(raw) !== key || manifest.site !== site ||
      typeof manifest.key !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.key) ||
      readFileSync(join(directory, 'active-' + manifest.key),'utf8') !== key || !Array.isArray(manifest.assets)) throw denied();
    return { dir, manifest, assets:manifest.assets as [string,string,boolean,number][] };
  } catch { throw denied(); }
}

export function guardUpload(key: string | null | undefined, site: string, filename: string, bytes: Uint8Array,
  type: string, directory?: string, aliases: readonly string[] = [site], sourceName?: string) {
  const sha256 = hash(bytes);
  if (ordinary(key)) {
    const dir = directory ?? root();
    if (evidenceFilename(filename) || (sourceName && evidenceFilename(sourceName)) ||
        aliases.some(name => registered(dir, ['asset',name,sha256]))) throw denied();
    try {
      mkdirSync(dir,{recursive:true,mode:0o700});
      accessSync(dir, constants.W_OK);
    } catch { throw new ToolError('無法保存附件摘要，請檢查本機 ~/.redmine-mcp/bdd-reviews 寫入權限。尚未上傳。'); }
    return { reviewed:false, sha256, receipt(token: unknown) {
      try {
        writeFileSync(join(dir,'upload-' + digest([site,token])),sha256,{mode:0o600});
      } catch { throw new ToolError('附件已上傳，無法記錄檔案摘要，請核對原操作，勿重傳。'); }
    } };
  }
  const { dir, assets } = approval(key, site, directory);
  const index = assets.findIndex(([name, sha, image]) =>
    name === hash(filename) && sha === sha256 && image === type.startsWith('image/'));
  if (index < 0) throw denied();
  // Reserve before dispatch. A lost response must not trigger an automatic second upload.
  try { writeFileSync(join(dir, index + '.pending'), '', { flag:'wx', mode:0o600 }); }
  catch { throw new ToolError('附件已嘗試上傳或無法保留紀錄，請核對原操作，勿重傳。'); }
  return { reviewed:true, sha256, receipt(token: unknown) {
    try {
      // A BDD token cannot be attached via general, create_issue or a different review.
      writeFileSync(join(dir,'..','token-' + digest([site,token])),key,{ flag:'wx',mode:0o600 });
      writeFileSync(join(dir, index + '.receipt'), digest([filename,token,type]), { flag:'wx', mode:0o600 });
    }
    catch { throw new ToolError('附件可能已上傳，無法保存對應紀錄，請停止並核對。'); }
  } };
}

function uploadedDigest(dir: string, site: string, token: unknown) {
  try {
    const sha = readFileSync(join(dir,'upload-' + digest([site,token])),'utf8');
    if (!/^[a-f0-9]{64}$/.test(sha)) throw denied();
    return sha;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw denied();
  }
}

interface Operation {
  target?: { reviewAliases?: readonly string[] };
  siteName: string; tool: string; id?: number; issue: JsonObject; reviewDirectory?: string;
}
interface Options {
  notes?: string | null; description?: string | null;
  review_key?: string | null; dry_run: boolean; idempotency_key: string | null; expected_updated_on?: string | null;
}

export function guardNote(op: Operation, options: Options) {
  const { tool, siteName:site, id, issue } = op;
  const { review_key:key, dry_run, expected_updated_on:stamp, idempotency_key:operation } = options;
  if (ordinary(key)) {
    if (dry_run) return;
    const dir = op.reviewDirectory ?? root();
    const names = op.target?.reviewAliases ?? [site];
    const uploads = records(issue.uploads);
    for (const upload of uploads) {
      if (typeof upload.filename === 'string' && evidenceFilename(upload.filename)) throw denied();
      for (const name of names) {
        if (registered(dir,[name,upload.token],'token-')) throw denied();
        // The token may predate the BDD snapshot. Check its content at dispatch.
        const sha = uploadedDigest(dir, name, upload.token);
        if (sha && names.some(alias => registered(dir,['asset',alias,sha]))) throw denied();
      }
    }
    if (tool === 'create_issue') return;
    if (operation && names.some(name => registered(dir,['operation',name,id,hash(operation)]))) throw denied();
    // Auto-embedding can insert Markdown anywhere, including under a 佐證 heading.
    const content = new Set([options.notes, options.description, issue.notes, issue.description,
      ...uploads.map(u => u.description)]);
    for (const value of content) {
      if (typeof value !== 'string') continue;
      if (looksLikeResult(value) || value.includes('{{image:')) throw denied();
      const canonical = value.normalize('NFKC').replace(/[\s\p{Cf}]/gu,'');
      const textOnly = canonical.replace(/!\[[^\]]*\]\([^)]*\)/gu,'');
      const hashes = new Set([hash(value), hash(canonical), hash(textOnly)]);
      for (const name of names) for (const sha of hashes) if (registered(dir,['note',name,id,sha])) throw denied();
    }
    return;
  }
  const { dir, manifest:m, assets } = approval(key, site, op.reviewDirectory);
  const uploads = records(issue.uploads).map(u => [u.filename,u.token,u.content_type]);
  if (tool === 'create_issue' || m.tool !== tool || m.issue_id !== id || m.updated_on !== stamp ||
    !operation || hash(operation) !== m.key || typeof issue.notes !== 'string' || hash(issue.notes) !== m.note ||
    m.private_notes !== !!issue.private_notes || assets.length !== uploads.length ||
    Object.keys(issue).some(k => !['notes','private_notes','uploads'].includes(k)) ||
    records(issue.uploads).some(u => Object.keys(u).some(k => !['filename','token','content_type'].includes(k)))) throw denied();
  const request = digest([key,tool,site,id,stamp,operation,issue.notes,!!issue.private_notes,uploads]);
  try {
    for (const [i, upload] of uploads.entries()) {
      if (readFileSync(join(dir,i + '.receipt'),'utf8') !== digest(upload)) throw denied();
    }
    if (!dry_run && ['preview','send'].some(file => readFileSync(join(dir,file),'utf8') !== request)) throw denied();
  } catch { throw denied(); }
  return { request, assets, preview() {
    writeFileSync(join(dir,'preview'), request, { mode:0o600 });
    return { request_sha256:request, note_sha256:m.note };
  } };
}

export function verifyJournal(before: JsonObject, after: JsonObject, issue: JsonObject, userId: number, assets: [string,string,boolean,number][] = []) {
  const prior = new Set(records(before.journals).map(j => j.id));
  const notes = records(after.journals).filter(j => !prior.has(j.id) && object(j.user).id === userId);
  const expected = records(issue.uploads);
  const journal = notes[0];
  const added = records(journal?.details).filter(d => d.property === 'attachment');
  const oldIds = new Set(records(before.attachments).map(a => a.id));
  const files = records(after.attachments);
  if (before.id !== after.id || !Array.isArray(before.journals) || notes.length !== 1 ||
    !Number.isSafeInteger(journal.id) || Number(journal.id) <= 0 || journal.notes !== issue.notes || !!journal.private_notes !== !!issue.private_notes ||
    assets.length !== expected.length || added.length !== expected.length || expected.some((u,i) => {
      const matches = files.filter(a => a.filename === u.filename);
      return matches.length !== 1 || !Number.isSafeInteger(matches[0].id) || Number(matches[0].id) <= 0 ||
        oldIds.has(matches[0].id) || matches[0].filesize !== assets[i][3] ||
        (typeof matches[0].digest === 'string' && /^[a-f0-9]{64}$/i.test(matches[0].digest) &&
          matches[0].digest.toLowerCase() !== assets[i][1]) ||
        !added.some(d => String(d.name) === String(matches[0].id) && d.new_value === u.filename);
    })) return { status:'UNVERIFIED' };
  return { status:'PASS', journal_id:journal.id };
}
