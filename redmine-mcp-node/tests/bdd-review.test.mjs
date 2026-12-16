import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { inspect, authorize, summary } from '../../skills/redmine-issue-writing/scripts/bdd-review.mjs';
import { createServer } from '../dist/server.js';
import { verifyJournal } from '../dist/bdd-guard.js';
import { can_update_redmine } from '../../skills/issue-code-consistency-check/scripts/consistency_gate.mjs';

const site = 'new', issue_id = 101, updated_on = '2025-01-01T00:00:00Z';
const png = Buffer.from('89504e470d0a1a0a01', 'hex');
const checks = {fullText:'PASS', evidence:'PASS', counts:'PASS', versions:'PASS',
  images:'PASS', impact:'PASS', consistency:'PASS'};
const run = {record:3,output:0, label:'Search', scope:'filtered', version:'rev2', unit:'筆',
  groups:[120], total:120, passed:120, failed:0, blocked:0, notRun:0, excerpt:'Search: passed 120 of 120'};
const rows = { ...run, output:1, record:4, label:'A、B 組', unit:'列', groups:[30,12],
  total:42, passed:42, excerpt:'A 30 B 12 total 42' };
const prior = { ...run, output:2, record:5, label:'清單與詳情頁查詢回歸', version:'before', scope:'history',
  total:22, passed:22, groups:[22], excerpt:'before: passed 22 of 22' };

function fixture(t, kind = 'stage', tool = 'add_issue_note') {
  const dir = mkdtempSync(join(tmpdir(),'bdd-audit-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const sources = [run,rows,prior].map((r,i) => {
    const path = join(dir,i+'.log');
    writeFileSync(path, r.excerpt);
    return path;
  });
  for (const {record,output,excerpt,...facts} of [run,rows,prior]) {
    const path = join(dir,record+'.json');
    writeFileSync(path, JSON.stringify({...facts,output_sha256:createHash('sha256').update(excerpt).digest('hex')}));
    sources.push(path);
  }
  const path = join(dir,'01.png');
  writeFileSync(path,png);
  const draft = { site, issue_id, updated_on, tool, kind, author:'writer', version:run.version,
    notes:'## 修正結果\n### 修正項目 1：查詢\n結果：已修正。搜尋後列出 120 筆訂單。\n圖片 1：清單共 120 筆。\n{{image:1}}', idempotency_key:'operation-1', sources,
    attachments:[{ path, filename:'01.png', image:true }], runs:[run] };
  return { dir, draft, path };
}

function approve(draft) {
  const fingerprint = inspect('snapshot',draft).fingerprint;
  const lines = draft.notes.split('\n').filter(Boolean).map(text => {
    const ref = draft.runs[0] ?? run;
    return {text, source:ref.output, quote:ref.excerpt, location:'line 1', status:'PASS'};
  });
  return {fingerprint, reviewer:'reader', readOnly:true, independent:true, status:'PASS', issues:[], checks, lines,
    attachments:draft.attachments.map(a => ({filename:a.filename,status:'PASS',observation:'mock image',
      sha256:createHash('sha256').update(png).digest('hex')}))};
}

// Change only published prose. Reissue even the fingerprint and line approvals so a
// stale signature or missing review cannot mask an ineffective evidence check.
for (const [name, original, wrong, reason] of [
  ['unsupported full run',run,'全量測試發現排序功能偶發失敗，單獨執行會通過，與本單無關。','unsupported inference'],
  ['counting basis',rows,'情境 42 列（含前置準備列）全數通過。','unbound counts'],
  ['mixed builds',prior,'受測版本 rev2，清單與詳情頁的查詢回歸全數通過。','unbound result'],
]) {
  test('BDD regression: '+name+' rejects false text despite matching PASS summary', t => {
    const { draft } = fixture(t);
    draft.runs = [original];
    draft.notes = draft.notes.replaceAll('120',String(original.total));
    assert.equal(inspect('upload',draft,approve(draft)).status,'PASS');
    draft.notes += '\n'+wrong;
    for (const runs of [[original],[]]) {
      const bad = {...draft, runs, notes:runs.length ? draft.notes : wrong+'\n{{image:1}}'};
      const review = approve(bad);
      for (const phase of ['snapshot','upload','send']) {
        const result = inspect(phase,bad,review,{receipts:[],request:{},preview:{}});
        assert.equal(result.status,'FAIL');
        assert.ok(result.errors.some(e => e.startsWith(reason)),JSON.stringify(result));
      }
    }
  });
}

test('stale text, file drift, missing sources, false citations and hidden images fail closed', t => {
  const { draft, path } = fixture(t);
  const review = approve(draft);
  for (const change of [{notes:draft.notes+'\n補充'}, {issue_id:12}, {tool:'update_issue'}, {idempotency_key:'other'}]) {
    assert.ok(inspect('upload',{...draft,...change},review).errors.includes('stale review'));
  }
  for (const extra of ['\n![](external.png)','\n<img src="x">','{{image:2}}','\n{{image:1}}']) {
    assert.ok(inspect('snapshot',{...draft,notes:draft.notes+extra}).errors.includes('image slots'));
  }
  assert.ok(inspect('snapshot',{...draft,runs:[{...run,groups:[118]}]}).errors.includes('counts 0'));
  assert.ok(inspect('snapshot',{...draft,runs:[{...run,output:1}]}).errors.includes('output 0'));
  assert.ok(inspect('snapshot',{...draft,runs:[{...run,version:'before'}]}).errors.includes('scope/version 0'));
  for (const change of [{lines:[]},{reviewer:'writer'}, {independent:false},{readOnly:false},
    {lines:review.lines.map(line => ({...line,quote:'not in output'}))},
    ...['FAIL','UNAVAILABLE','UNVERIFIED'].map(fullText => ({checks:{...checks,fullText}}))]) {
    assert.equal(inspect('upload',draft,{...review,...change}).status,'FAIL');
  }
  writeFileSync(path, Buffer.alloc(png.length));
  assert.ok(inspect('upload',draft,review).errors.includes('stale review'));
  writeFileSync(path,png);
  rmSync(draft.sources[0]);
  assert.ok(inspect('upload',draft,review).errors.some(e => e.startsWith('unreadable')));
});

async function mock(t, dir) {
  // Keep the service ledger, proofs and all downloads in this test's throwaway home.
  for (const key of ['HOME','USERPROFILE']) {
    const old = process.env[key];
    process.env[key] = dir;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  assert.equal(homedir(),dir);
  const issue = {id:issue_id, updated_on, journals:[],attachments:[]};
  const calls = {puts:0,uploads:0};
  const sites = new Map([site,'alias','other'].map(name => [name,{name,
    url:name === site ? 'https://example.invalid' : name === 'alias' ? 'https://EXAMPLE.invalid:443/' : 'https://example.invalid/other',
    apiKey:'mock',maxAttachmentBytes:1024,attachmentUploadRoot:null}]));
  const server = createServer({sites},{attachmentStore:{async borrowSource() { return png; }},transportFactory:() => ({
    close(){}, async upload(name,bytes) {
      calls.uploads++;
      assert.deepEqual(Buffer.from(bytes),png);
      return {status:201,data:{upload:{token:'approved-token'}}};
    },
    async json(method,path,opts) {
      if (path === '/users/current.json') return {status:200,data:{user:{id:5}}};
      if (method === 'POST' && path === '/issues.json') {
        assert.ok(!('review_key' in opts.body.issue));
        return {status:201,data:{issue:{...opts.body.issue,id:issue_id,project:{identifier:'demo'},assigned_to:{id:5}}}};
      }
      assert.equal(path,'/issues/101.json');
      if (method === 'GET') return {status:200,data:{issue:structuredClone(issue)}};
      assert.equal(method,'PUT');
      calls.puts++;
      const {notes,uploads=[],private_notes} = opts.body.issue;
      assert.ok(!('review_key' in opts.body.issue));
      issue.attachments = uploads.map(u => ({id:9,filename:u.filename,filesize:png.length}));
      issue.journals.push({id:42,user:{id:5},notes,private_notes,
        details:uploads.map(u => ({property:'attachment',name:'9',new_value:u.filename}))});
      return {status:204,data:{}};
    }
  })});
  const client = new Client({name:'mock',version:'1'});
  const [a,b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b); await client.connect(a);
  return { calls, async call(name,args,blocked=false) {
    const result = await client.callTool({name,arguments:args});
    if (blocked === 'review') assert.match(result.content[0].text,/BDD 審核未通過/);
    assert.equal(!!result.isError,!!blocked,JSON.stringify([name,args.notes ?? args.description ?? args.filename,result.content]));
    return result.structuredContent;
  }};
}

test('legacy clients can create, upload, comment, update and preview without review fields', async t => {
  const {dir} = fixture(t);
  const {call,calls} = await mock(t,dir);
  const payload = {site,issue_id};
  const created = await call('create_issue',{site,project_id:'demo',assigned_to_id:5,
    subject:'登入無法完成',description:'驗證失敗時顯示錯誤。驗收結果：重新登入後驗證通過即可繼續。',due_date:'2028-02-29'});
  assert.equal(created.id,issue_id);
  const attachment = await call('upload_attachment',{site,filename:'驗證結果.png',content_base64:png.toString('base64')});
  assert.deepEqual(Object.keys(attachment).sort(),['bytes','content_type','filename','markdown','site','token']);
  const uploads = [{filename:attachment.filename,token:attachment.token}];
  const preview = await call('add_issue_note',{...payload,notes:'請協助確認',uploads,dry_run:true});
  assert.equal(preview.status,'preview');
  assert.equal('note_sha256' in preview || 'request_sha256' in preview,false);
  const note = await call('add_issue_note',{...payload,notes:'補充更正：交付時間改為週五。',uploads,private_notes:true});
  assert.equal(note.note_added,true);
  assert.equal((await call('update_issue',{...payload,notes:'請協助安排回歸測試',expected_updated_on:updated_on})).updated,true);
  assert.equal((await call('update_issue',{...payload,uploads:[{token:'other',filename:'report.zip'}]})).updated,true);
  for (const [text,extras] of [['更正',{}],['使用者登入驗證失敗，請查原因。',{review_key:null}],
    ['補充更正：明天驗收改到下午三點。',{}],['規格更新，待 PM 確認。',{review_key:'general'}],['請補上受測版本。',{}]]) {
    await call('add_issue_note',{...payload,notes:text,...extras});
  }
  // Some MCP clients serialize an attachment array as JSON text.
  await call('add_issue_note',{...payload,notes:'附件請參閱',uploads:JSON.stringify([{token:'legacy',filename:'report.pdf'}])});
  assert.deepEqual(calls,{puts:9,uploads:1});
});

test('no anonymous or general bypass for identifiable BDD results and invalid keys', async t => {
  const { dir } = fixture(t);
  const { call,calls } = await mock(t,dir);
  for (const tool of ['update_issue','add_issue_note']) {
    for (const review_key of ['0'.repeat(64),'','  ','bad-key']) {
      await call(tool,{site,issue_id,notes:'plain',review_key},true);
    }
    for (const notes of ['## 修正結果',summary(run),'補充：上次功能已修正，120 筆全部通過。',
      'BDD 階段回寫：本批通過。','BDD 最終驗收完成','BDD 更正：未重跑。','BDD 驗證失敗','BDD 驗證完成','## IT 修正驗證完成',
      '後端全量測試偶發失敗，單獨執行會通過，與本單無關。','情境 42 列（含前置準備列）全數通過。',
      '受測版本 rev2，清單查詢回歸全數通過。']) {
      for (const extras of [{},{review_key:null},{review_key:'general'}]) {
        await call(tool,{site,issue_id,notes,...extras},true);
      }
    }
  }
  for (const extras of [{filename:'bdd-evidence.png'},{filename:'BDD-驗證結果.png'},
    {filename:'01.png',review_key:''},{filename:'01.png',reviewKey:'typo'}]) {
    await call('upload_attachment',{site,content_base64:png.toString('base64'),...extras},true);
  }
  await call('update_issue',{site,issue_id,description:'補充更正：受測版本及 BDD 實測皆通過。'},true);
  assert.deepEqual(calls,{puts:0,uploads:0});
});

test('snapshot protects compact replies and unlabelled image bytes before approval', async t => {
  const { dir,draft } = fixture(t);
  const {call,calls} = await mock(t,dir);
  const cli = fileURLToPath(new URL('../../skills/redmine-issue-writing/scripts/bdd-review.mjs',import.meta.url));
  draft.notes = '本批資料已可儲存。\n{{image:1}}';
  draft.runs = [];
  const path = join(dir,'draft.json');
  writeFileSync(path,JSON.stringify(draft));
  // Even rejected legacy prose must remain registered against bypass.
  assert.throws(() => execFileSync(process.execPath,[cli,'snapshot',path],{stdio:'pipe'}));
  for (const extras of [{},{review_key:'general'}]) {
    await call('upload_attachment',{site,...extras,filename:'different.png',content_base64:png.toString('base64')},true);
    await call('add_issue_note',{site,issue_id,...extras,notes:draft.notes},true);
    await call('add_issue_note',{site,issue_id,...extras,notes:'本批資料已可儲存。\n![](01.png)'},true);
    await call('update_issue',{site,issue_id,...extras,notes:'changed',idempotency_key:draft.idempotency_key},true);
  }
  assert.deepEqual(calls,{puts:0,uploads:0});
  await call('add_issue_note',{site,issue_id,notes:'請確認下一次會議時間。'});
  assert.equal(calls.puts,1);
});

for (const [kind,tool,image] of [['stage','update_issue',true],['final','add_issue_note',true],
  ['correction','add_issue_note',false]]) {
  test(kind+' binds actual MCP upload, preview, dispatch and journal through '+tool,async t => {
    const {draft,dir} = fixture(t,kind,tool);
    if (!image) { draft.attachments=[]; draft.notes='## 修正結果\n- 修正項目 1：更正註記 #8，搜尋後列出 120 筆訂單。'; }
    const { call,calls } = await mock(t,dir);
    const review = approve(draft);
    const permit = inspect('upload',draft,review);
    assert.equal(permit.status,'PASS', JSON.stringify(permit.errors));
    authorize(permit);
    const {review_key} = permit;
    if (!image) await call(tool,{site,issue_id,notes:draft.notes},true);
    const receipts = [];
    if (image) {
      const upload = {site,review_key,filename:'01.png',content_base64:png.toString('base64')};
      const wrong = Buffer.from(png);
      wrong[8]++;
      await call('upload_attachment',{...upload,content_base64:wrong.toString('base64')},true);
      await call('upload_attachment',{...upload,filename:'02.png'},true);
      assert.equal(calls.uploads,0);
      receipts.push(await call('upload_attachment',upload));
      await call('upload_attachment',upload,true);
      assert.equal(calls.uploads,1);
    }
    const request = { site,issue_id,review_key,idempotency_key:draft.idempotency_key,
      notes:draft.notes.replace('{{image:1}}','![](01.png)'),dry_run:false,expected_updated_on:updated_on };
    if (image) request.uploads = receipts.map(({filename,token,content_type}) => ({filename,token,content_type}));
    if (image) {
      for (const extras of legacyKeys) {
        await call(tool,{site:'alias',issue_id,notes:'plain',uploads:request.uploads,...extras},true);
      }
      await call(tool,{site,issue_id,notes:'plain',uploads:request.uploads},true);
      await call('add_issue_note',{site,issue_id,notes:'plain',uploads:[{token:request.uploads[0].token,filename:'other.png'}]},true);
      await call('update_issue',{site,issue_id,uploads:request.uploads},true);
      await call('create_issue',{site,project_id:'demo',subject:'操作說明',description:'這是一份普通使用說明及相關附件。',due_date:'2028-02-29',uploads:request.uploads},true);
      await call(tool,{site,issue_id,review_key:'general',notes:'plain',uploads:request.uploads},true);
      await call('update_issue',{site,issue_id,review_key:'general',uploads:request.uploads},true);
    }
    await call(tool,request,true);
    const preview = await call(tool,{...request,dry_run:true});
    const delivery = {tool,receipts,request,preview};
    await call(tool,request,true);
    const send = (data = delivery) => inspect('send',draft,review,data);
    assert.equal(send().status,'PASS',JSON.stringify(send().errors));
    assert.equal(inspect('send',draft,{...review,status:'FAIL'},delivery).status,'FAIL');
    assert.equal(send({...delivery,preview:{...preview,changes:[{field:'status_id'}]}}).status,'FAIL');
    const changes = [{notes:request.notes+'!'}, {idempotency_key:'other'}, {status_id:5},
      {description:'追加改寫工單概述的未審核內容'}, {issue_id:11}, {private_notes:true}];
    if (image) {
      const swapped = [{...request.uploads[0],token:'wrong'}];
      assert.ok(send({...delivery,request:{...request,uploads:swapped},
        receipts:[{...receipts[0],token:'wrong'}]}).errors.includes('preview'));
      changes.push({uploads:swapped});
    }
    authorize(send());
    for (const change of changes) {
      const altered = {...request,...change};
      assert.equal(send({...delivery,request:altered}).status,'FAIL');
      await call(tool,altered,true);
    }
    await call(tool === 'update_issue' ? 'add_issue_note' : 'update_issue',request,true);
    assert.equal(calls.puts,0);
    // Failed re-review invalidates the previously approved send, including when the same key is reused.
    const cli = fileURLToPath(new URL('../../skills/redmine-issue-writing/scripts/bdd-review.mjs',import.meta.url));
    const paths = [draft,{...review,status:'FAIL'}].map((value,i) => {
      const path = join(dir,'input'+i+'.json');
      writeFileSync(path,JSON.stringify(value));
      return path;
    });
    assert.throws(() => execFileSync(process.execPath,[cli,'upload',...paths],{stdio:'pipe'}),{status:1});
    await call(tool,request,true);
    authorize(permit);
    await call(tool,request,true);
    delivery.preview = await call(tool,{...request,dry_run:true});
    authorize(send());
    execFileSync(process.execPath,[cli,'snapshot',paths[0]],{stdio:'pipe'});
    await call(tool,request,true);
    assert.throws(() => execFileSync(process.execPath,[cli,'revoke',paths[1]],{stdio:'pipe'}),{status:1});
    writeFileSync(paths[1],JSON.stringify(review));
    execFileSync(process.execPath,[cli,'upload',...paths],{stdio:'pipe'});
    delivery.preview = await call(tool,{...request,dry_run:true});
    const deliveryPath = join(dir,'delivery.json');
    writeFileSync(deliveryPath,JSON.stringify(delivery));
    execFileSync(process.execPath,[cli,'send',...paths,deliveryPath],{stdio:'pipe'});
    const result = await call(tool,request);
    assert.equal(result.bdd_readback.status,'PASS',JSON.stringify(result));
    assert.equal(can_update_redmine({draftReview:send(),readback:result.bdd_readback,
      bdd:{passed:120,failed:0,notRun:0,blocked:0},consistency:'PASS',
      screenshots:{allMasked:true,attachmentsVerified:true}}),kind === 'final');
    assert.equal((await call(tool,request)).replayed,true);
    assert.equal(calls.puts,1);
  });
}

test('wrong author, duplicate, old journal, missing attachments or changed text cannot verify', () => {
  const entry = {id:2,user:{id:5},notes:'approved'};
  const before = {id:1,journals:[],attachments:[]};
  for (const journals of [[],[entry,entry],[{...entry,user:{id:3}}],[{...entry,notes:'wrong'}]]) {
    assert.equal(verifyJournal(before,{id:1,journals},{notes:'approved'},5).status,'UNVERIFIED');
  }
  const after = {...before,journals:[entry]};
  assert.equal(verifyJournal(after,after,{notes:'approved'},5).status,'UNVERIFIED');
  assert.equal(verifyJournal(before,after,{notes:'approved',uploads:[{filename:'01.png'}]},5).status,'UNVERIFIED');
});

test('independent run facts reject changed filters, totals, builds, groups, labels and source digests', t => {
  const {draft} = fixture(t);
  for (const changed of [{...run,scope:'all'},{...rows,groups:[29,13]},
    {...prior,version:run.version,scope:'retest'}, {...run,passed:119,failed:1},
    {...run,label:'排序功能偶發失敗，與本單無關。Search'}]) {
    const bad = {...draft,runs:[changed],notes:summary(changed)+'\n{{image:1}}'};
    assert.ok(inspect('upload',bad,approve(bad)).errors.includes('run record 0'));
  }
  const extra = {...draft, kind:'final', notes:draft.notes+'\n舊版清單查詢結果與這次相符，新版測試沒有失敗。'};
  const blocked = inspect('upload',extra,approve(extra));
  assert.equal(blocked.status,'FAIL');
  assert.equal(blocked.closeable,false);
  assert.ok(blocked.errors.some(e => e.startsWith('unbound failure count')));
  writeFileSync(draft.sources[0],run.excerpt+' changed');
  assert.ok(inspect('upload',draft,approve(draft)).errors.includes('run record 0'));
});

test('journal verification rejects absent IDs, wrong file sizes and mismatching SHA-256', () => {
  const before = {id:1,journals:[],attachments:[]};
  for (const attachment of [{id:9,filesize:0},{filesize:1},{id:9,filesize:1,digest:'a'.repeat(64)}]) {
    const after = {id:1,attachments:[{filename:'a.png',...attachment}],
      journals:[{id:4,user:{id:5},notes:'ok',details:[{property:'attachment',name:attachment.id,new_value:'a.png'}]}]};
    const check = verifyJournal(before,after,{notes:'ok',uploads:[{filename:'a.png'}]},5,[['','b'.repeat(64),true,1]]);
    assert.equal(check.status,'UNVERIFIED');
  }
});

const legacyKeys = [{},{review_key:null},{review_key:'general'}];

test('legacy requirements, questions, diagnosis and reference filenames are not BDD publications', async t => {
  const {dir} = fixture(t);
  const {call,calls} = await mock(t,dir);
  for (const extras of legacyKeys) {
    for (const notes of ['驗收標準：所有單元測試必須全部通過。','轉換後這 1,203 筆全數通過檢核。',
      '補充更正：登入驗證失敗的錯誤碼是 403。','請等 BDD 完成後再通知 PM。','請附上 BDD 結果。',
      '請問 BDD 驗收結果何時提供？','請先確認 BDD 結果再行發布。',
      'BDD 測試規劃已完成。','BDD 設定已完成。','[BDD] 新增測試計畫','已更新 BDD 驗收操作說明。','請先看附件的 BDD 驗收操作說明。','## BDD 測試計畫\n請確認時程。','[BDD] 請提供驗收結果。','請整理本輪 BDD 驗收報告。','驗證碼測試沒有失敗次數上限，請新增限制。']) {
      await call('add_issue_note',{site,issue_id,notes,...extras});
      await call('update_issue',{site,issue_id,description:'## 需求說明\n'+notes,...extras});
    }
    for (const filename of ['bdd-result-schema.json','BDD驗收操作說明.pdf','bdd-results-schema.png']) {
      await call('upload_attachment',{site,file_path:filename,...extras});
    }
  }
  assert.deepEqual(calls,{puts:96,uploads:9});
});

test('BDD headings, corrections, retests and status lines require approval across reply routes', async t => {
  const {dir} = fixture(t);
  const {call,calls} = await mock(t,dir);
  for (const extras of legacyKeys) {
    for (const notes of ['## BDD\n驗證通過。','更正 BDD：本批未重跑。','[BDD] 修正後複測：3 項符合，1 項未執行。',
      'BDD 階段回報：3 項符合、1 項部分驗證。','BDD 驗證報告\n- 3 項符合。',
      'BDD 結論：已修正。','BDD：本批已修正。','[BDD] 本批未重跑。','BDD 設定已完成，實測全數通過。',
      'BＤＤ\n驗證通過。','BDD 驗證：已修正。','請查收，BDD 完成，全部通過。','請協助確認 BDD 已全數通過。','## BDD 驗證\n功能符合。']) {
      await call('add_issue_note',{site,issue_id,notes,...extras},'review');
      await call('update_issue',{site,issue_id,notes,...extras},'review');
      await call('update_issue',{site,issue_id,description:'## 說明\n'+notes,...extras},'review');
    }
    await call('update_issue',{site,issue_id,uploads:[{token:'existing',description:'BDD 驗證通過。'}],...extras},'review');
    await call('upload_attachment',{site,file_path:'bdd-results.png',filename:'01.png',...extras},'review');
    await call('update_issue',{site,issue_id,uploads:[{token:'existing',filename:'bdd-evidence.png'}],...extras},'review');
    for (const filename of ['bdd-results.png','BDD_實測-圖1.png']) {
      await call('upload_attachment',{site,file_path:filename,...extras},'review');
    }
  }
  assert.deepEqual(calls,{puts:0,uploads:0});
});

test('snapshot blocks canonical equivalents, pre-embed text, aliases and old upload tokens', async t => {
  const {dir,draft} = fixture(t);
  const {call,calls} = await mock(t,dir);
  const cli = fileURLToPath(new URL('../../skills/redmine-issue-writing/scripts/bdd-review.mjs',import.meta.url));
  draft.notes = '本批資料已可儲存。\n可再開啟。\n{{image:1}}';
  draft.runs = [];
  const path = join(dir,'draft.json');
  writeFileSync(path,JSON.stringify(draft));
  const {token} = await call('upload_attachment',{site:'alias',file_path:'plain.png'});
  // Even rejected legacy prose must remain registered against bypass.
  assert.throws(() => execFileSync(process.execPath,[cli,'snapshot',path],{stdio:'pipe'}));
  execFileSync(process.execPath,[cli,'revoke',path],{stdio:'pipe'});
  const rendered = draft.notes.replace('{{image:1}}','![](01.png)');
  for (const extras of legacyKeys) for (const name of [site,'alias']) {
    const base = {site:name,issue_id,...extras};
    for (const notes of [rendered+'\n',rendered.replaceAll('\n','\r\n'),'  '+rendered,rendered.replace('![](01.png)','![圖1](<01.png>)'),
      '本批資料已可儲存。\n可再開啟。']) {
      await call('add_issue_note',{...base,notes},'review');
      await call('update_issue',{...base,description:notes},'review');
    }
    await call('add_issue_note',{...base,notes:rendered,uploads:[{token:'another',filename:'other.png'}]},'review');
    await call('update_issue',{...base,notes:'改稿',idempotency_key:draft.idempotency_key},'review');
    await call('upload_attachment',{site:name,...extras,file_path:'renamed.png'},'review');
    await call('update_issue',{...base,uploads:[{token,filename:'other.png'}]},'review');
    await call('add_issue_note',{...base,notes:'plain',uploads:[{token}]},'review');
  }
  await call('create_issue',{site,project_id:'demo',subject:'操作說明',description:'這是一份普通使用說明及相關附件。',due_date:'2028-02-29',uploads:[{token}]},'review');
  assert.deepEqual(calls,{puts:0,uploads:1});
  await call('add_issue_note',{site:'other',issue_id,notes:rendered});
  await call('upload_attachment',{site:'other',file_path:'plain.png'});
  await call('add_issue_note',{site:'alias',issue_id,notes:'請確認明天會議時間。'});
  assert.deepEqual(calls,{puts:2,uploads:2});
});

for (const field of ['idempotency_key','sources']) {
  test('missing '+field+' cannot unbind a failed draft or its evidence', async t => {
    const {dir,draft} = fixture(t);
    const {call,calls} = await mock(t,dir);
    const cli = fileURLToPath(new URL('../../skills/redmine-issue-writing/scripts/bdd-review.mjs',import.meta.url));
    delete draft[field];
    draft.notes = '修正後可以再次查詢。\n{{image:1}}';
    draft.runs = [];
    const path = join(dir,'invalid.json');
    writeFileSync(path,JSON.stringify(draft));
    assert.throws(() => execFileSync(process.execPath,[cli,'snapshot',path],{stdio:'pipe'}));
    for (const extras of legacyKeys) {
      await call('upload_attachment',{site,...extras,file_path:'plain.png'},'review');
      await call('add_issue_note',{site,issue_id,...extras,notes:'修正後可以再次查詢。'},'review');
    }
    assert.deepEqual(calls,{puts:0,uploads:0});
  });
}

for (const kind of ['stage','final','correction']) {
  test(kind+' keeps reports local and validates PM notes before upload and send', t => {
    const {draft} = fixture(t,kind);
    const compact = {...draft, attachments:[], notes:
      '## 修正結果\n- 修正項目 1：部分驗證，查詢列出 120 筆訂單，匯出權限待確認，尚未驗證。'};
    for (const note of [draft,compact]) {
      assert.equal(inspect('upload',note,approve(note)).status,'PASS');
      for (const extra of [summary(run),'受測版本：rev2','測試環境：QA','驗證範圍：全部',
        '測試摘要：全部通過','### 其他資訊補充','### 另請留意','無','先執行查詢再開始測試']) {
        for (const notes of [note.notes.replace('## 修正結果','## 修正結果\n'+extra),note.notes+'\n'+extra]) {
          const bad = {...note,notes};
          const review = approve(bad);
          for (const phase of ['snapshot','upload','send']) {
            assert.ok(inspect(phase,bad,review,{receipts:[],request:{},preview:{}})
              .errors.some(e => e.startsWith('body.')),extra);
          }
        }
      }
    }
    for (const result of ['未驗證，尚未確認退款金額。','未通過，仍顯示原金額 300 元。',
      '阻塞，尚無法送出退款。','查詢回傳 120 筆，包含「其他資訊補充」欄位。']) {
      const note = {...compact,notes:'## 修正結果\n### 修正項目 2：退款\n結果：'+result};
      assert.equal(inspect('upload',note,approve(note)).status,'PASS');
    }
    for (const result of ['已修正。','功能正常','測試通過','受測版本：rev2','測試摘要：通過','上線注意：先更新設定','已修正。'+summary(run)]) {
      const bad = {...compact,notes:'## 修正結果\n### 修正項目 2：退款\n結果：'+result};
      assert.equal(inspect('upload',bad,approve(bad)).status,'FAIL');
    }
    const shared = {...draft,notes:draft.notes+'\n### 修正項目 2：筆數\n結果：頁尾顯示 120 筆。\n圖片 1：同圖片 1，見頁尾。'};
    assert.equal(inspect('upload',shared,approve(shared)).status,'PASS');
    for (const notes of [draft.notes.replace('圖片 1：清單共 120 筆。',''),draft.notes.replace('{{image:1}}','')]) {
      assert.equal(inspect('snapshot',{...draft,notes}).status,'FAIL');
    }
    for (const key of ['versions','counts']) {
      assert.equal(inspect('upload',draft,{...approve(draft),checks:{...checks,[key]:'FAIL'}}).status,'FAIL');
    }
  });
}
