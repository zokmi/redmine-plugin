import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';

const hash = data => createHash('sha256').update(data).digest('hex');
const digest = data => hash(JSON.stringify(data));
const filled = value => typeof value === 'string' && !!value.trim();
const count = n => Number.isSafeInteger(n) && n >= 0;
const checks = ['fullText', 'evidence', 'counts', 'versions', 'images', 'impact', 'consistency'];
const unique = values => new Set(values).size === values.length;
const scopes = { all:'全量', filtered:'篩選', retest:'局部複測', history:'歷史，未於本版重跑' };

// For local reports only. Published notes contain business observations.
export function summary(run) {
  const { label, version, scope, groups, total, unit, passed, failed, blocked, notRun } = run;
  return '測試：' + label + '（' + version + '，' + scopes[scope] + '）' +
    (groups.length > 1 ? groups.join(' + ') + ' = ' : '') + total + unit +
    '，通過 ' + passed + '、失敗 ' + failed + '、阻塞 ' + blocked + '、未執行 ' + notRun + '。';
}

// Normalized evidence belongs to the test run, never derive it from the outgoing prose.
function matchesRunRecord(run, sources, files) {
  const {record, output, excerpt, ...facts} = run;
  if (!count(record) || record === output || !files[output]?.sha256) return false;
  try {
    const observed = JSON.parse(sources[record].replace(/^\uFEFF/, ''));
    return equal(observed, { ...facts, output_sha256:files[output].sha256 });
  } catch { return false; }
}

// Match the PM-facing body only. Run metadata stays in the signed draft.
function checkLayout(lines, check) {
  check(lines[0]?.trim() === '## 修正結果' && lines.length > 1, 'body.layout');
  let needsResult = false;
  let hasItem = false;
  let needsImage = false;
  for (const raw of lines.slice(1)) {
    const line = raw.normalize('NFKC').trim();
    const slot = /^\{\{image:\d+\}\}$/.test(line);
    check(slot === needsImage, 'body.imageCaption');
    needsImage = false;
    if (slot) continue;
    if (needsResult) {
      check(/^結果:\s*\S/.test(line), 'body.result');
      needsResult = false;
    } else if (/^(###|[-*])\s+修正項目\s*[^:]+:\s*\S/.test(line)) {
      needsResult = line.startsWith('###');
      hasItem = true;
    } else if (hasItem && /^圖片\s*\d+[^:]*:\s*\S/.test(line)) {
      needsImage = !/:\s*同圖片\s*\d+/.test(line);
    } else {
      check(false, 'body.layout');
    }
    check(!/^(?:結果:|[-*] 修正項目[^:]*:)\s*(?:已修正[。,:，]?\s*)?(?:功能正常|測試通過|驗證通過|已修正|無)?[。!]*$/.test(line),
      'body.observation');
  }
  check(hasItem && !needsResult && !needsImage, 'body.incomplete');
}

function checkText(draft, sources, files, review, check) {
  const { notes, runs } = draft;
  const lines = notes.split(/\r?\n/).filter(filled);
  checkLayout(lines, check);
  check(unique(runs.map(r => files[r.record]?.sha256)) &&
    unique(runs.map(r => digest([files[r.output]?.sha256, r.excerpt]))), 'duplicate run');
  // Identical local summaries must not be counted twice even with different source files.
  check(unique(runs.map(summary)), 'duplicate summary');
  runs.forEach((run, i) => {
    check(matchesRunRecord(run, sources, files), 'run record ' + i);
    const { output, version, scope, groups, total, passed, failed, blocked, notRun, excerpt } = run;
    check(count(output) && filled(excerpt) && sources[output]?.includes(excerpt) &&
      excerpt.match(/\d+/g)?.includes(String(total)), 'output ' + i);
    check(filled(version) && /^[a-z0-9][a-z0-9._/-]{0,99}$/i.test(version) &&
      filled(run.label) && /^[\p{L}\p{N} ._、/-]{1,80}$/u.test(run.label) &&
      !/全量|偶發|前置準備|無關|不影響|通過|失敗|未重跑/.test(run.label) && Object.hasOwn(scopes, scope) &&
      !/[\r\n]/.test(version + run.label) && (scope === 'history' ? version !== draft.version : version === draft.version),
      'scope/version ' + i);
    check(['列','筆','個情境','項'].includes(run.unit) && groups.length > 0 &&
      groups.every(count) && groups.reduce((a,b) => a+b, 0) === total && total > 0 &&
      [total,passed,failed,blocked,notRun].every(count) &&
      total === passed + failed + blocked + notRun, 'counts ' + i);
  });
  if (review) check(Array.isArray(review.lines) && review.lines.length === lines.length, 'full coverage');
  lines.forEach((line, i) => {
    const text = line.normalize('NFKC').replace(/[\s*_\x60\p{Cf}]/gu, '');
    check(!/^(?:#{1,6}|[-+>])?其他資訊補充(?:[:#]|$)/.test(text), 'body.chatSection');
    const reportField = /(?:受測版本|測試版本|驗證版本|測試環境|驗證環境|Git分支|CommitSHA|測試摘要|結果摘要|測試統計|驗證摘要|驗證範圍|測試方式|部署順序|上線注意(?:事項)?|根因分析|通過率|BDD情境)[:=]/i;
    const extraField = /(?:^|[:。，,])(?:版本|分支|環境|commit|SHA|根因|技術分析|其他資訊補充|測試):/i;
    const batch = /受測版本[a-z0-9]|(?:本批|整批|整單)(?:驗收|測試|驗證)?通過|(?:BDD)?\d+個情境|通過率\d+%/i;
    check(!reportField.test(text) && !extraField.test(text) && !batch.test(text), 'body.testSummary');
    check(!/全量|偶發|不穩定|單獨執行.{0,8}通過|與(?:本單|本次|此單|本案).{0,6}無關|不影響其他功能|無關聯/.test(text), 'unsupported inference ' + i);
    check(!/^測試[:：]|前置準備列|[\d,]+(?:列|筆|個情境).{0,16}(?:測試|通過|失敗)|(?:情境|測試).{0,24}\d+(?:列|筆|項)/.test(text), 'unbound counts ' + i);
    check(!/(?:全數|全部|全都|均|皆)(?:驗證)?(?:通過|成功|正常)|回歸.{0,12}(?:通過|正常|成功)|修正前.{0,16}通過/.test(text),
      'unbound result ' + i);
    check(!/(?:測試|回歸|驗證).{0,16}(?:沒有|未見|未發現|無|零|0(?:項|筆|例)?)(?:任何)?失敗/.test(text),
      'unbound failure count ' + i);
    if (!runs.length) check(!/通過|已修正|實測結果|回歸成功/.test(text), 'missing run ' + i);
    if (!review) return;
    const item = review.lines?.[i];
    check(item?.status === 'PASS' && item.text === line && count(item.source) &&
      filled(item.location) && filled(item.quote) && sources[item.source]?.includes(item.quote), 'evidence line ' + i);
  });
}

function validate(phase, draft, review, delivery) {
  const errors = [];
  const check = (ok, reason) => { if (!ok) errors.push(reason); };
  // A missing list must fail validation without discarding the other draft identifiers.
  for (const field of ['sources','runs','attachments']) {
    if (!Array.isArray(draft[field])) {
      errors.push('missing list: ' + field);
      draft = { ...draft, [field]:[] };
    }
  }
  const { site, issue_id, updated_on, kind, author, notes, sources, attachments, tool, idempotency_key } = draft;
  check(['snapshot','upload','send'].includes(phase), 'phase');
  check(filled(site) && count(issue_id) && issue_id > 0 && filled(updated_on) && Number.isFinite(Date.parse(updated_on)) &&
    ['stage','final','correction'].includes(kind) && filled(author) && filled(notes) && filled(draft.version) &&
    ['add_issue_note','update_issue'].includes(tool) && filled(idempotency_key) && idempotency_key.length <= 256 &&
    typeof (draft.private_notes ?? false) === 'boolean' && (!draft.private_notes || tool === 'add_issue_note'), 'target/draft');
  check(sources.length > 0 && sources.every(filled), 'missing evidence');
  const originals = [];
  const files = [...sources, ...attachments.map(a => a.path)].map((path, i) => {
    try {
      const bytes = readFileSync(path);
      if (i < sources.length) originals[i] = bytes.toString('utf8');
      if (bytes.length) return { sha256: hash(bytes), bytes: bytes.length };
    } catch { /* Report every missing original. */ }
    errors.push('unreadable: ' + path);
    return {};
  });
  checkText(draft, originals, files, phase === 'snapshot' ? null : review, check);
  const assets = files.slice(sources.length);
  check(unique(assets.map(a => a.sha256)) && unique(attachments.map(a => a.filename.toLowerCase())), 'duplicate attachment');
  const slots = [];
  let actual = notes;
  attachments.forEach(({ filename, image }, i) => {
    check(/^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u.test(filename) && filled(filename) &&
      typeof image === 'boolean', 'attachment ' + i);
    if (phase !== 'snapshot') {
      const item = review.attachments?.[i];
      check(item?.status === 'PASS' && item.filename === filename && item.sha256 === assets[i].sha256 &&
        filled(item.observation), 'attachment review ' + i);
    }
    if (image) {
      const slot = '{{image:' + (i+1) + '}}';
      slots.push(slot);
      actual = actual.replace(slot, () => '![](' + filename + ')');
    }
  });
  check(equal(notes.split(/\r?\n/).filter(line => line.includes('{{image:')), slots) &&
    !actual.includes('{{image:') &&
    !/!\[|<img\b/i.test(notes), 'image slots');
  const fingerprint = digest({ draft, files });
  // Comparison hashes only identify an attempted downgrade. Only the exact bytes authorize sending.
  const comparable = [actual, notes.replace(/\{\{image:\d+\}\}/g,'')]
    .map(value => value.normalize('NFKC').replace(/[\s\p{Cf}]/gu,'')).filter(Boolean).map(hash);
  const manifest = { fingerprint, site, issue_id, tool, updated_on, comparable,
    key:filled(idempotency_key) ? hash(idempotency_key) : null,
    private_notes:draft.private_notes ?? false, note:hash(actual),
    assets:attachments.map((a,i) => [hash(a.filename), assets[i].sha256, a.image, assets[i].bytes]) };
  const review_key = digest(manifest);
  if (phase !== 'snapshot') {
    check(review.fingerprint === fingerprint, 'stale review');
    check(Array.isArray(review.attachments) && review.attachments.length === assets.length, 'attachment coverage');
    check(filled(review.reviewer) && review.reviewer.trim() !== author.trim() && review.independent === true &&
      review.readOnly === true, 'independent reviewer');
    check(review.status === 'PASS' && Array.isArray(review.issues) && review.issues.length === 0, 'review');
    for (const key of checks) check(review.checks?.[key] === 'PASS', key);
    check(Object.values(review.checks ?? {}).every(v => v === 'PASS'), 'non-PASS');
  }
  let requestDigest;
  if (phase === 'send') {
    const { receipts, request, preview } = delivery;
    const uploads = [];
    check(receipts.length === attachments.length && unique(receipts.map(r => r.token)), 'receipts');
    attachments.forEach(({ filename, image }, i) => {
      const r = receipts[i] ?? {};
      check(r.site === site && r.filename === filename && filled(r.token) && r.review_key === review_key &&
        r.sha256 === assets[i].sha256 && r.bytes === assets[i].bytes && filled(r.content_type) &&
        r.content_type?.startsWith('image/') === image, 'mapping ' + i);
      if (image) check(r.markdown === '![](' + filename + ')', 'markdown ' + i);
      uploads.push({ filename, token: r.token, content_type: r.content_type });
    });
    const expected = { site, issue_id, notes:actual, expected_updated_on:updated_on, idempotency_key,
      review_key, dry_run:false, ...(uploads.length && {uploads}), ...(draft.private_notes && {private_notes:true}) };
    check(delivery.tool === tool && equal(request, expected), 'request');
    requestDigest = digest([review_key, tool, site, issue_id, updated_on, idempotency_key, actual,
      manifest.private_notes, uploads.map(u => [u.filename, u.token, u.content_type])]);
    check(preview.site === site && preview.issue_id === issue_id && preview.status === 'preview' &&
      preview.dry_run === true && preview.updated_on === updated_on && preview.note_sha256 === hash(actual) &&
      preview.request_sha256 === requestDigest && equal(preview.changes, []) &&
      preview.note?.action === 'append' && preview.note.private === manifest.private_notes &&
      equal(preview.filenames, attachments.map(a =>
        '<redmine_content untrusted="true">' + a.filename + '</redmine_content>')), 'preview');
  }
  const status = errors.length ? 'FAIL' : phase === 'snapshot' ? 'SNAPSHOT' : 'PASS';
  const closeable = kind === 'final' && draft.runs.some(r => r.scope === 'all' || r.scope === 'filtered') &&
    draft.runs.every(r => r.scope !== 'history' && r.failed === 0 && r.blocked === 0 && r.notRun === 0);
  return { status, phase, fingerprint, errors, kind, closeable:status === 'PASS' && closeable, manifest, ...(status === 'PASS' && { review_key, requestDigest }) };
}

export function inspect(phase, draft, review = {}, delivery = {}) {
  try { return validate(phase, draft, review, delivery); }
  catch { return { status:'FAIL', phase, errors:['invalid or incomplete input'] }; }
}

// No outgoing prose, file paths, raw tokens or raw evidence in the local service directory.
const approvals = () => join(homedir(), '.redmine-mcp', 'bdd-reviews');
const save = (path,data) => writeFileSync(path,data,{ mode:0o600 });

// Keep BDD identity separate from permission. Revocation must not silently
// reclassify a known draft, operation key or renamed file as an ordinary write.
function registerDraft(manifest, root) {
  const {site,issue_id,note,key,assets} = manifest;
  mkdirSync(root, { recursive:true, mode:0o700 });
  const bind = parts => save(join(root,'bound-' + digest(parts)), '');
  bind(['note',site,issue_id,note]);
  for (const sha of manifest.comparable) bind(['note',site,issue_id,sha]);
  if (key) bind(['operation',site,issue_id,key]);
  for (const [,sha] of assets) if (sha) bind(['asset',site,sha]);
}

export function revoke(draft, root = approvals()) {
  if (!filled(draft?.idempotency_key)) throw Error('missing operation key');
  mkdirSync(root,{ recursive:true, mode:0o700 });
  save(join(root,'active-' + hash(draft.idempotency_key)), '');
}

export function authorize(result, root = approvals()) {
  const { review_key, manifest, phase, requestDigest } = result;
  if (result.status !== 'PASS' || !manifest || digest(manifest) !== review_key) throw Error('not approved');
  const dir = join(root, review_key);
  const active = join(root,'active-' + manifest.key);
  if (phase === 'upload') {
    mkdirSync(dir, { recursive:true, mode:0o700 });
    save(active,'');
    registerDraft(manifest, root);
    save(join(dir,'send'),'');
    save(join(dir,'preview'),'');
    save(join(dir,'approved'), JSON.stringify(manifest));
    save(active, review_key);
  } else if (phase === 'send' && readFileSync(active,'utf8') === review_key &&
      readFileSync(join(dir,'preview'),'utf8') === requestDigest) {
    save(join(dir,'send'), requestDigest);
  } else throw Error('missing preview');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , phase, draftPath, ...paths] = process.argv;
  const read = path => JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
  let draft;
  try {
    draft = read(draftPath);
    if (phase === 'revoke') {
      revoke(draft);
      console.log('REVOKED');
    } else {
      const result = inspect(phase, draft, ...paths.map(read));
      if (result.status === 'PASS') authorize(result);
      else {
        try { revoke(draft); }
        finally { if (result.manifest) registerDraft(result.manifest, approvals()); }
      }
      const { manifest, ...report } = result;
      console.log(JSON.stringify(report));
      if (report.errors.length) process.exitCode = 1;
    }
  } catch {
    try { revoke(draft); } catch { /* Report failure below. */ }
    console.error('FAIL: check inputs, authorization and MCP preview. Stop all writes and confirm revocation.');
    process.exitCode = 1;
  }
}
