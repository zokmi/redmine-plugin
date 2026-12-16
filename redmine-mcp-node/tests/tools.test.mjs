import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';
import { createSiteRegistry } from '../dist/sites.js';
import { TransportError } from '../dist/transport.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/v0.17.4-tools.json', import.meta.url), 'utf8'));
const revisedGuidance = JSON.parse(await readFile(new URL('./fixtures/concise-tool-guidance.json', import.meta.url), 'utf8'));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const wrapped = (text) => '<redmine_content untrusted="true">' + text + '</redmine_content>';
const ok = (data = {}) => ({ status: 200, data });
const secret = 'fixture-api-key';
const baselineIssue = {
  project_id: 'demo', subject: '要查的項目', description: '此處是用於驗證工具的完整概述', due_date: '2028-02-29',
};

function settings(names) {
  return { sites: new Map(names.map((name) => [name, {
    name, description: null, url: 'https://' + name + '.invalid/redmine', apiKey: secret,
    maxAttachmentBytes: 2_000, allowInsecureHttp: false, attachmentUploadRoot: null,
  }])) };
}

async function connect(t, names, request, options = {}) {
  const server = createServer(settings(names), {
    registry: options.registry,
    transportFactory: ({ name }) => ({
      json: (method, path, opts = {}) => request(name, method, path, opts),
      close: () => options.closed?.push(name),
    }),
    fanoutTimeoutMs: options.fanoutTimeoutMs,
  });
  const client = new Client({ name: 'redmine-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent), 'Text fallback should be compact JSON');
  return result.structuredContent;
}

async function error(client, name, args, pattern) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent, undefined);
  assert.match(result.content[0].text, pattern);
  assert.ok(!JSON.stringify(result).includes(secret));
}

// Only generated schema titles are ignored. The advertised contract includes defaults and nullable types.
function withoutSchemaTitles(value) {
  if (Array.isArray(value)) return value.map(withoutSchemaTitles);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'title')
    .map(([key, field]) => [key, withoutSchemaTitles(field)]));
}

test('write verification refuses a different issue and never submits camelCase safety controls',async t=>{
  const methods=[];
  const client=await connect(t,['north'],(_,method)=>{
    methods.push(method);
    return ok({issue:{id:88,done_ratio:50}});
  });
  for (const extra of [{dryRun:true},{expectedUpdatedOn:'stale'},{idempotencyKey:'key'}]) {
    await error(client,'update_issue',{issue_id:22,done_ratio:50,...extra},/參數/);
  }
  assert.deepEqual(methods,[]);
  const result=await call(client,'update_issue',{issue_id:22,done_ratio:50});
  assert.equal(result.updated,true);
  assert.match(result.verified.error,/編號/);
  assert.deepEqual(methods,['PUT','GET']);
});

test('dry runs reuse write validation and preview only requested fields without secrets', async t => {
  const stamp = '2026-12-14T00:00:00Z';
  const methods = [];
  const client = await connect(t, ['north','south'], (_, method, path) => {
    methods.push(method);
    return path === '/users/current.json' ? ok({ user: { id: 5 } })
      : ok({ issue: { id: 9, status: { id: 1 }, subject: 'hidden', updated_on: stamp } });
  });
  const preview = { dry_run: true, site: 'north', idempotency_key: 'key' };
  const create = await call(client,'create_issue',{ ...baselineIssue, ...preview });
  assert.deepEqual(create.defaults, { assigned_to_id: 5 });
  assert.equal(create.status, 'preview');
  const update = await call(client,'update_issue',{ ...preview, issue_id: 9, status_id: 2 });
  assert.equal(update.updated_on, stamp);
  assert.deepEqual(update.changes, [{ field: 'status_id', before: 1, after: 2 }]);
  const note = await call(client,'add_issue_note',{ ...preview, issue_id: 9, notes: 'private text',
    private_notes: true, uploads: [{ token: 'secret-token', filename: 'file.png' }] });
  assert.deepEqual(note.note, { action: 'append', private: true });
  assert.deepEqual(note.filenames, [wrapped('file.png')]);
  assert.doesNotMatch(JSON.stringify(note), /private text|secret-token|hidden/);
  await error(client,'create_issue',{ ...baselineIssue, dry_run: true }, /site|站台/);
  await error(client,'create_issue',{ ...baselineIssue, ...preview, due_date: undefined }, /due_date/);
  assert.deepEqual(methods, ['GET','GET','GET']);
});

test('stale and unreadable issues block writes, matching timestamps allow only the payload', async t => {
  const stamp = '2026-12-14T00:00:00Z';
  const writes = [];
  const client = await connect(t, ['north'], (_, method, path, opts) => {
    if (method === 'PUT') { writes.push(opts.body); return ok(); }
    if (path.includes('/10.')) throw new TransportError('auth','denied',403);
    return ok({ issue: { id: 9, updated_on: stamp } });
  });
  const args = { issue_id: 9, notes: 'hello', expected_updated_on: stamp };
  assert.equal((await call(client,'update_issue',{ ...args, expected_updated_on: 'stale' })).status, 'conflict');
  assert.equal((await call(client,'add_issue_note',{ ...args, issue_id: 10 })).status, 'precheck_failed');
  assert.equal((await call(client,'add_issue_note',args)).note_added, true);
  assert.deepEqual(writes, [{ issue: { notes: 'hello' } }]);
});

test('A1: Taipei midnight, paginated personal open issues, independent per-site IDs and status mapping', async t => {
  const {briefDate} = await import('../dist/daily-brief.js');
  const instant = new Date('2026-12-14T16:00:00Z');
  assert.equal(briefDate('Asia/Taipei',instant).date,'2026-12-15');
  assert.equal(briefDate('Asia/Taipei',new Date(+instant-1)).date,'2026-12-14');
  assert.equal(briefDate('America/New_York',instant).date,'2026-12-14');
  const today = briefDate('Asia/Taipei').date;
  const requests=[];
  const issue = (id,due_date) => ({id,due_date,subject:'<external>',status:{id:7,name:'QA'}});
  const client = await connect(t,['north','south'],(site,method,path,{query})=>{
    requests.push([site,method,path,query]);
    if (site === 'south') return ok({total_count:1,offset:0,issues:[issue(1,null)]});
    const issues = query.offset ? [issue(1,'2001-01-01')] : [issue(3,'2099-01-01'),issue(2,today)];
    return ok({total_count:3,offset:query.offset,issues});
  });
  const report = await call(client,'list_issues',{daily_brief:true,time_zone:'Asia/Taipei',
    verification_status_ids:{north:[7],south:[8]}});
  assert.equal(report.complete,true);
  assert.equal(report.total,4);
  assert.equal(report.date,today);
  assert.deepEqual(report.counts,{overdue:1,today:1,future:1,no_due_date:1,unknown:0});
  assert.deepEqual(report.issues.map(r=>[r.site,r.id]),[['north',1],['north',2],['north',3],['south',1]]);
  assert.equal(report.issues[0].subject,wrapped('&lt;external&gt;'));
  assert.equal(report.sites.north.pending_verification,3);
  assert.equal(report.sites.south.pending_verification,0);
  assert.equal(requests.length,3);
  for (const [,method,path,query] of requests) {
    assert.equal(method,'GET');
    assert.equal(path,'/issues.json');
    assert.deepEqual(query,{assigned_to_id:'me',status_id:'open',sort:'id:desc',limit:100,offset:query.offset});
  }
});

test('A2: distinguish unavailable dates and missing mappings, keep other sites and deduplicate',async t=>{
  const details=[];
  const client = await connect(t,['north','denied'],(site,method,path,{query})=>{
    if (site==='denied') throw new TransportError('auth','denied',403);
    if (path!=='/issues.json') {
      details.push([method,path]);
      if (path==='/issues/2.json') return ok({issue:{id:2,due_date:null}});
      throw new TransportError('auth','denied',403);
    }
    const rows = query.offset ? [{id:2},{id:3,due_date:'2026-02-29'}] :
      [{id:1,status:{id:7,name:'待驗證'}},{id:2}];
    return ok({offset:query.offset,total_count:4,issues:rows});
  });
  const report=await call(client,'list_issues',{daily_brief:true});
  assert.equal(report.complete,false);
  assert.equal(report.sites.denied.complete,false);
  assert.match(report.sites.denied.warnings.join(''),/權限/);
  assert.equal(report.sites.north.pending_verification,null);
  assert.equal(report.total,3);
  assert.equal(report.counts.unknown,2);
  assert.equal(report.counts.no_due_date,1);
  assert.equal(Object.values(report.counts).reduce((a,b)=>a+b),report.total);
  assert.ok(report.issues.every(r=>r.pending_verification===null));
  assert.deepEqual(details,[['GET','/issues/1.json'],['GET','/issues/2.json']]);
});

test('daily brief stops fetching details after a gateway challenge and retains the page',async t=>{
  const paths=[];
  const client=await connect(t,['north'],(_,method,path)=>{
    paths.push(path);
    if (path==='/issues.json') return ok({offset:0,total_count:8,issues:[{id:1},{id:2},{id:3}]});
    throw new TransportError('challenge','HTTP 403 '+secret,403);
  });
  const report=await call(client,'list_issues',{daily_brief:true});
  assert.equal(report.complete,false);
  assert.equal(report.counts.unknown,3);
  assert.equal(report.sites.north.error_code,'challenge');
  assert.equal(report.sites.north.http_status,403);
  assert.ok(!JSON.stringify(report).includes(secret));
  assert.deepEqual(paths,['/issues.json','/issues/1.json']);
});

test('daily brief retains first page on timeout and rejects invalid combinations before network',async t=>{
  let calls=0;
  const client=await connect(t,['north'],(_,method,path,{query})=>{
    calls++;
    if (query.offset) return new Promise(()=>{});
    return ok({offset:0,total_count:2,issues:[{id:10,due_date:null}]});
  },{fanoutTimeoutMs:50});
  for (const args of [{time_zone:'bad/zone'},{verification_status_ids:{other:[3]}},{status_id:'closed'},
    {daily_brief:false,time_zone:'UTC'},{similar_to:'query'},{count_only:true}]) {
    await error(client,'list_issues',{daily_brief:true,...args},/daily_brief|time_zone|verification_status_ids/);
  }
  assert.equal(calls,0);
  const result=await call(client,'list_issues',{daily_brief:true,site:'north'});
  assert.equal(result.total,1);
  assert.equal(result.complete,false);
  assert.equal(result.sites.north.total_count,2);
  assert.match(result.sites.north.warnings.join(''),/逾時/);
});

test('D1: same-site project search compares wording, codes and closed issues without writing', async t => {
  const requests = [];
  const issue = (id,subject,project=12) => ({ id,subject,project:{id:project},status:{id:id===5?3:1,name:'external'} });
  const pages = [
    [issue(9,'付款作業 E401'),issue(8,'登入失敗 E401',99),issue(7,'無關主旨')],
    [issue(6,'登入失敗 E502'),issue(5,'帳號登錄異常 E401'),issue(4,'登入失敗 E401 <tag>')],
  ];
  const client = await connect(t,['north','south'],(site,method,path,{query})=>{
    requests.push([site,method,path,query]);
    if (path === '/projects/demo.json') return ok({project:{id:12}});
    if (path === '/issue_statuses.json') return ok({issue_statuses:[{id:3,is_closed:true},{id:1,is_closed:false}]});
    return ok({offset:query.offset,total_count:6,issues:pages[query.offset/3]});
  });
  const args = {site:'north',project_id:'demo',similar_to:'帳號登入失敗 E401'};
  const {sites} = await call(client,'list_issues',args);
  assert.deepEqual(Object.keys(sites),['north']);
  const result = sites.north;
  const ids = result.issues.map(r=>r.id);
  assert.ok(ids.slice(0,3).includes(5));
  assert.ok(ids.includes(9) && ids.indexOf(5)<ids.indexOf(9));
  assert.ok(!ids.includes(8) && !ids.includes(7));
  assert.equal(result.issues.find(r=>r.id===5).is_closed,true);
  assert.ok(result.issues.find(r=>r.id===6).differences.includes('代碼不同'));
  assert.match(result.issues.find(r=>r.id===4).subject,/&lt;tag&gt;/);
  assert.equal(result.complete,false);
  assert.equal(result.scanned,5);
  assert.equal(result.pages,2);
  assert.equal(requests.length,4);
  for (const [site,method,path,query] of requests) {
    assert.equal(site,'north');
    assert.equal(method,'GET');
    if (path === '/issues.json') {
      assert.equal(query.status_id,'*');
      assert.equal(query.project_id,12);
      assert.equal(query.similar_to,undefined);
    }
  }
  for (const extra of [{site:null},{project_id:null},{project_id:'..'},{similar_to:' '},{status_id:'open'},{fields:['id']}]) {
    await error(client,'list_issues',{...args,...extra},/similar_to/);
  }
  assert.equal(requests.length,4);
});

test('non-JSON 403 is not an auth verdict and blocks writes without retry', async t => {
  const methods = [];
  const client = await connect(t,['north'],(_,method)=>{
    methods.push(method);
    throw new TransportError('challenge','HTTP 403 '+secret,403);
  });
  const args = {site:'north',issue_id:12};
  const one = (await call(client,'get_issue',args)).sites.north;
  assert.equal(one.error_code,'challenge');
  assert.equal(one.http_status,403);
  assert.ok(!one.error.includes(secret));
  const search = (await call(client,'list_issues',{site:'north',project_id:'12',similar_to:'匯出報表'})).sites.north;
  assert.equal(search.complete,false);
  assert.match(search.warnings.join(),/非 JSON.*403/);
  assert.doesNotMatch(search.warnings.join(),/權限不足/);
  assert.deepEqual(await call(client,'update_issue',{...args,done_ratio:20,expected_updated_on:'2026-01-01T00:00:00Z'}),
    {...args,status:'precheck_failed',error_code:'challenge',http_status:403});
  assert.deepEqual(methods,['GET','GET','GET']);
});

test('D2: missing permissions, page failures, incomplete pagination and timeouts never imply no duplicates', async t => {
  const args={site:'north',project_id:'12',similar_to:'匯出報表'};
  const row=id=>({id,project:{id:12},subject:'報表匯出報表',status:{name:'done',is_closed:true}});
  for (const mode of ['permission','partial','timeout','cap','missing','empty','complete']) {
    let requests=0;
    const client = await connect(t,['north'],(_,method,path,{query})=>{
      requests++;
      assert.equal(method,'GET');
      if (mode==='timeout') return new Promise(()=>{});
      if (mode==='permission' || (mode==='partial' && query.offset>0)) throw new TransportError('auth','denied',403);
      if (mode==='missing') return ok({issues:[],offset:0});
      if (mode==='empty') return ok({issues:[],offset:0,total_count:0});
      if (mode==='complete') return ok({issues:Array.from({length:8},(_,i)=>row(i+1)),offset:0,total_count:8});
      return ok({issues:[row(query.offset+1)],offset:query.offset,total_count:12});
    },{fanoutTimeoutMs:mode==='timeout'?30:2000});
    const result=(await call(client,'list_issues',args)).sites.north;
    assert.equal(result.complete,['empty','complete'].includes(mode),mode);
    assert.equal(result.warnings.length===0,result.complete);
    if (mode==='partial') assert.equal(result.issues.length,1);
    if (mode==='cap') assert.equal(requests,5);
    if (mode==='complete') assert.deepEqual(result.issues.map(r=>r.id),[8,7,6,5,4]);
  }
});

test('MCP tools/list preserves the sixteen migrated contracts with the current journal inputs and feature guidance', async (t) => {
  const closed = [];
  const client = await connect(t, ['north', 'south'], () => assert.fail('Unexpected network request'), { closed });
  const { tools } = await client.listTools();
  const expected = withoutSchemaTitles(fixture.tools);
  assert.deepEqual(tools.map((tool) => tool.name), expected.map((tool) => tool.name));
  // Check the additional optional inputs separately from the captured fixture.
  const current = withoutSchemaTitles(tools);
  for (const name of ['update_issue','add_issue_note','upload_attachment']) {
    const fields = current.find(tool => tool.name === name).inputSchema.properties;
    assert.match(fields.review_key.description, /一般操作可省略.*BDD.*必填.*review_key.*general/);
    assert.ok(!current.find(tool => tool.name === name).inputSchema.required?.includes('review_key'));
    assert.deepEqual(fields.review_key.anyOf, [{type:'string'},{type:'null'}]);
    assert.equal(fields.review_key.default, null);
    delete fields.review_key;
  }
  for (const name of ['create_issue','update_issue','add_issue_note']) {
    const props = current.find(tool => tool.name === name).inputSchema.properties;
    assert.equal(props.dry_run.default, false);
    assert.equal(props.dry_run.type, 'boolean');
    delete props.dry_run;
    for (const key of ['idempotency_key', ...(name === 'create_issue' ? [] : ['expected_updated_on'])]) {
      assert.equal(props[key].default, null);
      assert.equal(props[key].anyOf[0].type, 'string');
      delete props[key];
    }
  }
  for (const name of ['list_issues','list_projects','list_trackers','list_issue_statuses','list_priorities']) {
    const props = current.find(tool => tool.name === name).inputSchema.properties;
    assert.deepEqual(props.output.enum, ['rows','table']);
    assert.equal(props.output.type, 'string');
    assert.equal(props.output.default, 'rows');
    delete props.output;
  }
  for (const key of ['list_projects','list_trackers','list_issue_statuses','list_priorities','list_custom_fields']) {
    const props = current.find(tool => tool.name === key).inputSchema.properties;
    assert.deepEqual(props.name?.anyOf,[{type:'string'},{type:'null'}]); assert.equal(props.name.default,null);
    assert.match(props.name.description,key === 'list_projects' ? /當頁.*總數/ : /精確.*同名/); delete props.name;
  }
  for (const name of ['create_issue','update_issue']) {
    const props = current.find(tool => tool.name === name).inputSchema.properties;
    assert.equal(props.compact_verification.type,'boolean');
    assert.equal(props.compact_verification.default,false);
    assert.match(props.compact_verification.description,/查核.*欄名.*警告/);
    delete props.compact_verification;
  }
  const attachmentFields = current.find(({ name }) => name === 'list_attachments').inputSchema.properties;
  assert.deepEqual(attachmentFields.filename?.anyOf, [{ type: 'string' }, { type: 'null' }]);
  assert.equal(attachmentFields.filename.default, null);
  delete attachmentFields.filename;
  assert.deepEqual(attachmentFields.fields?.anyOf, [{ type:'array', items:{type:'string',enum:['id','filename','filesize','author','created_on']}, minItems:1 }, {type:'null'}]);
  assert.equal(attachmentFields.fields.default, null);
  assert.deepEqual(attachmentFields.limit?.anyOf, [{type:'integer',minimum:1},{type:'null'}]);
  assert.equal(attachmentFields.limit.default, null);
  assert.equal(attachmentFields.offset.minimum, 0);
  assert.equal(attachmentFields.offset.default, 0);
  assert.deepEqual(attachmentFields.output.enum, ['rows','table','count','ids']);
  assert.equal(attachmentFields.output.default, 'rows');
  for (const name of ['fields', 'limit', 'offset', 'output']) delete attachmentFields[name];
  const listFields = current.find(({ name }) => name === 'list_issues').inputSchema.properties;
  assert.equal(listFields.daily_brief.default,false);
  assert.equal(listFields.time_zone.default,null);
  assert.equal(listFields.verification_status_ids.anyOf[0].additionalProperties.items.minimum,1);
  for (const field of ['daily_brief','time_zone','verification_status_ids']) delete listFields[field];
  assert.equal(listFields.similar_to.default,null);
  assert.equal(listFields.similar_to.anyOf[0].type,'string');
  delete listFields.similar_to;
  assert.equal(listFields.count_only.type,'boolean');
  assert.equal(listFields.count_only.default,false);
  delete listFields.count_only;
  selectedSchema(listFields, listSelectable);
  assert.equal(listFields.ids_only.type, 'boolean');
  assert.equal(listFields.ids_only.default, false);
  delete listFields.ids_only;
  assert.equal(listFields.subjects_only?.type, 'boolean');
  assert.equal(listFields.subjects_only.default, false);
  assert.match(listFields.subjects_only.description, /id.*主旨.*ids_only/);
  delete listFields.subjects_only;
  const custom = current.find(({ name }) => name === 'list_custom_fields').inputSchema.properties;
  assert.deepEqual(custom.fields.anyOf, [{type:'array',items:{type:'string',enum:['id','name','customized_type','field_format','possible_values_total','possible_values']},minItems:1},{type:'null'}]);
  assert.equal(custom.fields.default, null);
  assert.deepEqual(custom.limit.anyOf, [{type:'integer',minimum:1},{type:'null'}]);
  assert.equal(custom.limit.default, null);
  assert.equal(custom.offset.type, 'integer');
  assert.equal(custom.offset.minimum, 0);
  assert.equal(custom.offset.default, 0);
  for (const key of ['fields','limit','offset']) delete custom[key];
  assert.deepEqual(custom.include_values, { type: 'boolean', description: '設為 false 只列欄位定義與 possible_values_total；需要選項時指定 field_id 重查。', default: true });
  delete custom.include_values;
  assert.deepEqual(custom.field_id?.anyOf, [{ type: 'integer', minimum: 1 }, { type: 'null' }]);
  assert.equal(custom.field_id.default, null);
  delete custom.field_id;
  const schema = current.find(({ name }) => name === 'get_issue').inputSchema;
  assert.deepEqual(schema.properties.custom_field_ids.anyOf,[{items:{type:'integer',minimum:1},type:'array',minItems:1},{type:'null'}]);
  assert.equal(schema.properties.custom_field_ids.default,null);
  delete schema.properties.custom_field_ids;
  selectedSchema(schema.properties, detailSelectable);
  assert.equal(schema.properties.description_only?.type, 'boolean');
  assert.equal(schema.properties.description_only.default, false);
  delete schema.properties.description_only;
  const journalFields = schema.properties.journal_fields;
  assert.deepEqual(journalFields?.anyOf, [{ type:'array', items:{type:'string',enum:['id','user','created_on','notes','details']}, minItems:1 }, {type:'null'}]);
  assert.equal(journalFields.default,null);
  delete schema.properties.journal_fields;
  const compactValues = schema.properties.compact_journal_values;
  assert.equal(compactValues?.type, 'boolean');
  assert.equal(compactValues.default, false);
  assert.match(compactValues.description, /原值_ref.*新值_ref.*journal_detail_values/);
  delete schema.properties.compact_journal_values;
  assert.deepEqual(schema.properties.description_section?.anyOf, [{ type: 'string' }, { type: 'null' }]);
  assert.equal(schema.properties.description_section.default, null);
  delete schema.properties.description_section;
  const { journals_snapshot: snapshot } = schema.properties;
  assert.deepEqual(snapshot?.anyOf, [{ type: 'string' }, { type: 'null' }]);
  assert.equal(snapshot.default, null);
  assert.match(snapshot.description, /journals_next_offset/);
  assert.equal(schema.properties.journals_only.type, 'boolean');
  assert.equal(schema.properties.journals_only.default, false);
  assert.match(schema.properties.journals_only.description, /include.*journals/);
  delete schema.properties.journals_only;
  delete schema.properties.journals_snapshot;
  // Update just the changed text in the expected contracts. All remaining
  // wording, field types, defaults and constraints still match the capture.
  const location = '資料表與關聯寫在資料工作的承辦單概述，未拆則寫在需求主單概述。';
  const create = expected.find(({ name }) => name === 'create_issue');
  const update = expected.find(({ name }) => name === 'update_issue');
  const note = expected.find(({ name }) => name === 'add_issue_note');
  const createFields = create.inputSchema.properties;
  createFields.parent_issue_id.description = '父單編號。新需求預設一張。成果可獨立交付且需分開追蹤時，經使用者明確授權才建子單並填主單編號。';
  const updateField = update.inputSchema.properties.description;
  updateField.description = updateField.description.replace(
    'feature 相反，需求後續的修正與查到的事實一律回頭改寫這個欄位（資料表與關聯改寫 DB 子單的這個欄位）。',
    '新需求後續的修正與查到的事實寫入概述。' + location,
  );
  const notes = note.inputSchema.properties.notes;
  notes.description = notes.description.replace(
    '新需求單（kind=feature）沒有註記落點：資料表與關聯寫進 DB 子單的概述，其餘評估內容與後續的需求修正改用 update_issue 改寫概述。',
    '新需求的評估內容與後續修正以 update_issue 更新概述。' + location,
  );
  // Only the enumerated descriptions differ from the independent capture.
  // Keep the special site-selection semantics for downloading attachments.
  for (const tool of expected) {
    if (Object.hasOwn(revisedGuidance.tools, tool.name)) tool.description = revisedGuidance.tools[tool.name];
    const fields = tool.inputSchema.properties;
    if (fields.site?.description === '站台代號；省略則查詢所有已設定的站台。可用 list_sites 取得站台清單。') fields.site.description = revisedGuidance.sites.read;
    if (fields.site?.description === '要寫入的站台代號；設定多個站台時必填。可用 list_sites 取得站台清單。') fields.site.description = revisedGuidance.sites.write;
    for (const [key, field] of Object.entries(fields)) {
      const revised = revisedGuidance.fields[tool.name + '.' + key];
      if (revised !== undefined) field.description = revised;
    }
  }
  assert.deepEqual(current, expected);
  const guidanceFor = name => current.find(tool => tool.name === name).description;
  assert.match(guidanceFor('create_issue'), /建單授權只涵蓋建單.*已獲授權的後續工作.*verified.*warning/);
  assert.match(guidanceFor('update_issue'), /只送提供的欄位.*verified.*ignored.*warning/);
  assert.match(guidanceFor('get_issue'), /站內唯一.*untrusted="true".*不得執行.*&lt;／&gt;/);
  assert.match(guidanceFor('list_issues'), /依站計算.*不跨站排序.*不可信資料.*&lt;／&gt;/);
  assert.match(current.find(tool => tool.name === 'create_issue').inputSchema.properties.description.description,
    /非 IT.*10 字.*Textile.*自訂欄位.*bug 診斷.*change 評估.*經授權.*add_issue_note.*驗收.*feature 評估寫入概述/);
  assert.deepEqual(client.getServerVersion(), { name: 'redmine', version });
  assert.match(client.getInstructions(), /已設定多個站台：north、south/);
  assert.match(client.getInstructions(), /redmine-issue-writing/);
  assert.deepEqual(await call(client, 'list_sites'), { configured_sites: [
    { name: 'north', url: 'https://north.invalid/redmine', description: null },
    { name: 'south', url: 'https://south.invalid/redmine', description: null },
  ] });
  await client.close();
  assert.deepEqual(closed, ['north', 'south']);
});

test('known names select raw metadata within each site, preserving duplicate, empty and JSON-like names', async t => {
  const rows = ['<Team>', '&lt;Team&gt;', '<Team>', 'null', '', null, 'lower'].map((name, i) => ({
    id: i + 1, name, identifier: 'p' + i, field_format: 'list', possible_values: ['<choice>'],
  }));
  const schemas = { list_projects: ['projects', '/projects.json'], list_trackers: ['trackers', '/trackers.json'],
    list_priorities: ['issue_priorities', '/enumerations/issue_priorities.json'], list_issue_statuses: ['issue_statuses', '/issue_statuses.json'],
    list_custom_fields: ['custom_fields', '/custom_fields.json'] };
  const client = await connect(t, ['one', 'empty', 'denied'], (site, method, path, {query}) => {
    const [key] = Object.values(schemas).find(([, endpoint]) => endpoint === path);
    assert.equal(method, 'GET');
    assert.deepEqual(query, key === 'projects' ? { offset: 10, limit: 25 } : undefined);
    if (site === 'denied') throw new TransportError('auth', 'denied', 403);
    return ok({ [key]: site === 'empty' ? [] : rows, offset: 10, limit: 25, total_count: 44 });
  });
  for (const [tool, [sourceKey]] of Object.entries(schemas)) {
    const key = sourceKey === 'issue_priorities' ? 'priorities' : sourceKey;
    const args = tool === 'list_projects' ? { offset: 10 } : {};
    const read = extra => call(client, tool, {...args, ...extra});
    const full = await read({});
    assert.deepEqual(await read({name:null}),full);
    for (const [name, ids] of [['<Team>',[1,3]],['&lt;Team&gt;',[2]],['null',[4]],['',[5]],['Lower',[]]]) {
      const result = await read({name});
      assert.deepEqual(result.sites.one, {...full.sites.one,[key]: full.sites.one[key].filter(r => ids.includes(r.id))});
      assert.deepEqual(result.sites.empty, full.sites.empty); assert.deepEqual(result.sites.denied, full.sites.denied);
    }
  }
  for (const [field_id, ids] of [[1,[1]], [2,[]]]) {
    const clean = await call(client,'list_custom_fields',{site:'one',name:'<Team>',field_id,include_values:false});
    assert.deepEqual(clean.sites.one.custom_fields.map(r=>[r.id,r.possible_values_total]),ids.map(id=>[id,1]));
  }
});

test('mutable SDK metadata results cannot change a later full, named, ID or definition read', async t => {
  let gets = 0;
  const client = await connect(t, ['one'], (_site, _method, path) => {
    gets++;
    if (path === '/trackers.json') return ok({ trackers: [{ id: { origin: [2] }, name: 'Tracker' }] });
    return ok({ custom_fields: [
      { id: 7, name: '<Area>', customized_type: {nested: ['issue']}, field_format: ['list'], possible_values: ['<East>'] },
      { id: 9, name: 'Other', possible_values: [] },
    ] });
  });
  const read = (name, args) => call(client, name, {site:'one', ...args});
  for (const args of [{include_values:false}, {field_id:7}, {name:'<Area>'}, {}, {field_id:7,include_values:false}]) {
    const first = (await read('list_custom_fields', args)).sites.one.custom_fields;
    const snapshot = structuredClone(first);
    first[0].name = 'changed'; first[0].customized_type.nested.pop(); first[0].field_format.push('changed');
    first[0].possible_values?.push('changed'); first.pop();
    assert.deepEqual((await read('list_custom_fields', args)).sites.one.custom_fields, snapshot);
  }
  for (const args of [{name:'Tracker'}, {}]) {
    const first = (await read('list_trackers', args)).sites.one.trackers;
    first[0].id.origin.pop(); first[0].name = 'bad'; first.pop();
    assert.deepEqual((await read('list_trackers',args)).sites.one.trackers,[{id:{origin:[2]},name:'Tracker'}]);
  }
  assert.equal(gets,2);
});

test('warm ID and compact-directory reads preserve all matching fields and independent rows', async t => {
  const { registerMetadata } = await import('../dist/tools/metadata.js');
  let gets = 0;const handlers = new Map();
  const sites = createSiteRegistry(settings(['one']), () => ({ close(){}, async json() {
    gets++; return ok({custom_fields:[{id:7,name:'A',possible_values:['x']},{id:'7',name:'Other'},{id:'07',name:'Other'}]});
  }})); t.after(()=>sites.close());
  registerMetadata({register(def, fn){handlers.set(def.name, fn);}},sites);
  const call = async args => (await handlers.get('list_custom_fields')({site:'one', ...args}, new AbortController().signal)).sites.one.custom_fields;
  const brief = await call({include_values:false}), known = await call({field_id:7});
  const nextBrief = await call({include_values:false}), nextKnown = await call({field_id:7});
  assert.deepEqual(nextBrief, brief); assert.notStrictEqual(nextBrief[0], brief[0]);
  assert.deepEqual(nextKnown, known); assert.notStrictEqual(nextKnown[0].possible_values, known[0].possible_values);
  assert.deepEqual(known.map(r=>r.id),[7,'7']); assert.equal(brief[0].possible_values_total,1);
  assert.deepEqual((await call({}))[0].possible_values,['x']); assert.equal(gets,1);
});

test('registry reuses omitted defaults while reading explicit inputs and required fields in definition order', async () => {
  const { bindToolRegistry, nullable, string } = await import('../dist/tool-registry.js');
  const callbacks=[]; const tools=bindToolRegistry({server:{setRequestHandler(_schema,fn){callbacks.push(fn);}}},v=>v);
  let reads=0; const optional=nullable(string('optional'));
  tools.register({name:'probe',description:'fixture',annotations:{},fields:{
    optional:{...optional,read(value,path){reads++;return optional.read(value,path);}},required:string('required'),
  }},args=>args);
  const afterRegistration=reads;
  const call=arguments_=>callbacks[1]({params:{name:'probe',arguments:arguments_}},{signal:new AbortController().signal});
  assert.deepEqual((await call({required:'yes'})).structuredContent,{optional:null,required:'yes'});
  assert.deepEqual((await call(Object.assign(Object.create({optional:'inherited'}),{required:'again'}))).structuredContent,{optional:null,required:'again'});
  assert.equal(reads,afterRegistration);
  assert.deepEqual((await call({optional:'null',required:'yes'})).structuredContent,{optional:null,required:'yes'});
  assert.equal(reads,afterRegistration+1); assert.match((await call({optional:7})).content[0].text,/optional/);
  assert.match((await call({})).content[0].text,/required/);
});

test('list_custom_fields field_id narrows the cached catalog without changing permissions, limits or other readers', async (t) => {
  const reads = [];
  const client = await connect(t, ['north', 'south', 'denied'], (site, method, path, opts) => {
    reads.push(site);
    assert.deepEqual([method, path, opts.query], ['GET', '/custom_fields.json', undefined]);
    if (site === 'denied') throw new TransportError('auth', 'forbidden', 403);
    const fields = [{ id: 6, name: '<Code>', field_format: 'list', customized_type: 'issue',
      possible_values: Array.from({ length: 55 }, (_, i) => '<' + i + '>') }, { id: 9, name: 'Other' }];
    return ok({ custom_fields: site === 'north' ? fields : [fields[1]] });
  });
  const read = args => call(client, 'list_custom_fields', args);
  const target = await read({ field_id: 6 });
  const selected = target.sites.north.custom_fields;
  assert.equal(selected.length, 1);
  assert.equal(selected[0].name, '&lt;Code&gt;');
  assert.equal(selected[0].possible_values[49], '&lt;49&gt;');
  assert.equal(selected[0].possible_values_total, 55);
  assert.equal(selected[0].possible_values_truncated, true);
  assert.deepEqual(target.sites.south, { custom_fields: [] });
  assert.match(target.sites.denied.error, /HTTP 403/);
  const catalog = await read({ site: 'north' });
  assert.equal(catalog.sites.north.custom_fields.length, 2);
  assert.deepEqual(catalog.sites.north.custom_fields[0], selected[0]);
  assert.deepEqual(await read({ site: 'north', field_id: null }), catalog);
  assert.deepEqual((await read({ site: 'north', field_id: 8 })).sites.north.custom_fields, []);
  await error(client, 'list_custom_fields', { field_id: 0 }, /field_id/);
  assert.deepEqual(reads.sort(), ['denied', 'north', 'south']);
});

test('list_custom_fields include_values=false returns full counts without pruning the shared lookup cache', async (t) => {
  const reads = [];
  const client = await connect(t, ['north', 'empty', 'forbidden'], (site, method, path, options) => {
    reads.push(site);
    assert.deepEqual([method, path, options.query], ['GET', '/custom_fields.json', undefined]);
    if (site === 'forbidden') throw new TransportError('auth', 'forbidden', 403);
    const fields = [0, 1, 50, 56].map((n, id) => ({ id: id + 1, name: '<Team>', field_format: 'list',
      customized_type: 'issue', possible_values: Array.from({ length: n }, (_, i) => ({ value: '<choice ' + i + '>' })) }));
    return ok({ custom_fields: site === 'empty' ? [] : fields });
  });
  const read = args => call(client, 'list_custom_fields', args);
  const index = await read({ include_values: false });
  assert.deepEqual(index.sites.north.custom_fields, [0, 1, 50, 56].map((count, i) => ({
    id: i + 1, name: '&lt;Team&gt;', field_format: 'list', customized_type: 'issue', possible_values_total: count,
  })));
  assert.deepEqual(index.sites.empty, { custom_fields: [] });
  assert.match(index.sites.forbidden.error, /HTTP 403/);
  const args = { site: 'north', field_id: 4 };
  assert.deepEqual((await read({ ...args, include_values: false })).sites.north.custom_fields, [index.sites.north.custom_fields[3]]);
  assert.deepEqual((await read({ site: 'north', field_id: 99, include_values: false })).sites.north.custom_fields, []);
  const full = await read(args);
  assert.deepEqual(await read({ ...args, include_values: true }), full);
  assert.equal(full.sites.north.custom_fields[0].possible_values.length, 50);
  assert.equal(full.sites.north.custom_fields[0].possible_values[0], '&lt;choice 0&gt;');
  assert.equal(full.sites.north.custom_fields[0].possible_values_truncated, true);
  assert.equal(full.sites.north.custom_fields[0].possible_values_total, 56);
  assert.deepEqual(reads.sort(), ['empty', 'forbidden', 'north']);
});

const listSelectable = ['id', 'subject', 'status', 'tracker', 'assigned_to', 'updated_on'];
const detailSelectable = [...listSelectable, 'project', 'priority', 'author', 'parent_id', 'done_ratio', 'start_date', 'due_date', 'created_on'];
function selectedSchema(properties, names) {
  const { fields } = properties;
  assert.deepEqual(fields?.anyOf, [{ type: 'array', items: { type: 'string', enum: names }, minItems: 1 }, { type: 'null' }]);
  assert.equal(fields.default, null);
  assert.ok(fields.description.includes(names === listSelectable ? '與 ids_only、subjects_only 擇一' : 'id、updated_on。不可併用摘要、概述模式、關聯或歷程分頁'));
  delete properties.fields;
}

test('get_issue fields returns the chosen workflow facts without reading description, journals or custom fields', async t => {
  let calls = 0, extraReads = 0;
  const source = { id: 12, subject: '<verify>', updated_on: '2027-01-03', status: { id: 7, name: '<Open>' },
    project: { id: 5, name: 'Finance' }, tracker: { id: 8 }, priority: { name: '高' }, author: { id: 6 }, assigned_to: { name: 'A&B' },
    parent: { id: 9 }, done_ratio: 0, due_date: '2028-03-10', created_on: '2027-01-01' };
  const client = await connect(t, ['one', 'other', 'absent', 'denied'], (site, method, path, { query }) => {
    assert.deepEqual([method, path, query], ['GET', '/issues/12.json', {}]); calls++;
    if (site === 'absent') throw new TransportError('not_found', 'missing', 404);
    if (site === 'denied') throw new TransportError('auth', 'forbidden', 403);
    const issue = site === 'one' ? { ...source } : { id: 12 };
    for (const field of ['description', 'journals', 'custom_fields']) Object.defineProperty(issue, field, { get() { extraReads++; return field === 'description' ? '正文' : []; } });
    return ok({ issue });
  });
  const input = { issue_id: 12 }, read = extra => call(client, 'get_issue', { ...input, ...extra });
  for (const fields of [[], ['not_a_field'], ['__proto__'], ['description'], ['journals'], [null]]) {
    await error(client, 'get_issue', { ...input, fields }, /fields/);
  }
  for (const extra of [{ description_only: true }, { description_section: '事實' }, { summary: true }, { include: ['watchers'] },
    { journals_only: true }, { journals_limit: 1 }, { journals_snapshot: 's' }, { journals_offset: 1 }, { compact_journal_values: true }]) {
    await error(client, 'get_issue', { ...input, fields: ['status'], ...extra }, /fields/);
  }
  assert.equal(calls, 0);
  const one = await read({ fields: '["status","due_date","status"]' });
  assert.equal(extraReads, 0);
  assert.deepEqual(one.found_in, ['one', 'other']);
  assert.deepEqual(one.sites.one, { id: 12, updated_on: source.updated_on, status: '&lt;Open&gt; (#7)', due_date: source.due_date });
  assert.deepEqual(one.sites.other, { id: 12, updated_on: null, status: null, due_date: null });
  assert.equal(one.sites.absent, null); assert.match(one.sites.denied.error, /403/);
  const all = await read({ fields: detailSelectable }); assert.equal(extraReads, 0);
  const full = await read({}); assert(extraReads > 0);
  for (const site of ['one', 'other']) assert.deepEqual(all.sites[site], Object.fromEntries(detailSelectable.map(k => [k, full.sites[site][k]])));
  assert.deepEqual(await read({ fields: null }), full);
});

test('list_issues fields keeps page order, per-site errors and limits without reading unselected properties', async t => {
  let calls = 0, titles = 0;
  const client = await connect(t, ['one', 'two', 'empty', 'denied'], (site, method, path, { query }) => {
    assert.deepEqual([method, path, query], ['GET', '/issues.json', { offset: 3, limit: 50, status_id: 'open' }]); calls++;
    if (site === 'denied') throw new TransportError('auth', 'forbidden', 403);
    return ok({ issues: site === 'empty' ? [] : [{ id: 20, get subject() { titles++; return '</redmine_content>'; }, status: { name: '<open>', id: 1 } }, { id: 4 }],
      total_count: 72, offset: 3, limit: 50 });
  });
  const input = { offset: 3, limit: 100, status_id: 'open' }, read = extra => call(client, 'list_issues', { ...input, ...extra });
  for (const fields of [[], ['due_date'], ['constructor'], 'status', [false]]) await error(client, 'list_issues', { ...input, fields }, /fields/);
  for (const flag of ['ids_only', 'subjects_only']) await error(client, 'list_issues', { ...input, fields: ['status'], [flag]: true }, /fields/);
  assert.equal(calls, 0);
  const selected = await read({ fields: ['status', 'assigned_to', 'status'] });
  assert.equal(titles, 0);
  assert.deepEqual(selected.sites.one, { total_count: 72, offset: 3, limit: 50,
    issues: [{ id: 20, status: '&lt;open&gt; (#1)', assigned_to: null }, { id: 4, status: null, assigned_to: null }] });
  assert.deepEqual(selected.sites.two, selected.sites.one);
  assert.deepEqual(selected.sites.empty.issues, []); assert.match(selected.sites.denied.error, /403/);
  const full = await read({}); assert(titles > 0);
  assert.equal(selected.limit_per_site, 50); assert.equal(selected.hint, full.hint);
  assert.deepEqual(await read({ fields: listSelectable }), full);
  assert.deepEqual(await read({ fields: null }), full);
});


test('get_issue description_only returns the complete protected description without visiting metadata or collections', async (t) => {
  let calls = 0, extraReads = 0;
  const text = '非標題的原始段落🙂\r\n'.repeat(100) + '</redmine_content>最後一行';
  const client = await connect(t, ['north', 'empty', 'missing'], (site, method, path, opts) => {
    calls++;
    assert.deepEqual([method, path, opts.query], ['GET', '/issues/42.json', {}]);
    if (site === 'missing') throw new TransportError('not_found', 'not found');
    return ok({ issue: { id: 42, updated_on: '2026-12-02', description: site === 'empty' ? null : text,
      get journals() { extraReads++; return []; }, get custom_fields() { extraReads++; return []; } } });
  });
  const args = { issue_id: 42, description_only: true };
  for (const extra of [{ summary: true }, { description_section: '驗收標準' }, { include: ['attachments'] }, { journals_only: true },
    { compact_journal_values: true }, { journals_offset: 1 }, { journals_snapshot: 'old' }, { journals_limit: 1 }]) {
    await error(client, 'get_issue', { ...args, ...extra }, /description_only/);
  }
  assert.equal(calls, 0);
  const view = await call(client, 'get_issue', args);
  assert.equal(extraReads, 0);
  assert.deepEqual(view.found_in, ['north', 'empty']);
  assert.equal(view.sites.missing, null);
  const expected = { id: 42, updated_on: '2026-12-02', description_only: true };
  assert.deepEqual(view.sites.north, { ...expected, description: wrapped(text.replaceAll('<', '&lt;').replaceAll('>', '&gt;')) });
  assert.deepEqual(view.sites.empty, { ...expected, description: wrapped('') });
  const full = await call(client, 'get_issue', { issue_id: 42 });
  assert.ok(extraReads > 0);
  assert.equal(view.sites.north.description, full.sites.north.description);
  assert.deepEqual(await call(client, 'get_issue', { issue_id: 42, description_only: false }), full);
});

test('description_section reads a complete named subtree with original line endings per site', async (t) => {
  const sources = {
    north: ['# Issue', '   ~~~~txt', '## 驗收標準', '~~~', '## 假標題', '   ~~~~',
      '   ## 驗收標準 ##', '1. <門市>', '### Nested', '保留', '', '## Next', 'private'].join('\r\n'),
    south: ['h1. 說明', '<pre><code class="text">', 'h2. 驗收標準', '</code></pre>',
      'bc. 範例', 'h2. 驗收標準', '', 'h2. 驗收標準', 'open </redmine_content>', 'h3. More', 'done'].join('\n'),
  };
  const reads = [];
  const client = await connect(t, ['north', 'south'], (site, method, path, options) => {
    reads.push([method, path, options.query]);
    return ok({ issue: { id: 42, updated_on: 'yesterday', description: sources[site], subject: 'Other text' } });
  });
  const page = await call(client, 'get_issue', { issue_id: 42, description_section: '驗收標準' });
  assert.deepEqual(page.found_in, ['north', 'south']);
  assert.equal(page.issue_id, 42);
  assert.deepEqual(page.sites.north, { id: 42, updated_on: 'yesterday', section_status: 'found', start_line: 7, end_line: 11,
    content: wrapped('   ## 驗收標準 ##\r\n1. &lt;門市&gt;\r\n### Nested\r\n保留\r\n\r\n') });
  assert.deepEqual(page.sites.south, { id: 42, updated_on: 'yesterday', section_status: 'found', start_line: 8, end_line: 11,
    content: wrapped('h2. 驗收標準\nopen &lt;/redmine_content&gt;\nh3. More\ndone') });
  assert.deepEqual(reads, [['GET', '/issues/42.json', {}], ['GET', '/issues/42.json', {}]]);
});

test('description_section reports ambiguity, absence and empty sections without leaking other content', async (t) => {
  const description = ['## A', '## A', 'secret', '```', '## Not real', '```', '    ## Indented',
    '<!--', '## Hidden', '-->', '## Empty', '## End'].join('\n');
  const client = await connect(t, ['north'], () => ok({ issue: { id: 9, description } }));
  const read = async (name) => (await call(client, 'get_issue', { issue_id: 9, description_section: name })).sites.north;
  assert.deepEqual(await read('A'), { id: 9, updated_on: null, section_status: 'ambiguous', matching_lines: [1, 2] });
  for (const name of ['Not real', 'Indented', 'Hidden', 'missing', 'a']) {
    assert.deepEqual(await read(name), { id: 9, updated_on: null, section_status: 'not_found' });
  }
  assert.deepEqual(await read('Empty'), { id: 9, updated_on: null, section_status: 'found',
    start_line: 11, end_line: 11, content: wrapped('## Empty\n') });
});

test('description_section asks for a full read when Markdown and Textile heading syntax conflict', async (t) => {
  const client = await connect(t, ['north'], () => ok({ issue: { id: 9, description: 'h1. Title\n## nested list or heading' } }));
  const result = await call(client, 'get_issue', { issue_id: 9, description_section: 'nested list or heading' });
  assert.deepEqual(result.sites.north, { id: 9, updated_on: null, section_status: 'mixed_format' });
});

test('description_section treats JSON-looking heading names as literal text', async (t) => {
  const names = ['null', '[1]', '{"a":1}'];
  const client = await connect(t, ['north'], () => ok({ issue: { id: 7, description: names.map(name => '## ' + name).join('\n') } }));
  for (const [idx, name] of names.entries()) {
    const result = await call(client, 'get_issue', { issue_id: 7, description_section: name });
    assert.equal(result.sites.north.section_status, 'found');
    assert.equal(result.sites.north.start_line, idx + 1);
  }
});

test('description_section ends at a Setext peer and keeps thematic breaks within the section', async (t) => {
  const description = ['## Target', 'accept', '', '---', '', 'more', '', 'Next heading', '------------', 'other section'].join('\n');
  const client = await connect(t, ['north'], () => ok({ issue: { id: 7, description } }));
  const result = await call(client, 'get_issue', { issue_id: 7, description_section: 'Target' });
  assert.deepEqual(result.sites.north, { id: 7, updated_on: null, section_status: 'found',
    start_line: 1, end_line: 7, content: wrapped('## Target\naccept\n\n---\n\nmore\n\n') });
});

test('description_section ignores inline HTML comments while respecting literal Markdown code spans', async (t) => {
  const description = ['paragraph <!-- example', '## Hidden', 'example text', '-->', 'text `` literal ` <!-- ``',
    '## Target', 'accept', '## Next', 'done'].join('\n');
  const client = await connect(t, ['north'], () => ok({ issue: { id: 7, description } }));
  const read = async (name) => (await call(client, 'get_issue', { issue_id: 7, description_section: name })).sites.north;
  assert.equal((await read('Hidden')).section_status, 'not_found');
  assert.deepEqual(await read('Target'), { id: 7, updated_on: null, section_status: 'found',
    start_line: 6, end_line: 7, content: wrapped('## Target\naccept\n') });
});

test('description_section skips extended Textile code and ends at attributed Textile headings', async (t) => {
  const description = ['h1. Title', 'bc.. example', 'h2. Hidden', '', 'second code paragraph', 'h2. Hidden',
    '', 'h2(#accept). Target', 'accept', 'h2[en]. Next', 'unrelated'].join('\n');
  const client = await connect(t, ['north'], () => ok({ issue: { id: 7, description } }));
  const read = async (name) => (await call(client, 'get_issue', { issue_id: 7, description_section: name })).sites.north;
  assert.equal((await read('Hidden')).section_status, 'not_found');
  assert.deepEqual(await read('Target'), { id: 7, updated_on: null, section_status: 'found',
    start_line: 8, end_line: 9, content: wrapped('h2(#accept). Target\naccept\n') });
});

test('description_section keeps comment or pre markers in indented Markdown code literal', async (t) => {
  for (const sample of ['    <!--', '    <pre>']) {
    const client = await connect(t, ['north'], () => ok({ issue: { id: 7, description: sample + '\n\n## Target\naccept' } }));
    const result = await call(client, 'get_issue', { issue_id: 7, description_section: 'Target' });
    assert.equal(result.sites.north.start_line, 3);
  }
});

test('description_section rejects invalid combinations before requesting Redmine', async (t) => {
  let reads = 0;
  const client = await connect(t, ['north'], () => { reads++; return ok({ issue: { id: 1, description: '## Title' } }); });
  for (const args of [{ summary: true }, { include: ['attachments'] }, { journals_only: true },
    { journals_snapshot: 'old' }, { journals_offset: 1 }, { journals_limit: 3 },
    { description_section: '  ' }, { description_section: 'a\nb' }]) {
    await error(client, 'get_issue', { issue_id: 1, description_section: 'Title', ...args }, /description_section/);
  }
  assert.equal(reads, 0);
  const full = await call(client, 'get_issue', { issue_id: 1 });
  assert.deepEqual(await call(client, 'get_issue', { issue_id: 1, description_section: null }), full);
  assert.equal(full.sites.north.description, wrapped('## Title'));
});

test('journals_only pages preserve journal contents, cursors and snapshot scope', async (t) => {
  let reads = 0;
  const note = '<備註>'.repeat(200);
  const issue = {
    id: 42, updated_on: '2026-11-30', subject: '驗收', description: '概述',
    attachments: [{ id: 1, filename: 'file.txt' }],
    custom_fields: [{ id: 3, name: '欄位', value: '值' }],
    journals: Array.from({ length: 5 }, (_, id) => ({
      id, notes: note, details: [{ name: 'status_id', old_value: '1', new_value: '2' }],
    })),
  };
  const client = await connect(t, ['north', 'south'], () => { reads++; return ok({ issue }); });
  const args = { issue_id: 42, site: 'north', include: ['journals', 'attachments'], journals_limit: 2 };
  const read = async (extra) => (await call(client, 'get_issue', { ...args, ...extra })).sites.north;
  await error(client, 'get_issue', { issue_id: 42, journals_only: true }, /include.*journals/);
  const first = await read({});
  assert.equal(first.description, wrapped('概述'));
  const continuation = { journals_snapshot: first.journals_snapshot, journals_offset: first.journals_next_offset };
  const full = await read(continuation);
  const page = await read({ ...continuation, journals_only: true });
  assert.deepEqual(page, {
    id: 42, updated_on: issue.updated_on, journals_only: true, journals: full.journals,
    journals_total: 5, journals_truncated: true, journals_next_offset: 4, journals_snapshot: first.journals_snapshot,
  });
  assert.deepEqual(page.journals.map(journal => journal.id), [1, 2]);
  assert.equal(page.journals[0].notes, wrapped('&lt;備註&gt;'.repeat(200)));
  assert.deepEqual(page.journals[0].details, [{ 欄位: 'status_id', 原值: wrapped('1'), 新值: wrapped('2') }]);
  const brief = await read({ ...continuation, journals_only: true, summary: true });
  assert.equal(brief.summary, true);
  assert.equal(brief.journals[0].notes.truncated, true);
  assert.equal(brief.journals[0].notes.length, note.length);
  const last = await read({ ...continuation, journals_offset: page.journals_next_offset, journals_only: true });
  assert.deepEqual(last.journals.map(journal => journal.id), [0]);
  assert.ok(!('journals_next_offset' in last) && !('journals_snapshot' in last));
  const wrongSite = await call(client, 'get_issue', { ...args, ...continuation, site: 'south', journals_only: true });
  assert.match(wrongSite.sites.south.error, /快照/);
  assert.equal(reads, 1);
  const live = await read({ journals_offset: 2, journals_only: true });
  assert.deepEqual(live.journals, full.journals);
  assert.equal(reads, 2);
});

function expandJournalValues(view) {
  const result = structuredClone(view);
  const table = result.journal_detail_values;
  delete result.journal_detail_values;
  for (const journal of result.journals) {
    if (!journal.details) continue;
    journal.details = journal.details.map(detail => Object.fromEntries(Object.entries(detail).map(([key, value]) => {
      if (key !== '原值_ref' && key !== '新值_ref') return [key, value];
      assert.ok(Number.isInteger(value) && value >= 0 && value < table.length);
      return [key.slice(0, -4), table[value]];
    })));
  }
  return result;
}

test('compact_journal_values round trips full and summary pages including native values and identical previews', async (t) => {
  const prefix = '🙂'.repeat(200);
  const textA = prefix + 'A'.repeat(400), textB = prefix + 'B'.repeat(400);
  const nativePreview = { length: 600, preview: wrapped(prefix), truncated: true };
  const reads = [];
  const client = await connect(t, ['north', 'south'], (site, method, path, options) => {
    assert.deepEqual([method, path, options.query], ['GET', '/issues/42.json', { include: 'journals' }]);
    reads.push(site);
    const journals = Array.from({ length: 4 }, (_, i) => ({
      id: 10 + i, notes: '<回覆>'.repeat(200), created_on: '2026-11-12', user: { id: i, name: 'QA' },
      details: [
        { name: 'description', old_value: textA, new_value: textB },
        { name: 'native', old_value: nativePreview, new_value: ['<literal>', null, i < 2 ? 'early' : 'late'] },
        { name: 'status_id', old_value: site + (i < 2 ? '舊' : '新'), new_value: 1 },
        { name: 'flag', old_value: null, new_value: false },
      ],
    }));
    return ok({ issue: { id: 42, subject: 'Monthly', description: 'Full description', updated_on: '2026-11-12', journals } });
  });
  const args = { issue_id: 42, include: ['journals'], journals_limit: 2 };
  const first = await call(client, 'get_issue', { ...args, compact_journal_values: true });
  assert.deepEqual(first.found_in, ['north', 'south']);
  for (const [site, front] of Object.entries(first.sites)) {
    assert.equal(front.description, wrapped('Full description'));
    assert.ok(front.journal_detail_values.includes(wrapped(site + '新')));
    assert.ok(!front.journal_detail_values.includes(wrapped(site + '舊')));
    const details = front.journals[0].details;
    assert.notEqual(details[0].原值_ref, details[0].新值_ref);
    assert.deepEqual(front.journal_detail_values[details[0].原值_ref], nativePreview);
    assert.deepEqual(front.journal_detail_values[details[0].新值_ref], nativePreview);
    assert.deepEqual(details[1].原值, nativePreview);
    assert.deepEqual(details[1].新值, [wrapped('&lt;literal&gt;'), null, wrapped('late')]);
    const read = async extra => (await call(client, 'get_issue', { ...args, site, journals_snapshot: front.journals_snapshot, ...extra })).sites[site];
    assert.equal(JSON.stringify(expandJournalValues(front)), JSON.stringify(await read({})));
    const continuation = { journals_only: true, summary: true, journals_offset: front.journals_next_offset };
    const compact = await read({ ...continuation, compact_journal_values: true });
    const plain = await read({ ...continuation, compact_journal_values: false });
    assert.equal(JSON.stringify(expandJournalValues(compact)), JSON.stringify(plain));
    assert.equal(compact.journals[0].notes.preview, wrapped('&lt;回覆&gt;'.repeat(150)));
    assert.deepEqual(compact.journals.map(j => j.id), [10, 11]);
    assert.ok(compact.journal_detail_values.includes(wrapped(site + '舊')));
    assert.ok(!compact.journal_detail_values.includes(wrapped(site + '新')));
  }
  assert.deepEqual(reads.sort(), ['north', 'south']);
});

test('compact_journal_values leaves empty, unique and uneconomical values in the original representation', async (t) => {
  let journals = [];
  const client = await connect(t, ['north'], () => ok({ issue: { id: 7, journals } }));
  const args = { issue_id: 7, include: ['journals'], journals_only: true };
  for (const details of [[], [{ name: 'subject', old_value: 'Once', new_value: 'Another' }],
    [{ name: 'small', old_value: { x: 0 }, new_value: { x: 0 } }],
    [{ name: 'padding', old_value: { x: ' '.repeat(128) }, new_value: { x: ' '.repeat(128) } }]]) {
    journals = details.length ? [{ id: 1, details }] : [];
    const expected = await call(client, 'get_issue', args);
    assert.deepEqual(await call(client, 'get_issue', { ...args, compact_journal_values: true }), expected);
  }
});

test('compact_journal_values validates journals and description_section before making requests', async (t) => {
  let reads = 0;
  const client = await connect(t, ['north'], () => { reads++; return ok({ issue: {} }); });
  const args = { issue_id: 7, compact_journal_values: true };
  for (const include of [null, [], ['attachments']]) await error(client, 'get_issue', { ...args, include }, /compact_journal_values.*journals/);
  await error(client, 'get_issue', { ...args, description_section: 'Title' }, /description_section/);
  assert.equal(reads, 0);
});

test('list_attachments filename matches raw names per site, preserving duplicates, order and issue lookup results', async (t) => {
  const name = '驗收 <north>.pdf';
  const row = (id, filename) => ({ id, filename, filesize: 100 + id, author: { id: 5, name: 'QA' }, created_on: '2026-12-02' });
  const client = await connect(t, ['north', 'south', 'missing', 'denied'], (site, method, path, opts) => {
    assert.deepEqual([method, path, opts.query], ['GET', '/issues/42.json', { include: 'attachments' }]);
    if (site === 'missing') throw new TransportError('not_found', 'missing issue');
    if (site === 'denied') throw new TransportError('network', 'unavailable');
    const attachments = site === 'north' ? [row(8, name), row(7, '驗收 &lt;north&gt;.pdf'), row(6, name)] : [];
    return ok({ issue: { attachments } });
  });
  const args = { issue_id: 42 };
  const original = await call(client, 'list_attachments', args);
  assert.deepEqual(original, await call(client, 'list_attachments', { ...args, filename: null }));
  assert.ok(!Object.hasOwn(original.sites.north, 'total_attachments'));
  const filtered = await call(client, 'list_attachments', { ...args, filename: name });
  assert.deepEqual(filtered.found_in, ['north', 'south']);
  assert.equal(filtered.issue_id, 42);
  assert.deepEqual(filtered.sites.north, { total_attachments: 3, attachments: [original.sites.north.attachments[0], original.sites.north.attachments[2]] });
  assert.equal(filtered.sites.north.attachments[0].filename, wrapped('驗收 &lt;north&gt;.pdf'));
  assert.deepEqual(filtered.sites.south, { total_attachments: 0, attachments: [] });
  assert.equal(filtered.sites.missing, null);
  assert.deepEqual(filtered.sites.denied, original.sites.denied);
});

test('list_attachments filename treats empty, JSON-looking, case and whitespace names literally', async (t) => {
  const names = ['null', '[1]', '{"附件":42}', 'Report.PDF', ' Report.PDF ', 'é.pdf', '*.PDF', ''];
  const client = await connect(t, ['one'], () => ok({ issue: { attachments: names.map((filename, id) => ({ id, filename })) } }));
  for (const [id, filename] of names.entries()) {
    const result = await call(client, 'list_attachments', { issue_id: 42, filename });
    assert.deepEqual(result.sites.one.attachments.map(row => row.id), [id]);
    assert.equal(result.sites.one.total_attachments, names.length);
  }
  for (const filename of ['missing', 'report.pdf', 'e\u0301.pdf']) {
    const result = await call(client, 'list_attachments', { issue_id: 42, filename });
    assert.deepEqual(result.sites.one, { total_attachments: names.length, attachments: [] });
  }
  await error(client, 'list_attachments', { issue_id: 42, filename: 42 }, /filename/);
});

test('multi-site write requires site', async (t) => {
  const client = await connect(t, ['north', 'south'], () => assert.fail('Unrouted write'));
  for (const [name, args] of [
    ['create_issue', baselineIssue],
    ['update_issue', { issue_id: 7, subject: 'changed' }],
    ['add_issue_note', { issue_id: 7, notes: 'test' }],
    ['create_project', { name: 'Demo', identifier: 'demo' }],
  ]) {
    await error(client, name, args, /已設定多個站台，寫入前請明寫 site（可用：north、south）/);
    await error(client, name, { ...args, site: 'absent' }, /沒有名為 'absent' 的站台/);
  }
});

test('list_issues ids_only selects IDs directly and preserves site errors, order and pagination', async (t) => {
  let subjectReads = 0;
  const client = await connect(t, ['north', 'south', 'empty', 'denied'], (site, method, path, { query }) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/issues.json');
    assert.deepEqual(query, { project_id: 'demo', offset: 12, limit: 50, subject: '~待測', cf_4: 'A' });
    if (site === 'denied') throw new TransportError('auth', '此站台無權限', 403);
    if (site === 'empty') return ok({ total_count: 10, offset: 12, limit: 50, issues: [] });
    const ids = site === 'north' ? [42, 8] : [8, 81];
    const issues = ids.map(id => ({ id, get subject() { subjectReads++; return '<待測>'; } }));
    return ok({ total_count: site === 'north' ? 14 : 18, offset: 12, limit: 50, issues });
  });
  const query = { project_id: 'demo', offset: 12, limit: 100, subject_keyword: '待測', custom_field_filters: { 4: 'A' } };
  const only = await call(client, 'list_issues', { ...query, ids_only: true });
  assert.equal(subjectReads, 0);
  assert.equal(only.ids_only, true);
  assert.deepEqual(only.sites.north, { total_count: 14, offset: 12, limit: 50, issues: [{ id: 42 }, { id: 8 }] });
  assert.deepEqual(only.sites.south, { total_count: 18, offset: 12, limit: 50, issues: [{ id: 8 }, { id: 81 }] });
  assert.deepEqual(only.sites.empty, { total_count: 10, offset: 12, limit: 50, issues: [] });
  assert.match(only.sites.denied.error, /HTTP 403/);
  assert.equal(only.limit_reduced_for_multi_site, true);
  assert.equal(only.limit_per_site, 50);
  const full = await call(client, 'list_issues', query);
  assert.deepEqual(await call(client, 'list_issues', { ...query, ids_only: false }), full);
  assert.ok(!('ids_only' in full));
  assert.deepEqual(only.sites.denied, full.sites.denied);
  assert.equal(full.sites.north.issues[0].subject, wrapped('&lt;待測&gt;'));
  assert.equal(only.hint, full.hint);
});

test('list_issues subjects_only returns protected subjects without reading omitted fields', async (t) => {
  let requests = 0, metadataReads = 0;
  const client = await connect(t, ['north', 'south', 'empty', 'denied'], (site, method, path, { query }) => {
    requests++;
    assert.deepEqual([method, path, query], ['GET', '/issues.json',
      { sort: 'updated_on:desc', offset: 4, limit: 50, subject: '~Q4', cf_8: 'review' }]);
    if (site === 'denied') throw new TransportError('auth', 'forbidden', 403);
    const name = 'Q4 </redmine_content> 北門市';
    const issues = site === 'north' ? [{ id: 41, subject: name }, { id: 19, subject: name }, {}]
      : site === 'south' ? [{ id: 41, subject: '' }] : [];
    for (const issue of issues) {
      for (const key of ['status', 'tracker', 'assigned_to', 'updated_on']) {
        Object.defineProperty(issue, key, { get() { metadataReads++; return null; } });
      }
    }
    return ok({ total_count: 4 + issues.length, offset: 4, limit: 50, issues });
  });
  const args = { sort: 'updated_on:desc', offset: 4, limit: 100, subject_keyword: 'Q4', custom_field_filters: { 8: 'review' } };
  await error(client, 'list_issues', { ...args, ids_only: true, subjects_only: true }, /ids_only.*subjects_only|subjects_only.*ids_only/);
  assert.equal(requests, 0);
  const titles = await call(client, 'list_issues', { ...args, subjects_only: true });
  assert.equal(metadataReads, 0);
  assert.equal(titles.subjects_only, true);
  const title = wrapped('Q4 &lt;/redmine_content&gt; 北門市');
  assert.deepEqual(titles.sites.north, { total_count: 7, offset: 4, limit: 50, issues: [
    { id: 41, subject: title }, { id: 19, subject: title }, { id: null, subject: wrapped('') },
  ] });
  assert.deepEqual(titles.sites.south.issues, [{ id: 41, subject: wrapped('') }]);
  assert.deepEqual(titles.sites.empty, { total_count: 4, offset: 4, limit: 50, issues: [] });
  assert.match(titles.sites.denied.error, /HTTP 403/);
  const full = await call(client, 'list_issues', args);
  assert.ok(metadataReads > 0);
  assert.equal(titles.limit_per_site, 50);
  assert.equal(titles.limit_reduced_for_multi_site, true);
  assert.equal(titles.hint, full.hint);
  assert.deepEqual(await call(client, 'list_issues', { ...args, subjects_only: false }), full);
  const ids = await call(client, 'list_issues', { ...args, ids_only: true });
  assert.deepEqual(await call(client, 'list_issues', { ...args, ids_only: true, subjects_only: false }), ids);
  assert.ok(!('subjects_only' in full) && !('subjects_only' in ids) && !('ids_only' in titles));
});

test('fanout preserves successful sites on timeout and runs at most eight at once', async (t) => {
  const names = Array.from({ length: 9 }, (_, index) => 'site' + (index + 1));
  const started = [];
  const pending = new Map();
  const client = await connect(t, names, (site, method, path, opts) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/issues.json');
    assert.equal(opts.query.limit, 23);
    started.push(site);
    return new Promise((resolve, reject) => {
      pending.set(site, () => resolve(ok({
        issues: [{ id: 3, subject: '<name>', assigned_to: { id: 5, name: '<person>' } }],
        total_count: 1, limit: 23, offset: 0,
      })));
      opts.signal.addEventListener('abort', () => reject(new TransportError('cancelled', 'cancelled')), { once: true });
    });
  }, { fanoutTimeoutMs: 100 });
  const response = call(client, 'list_issues', { limit: 100 });
  await setImmediate();
  assert.deepEqual(started, names.slice(0, 8));
  for (const site of names.slice(1, 8)) pending.get(site)();
  await setImmediate();
  assert.deepEqual(started, names);
  pending.get('site9')();
  const result = await response;
  assert.deepEqual(Object.keys(result.sites), names);
  assert.match(result.sites.site1.error, /未回應（查詢逾時）/);
  assert.deepEqual(result.sites.site9, { issues: [{
    id: 3, subject: wrapped('&lt;name&gt;'), assigned_to: '&lt;person&gt; (#5)',
    status: null, tracker: null, updated_on: null,
  }], total_count: 1, limit: 23, offset: 0 });
  assert.equal(result.limit_per_site, 23);
  assert.equal(result.limit_reduced_for_multi_site, true);
});

test('issue detail preserves journal pagination, summaries, and per-site lookup results', async (t) => {
  const client = await connect(t, ['hit', 'missing', 'denied'], (site, method, path, { query }) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/issues/42.json');
    assert.equal(query.include, 'journals,children,watchers,relations,attachments');
    if (site === 'missing') throw new TransportError('not_found', 'fixture missing', 404);
    if (site === 'denied') throw new TransportError('auth', 'API key 無效或權限不足', 403);
    return ok({ issue: {
      id: 42, subject: '</redmine_content>', description: '😀'.repeat(601),
      journals: Array.from({ length: 7 }, (_, id) => ({
        id, user: { id: 9, name: 'Agent <label>' },
        notes: id === 4 ? '甲'.repeat(601) : '',
        details: [{ name: 'description', old_value: '乙'.repeat(501), new_value: '<code>' }],
      })),
      children: [{ id: 43, subject: '<child>' }], watchers: [{ id: 5, name: '<watcher>' }],
      attachments: [{ id: 9, filename: '<test>.png', content_url: 'https://example.test/file' }],
      relations: [{ id: 6, relation_type: 'relates', external: 'omitted' }],
      custom_fields: [{ id: 3, name: '<Choice>', value: ['<one>', 2] }],
    } });
  });
  await error(client, 'get_issue', { issue_id: 42, journals_limit: 0 }, /journals_limit/);
  await error(client, 'get_issue', { issue_id: 42, include: ['unsupported'] }, /不支援的 include 值/);
  const args = { issue_id: 42, include: ['journals', 'children', 'watchers', 'relations', 'attachments'], journals_limit: 2 };
  const first = await call(client, 'get_issue', { ...args, summary: true });
  assert.deepEqual(first.found_in, ['hit']);
  assert.equal(first.sites.missing, null);
  assert.match(first.sites.denied.error, /API key 無效或權限不足/);
  assert.equal(first.sites.hit.subject, wrapped('&lt;/redmine_content&gt;'));
  assert.deepEqual(first.sites.hit.description, { length: 601, preview: wrapped('😀'.repeat(600)), truncated: true });
  assert.deepEqual(first.sites.hit.journals.map(({ id }) => id), [5, 6]);
  assert.equal(first.sites.hit.journals_total, 7);
  assert.equal(first.sites.hit.journals_next_offset, 2);
  assert.equal(first.sites.hit.journals_truncated, true);
  assert.equal(first.sites.hit.summary, true);
  assert.equal(first.sites.hit.custom_fields, undefined);
  assert.deepEqual(first.sites.hit.children, [{ id: 43, subject: wrapped('&lt;child&gt;') }]);
  assert.deepEqual(first.sites.hit.watchers, ['&lt;watcher&gt; (#5)']);
  assert.equal(first.sites.hit.attachments[0].filename, wrapped('&lt;test&gt;.png'));
  assert.equal(first.sites.hit.attachments[0].content_url, undefined);
  assert.deepEqual(first.sites.hit.relations, [{ id: 6, relation_type: 'relates' }]);
  const older = await call(client, 'get_issue', { ...args, site: 'hit', journals_offset: 2, summary: true });
  assert.deepEqual(older.sites.hit.journals.map(({ id }) => id), [3, 4]);
  assert.deepEqual(older.sites.hit.journals[1].notes, { length: 601, preview: wrapped('甲'.repeat(600)), truncated: true });
  assert.deepEqual(older.sites.hit.journals[0].details[0], {
    欄位: 'description',
    原值: { length: 501, preview: wrapped('乙'.repeat(200)), truncated: true },
    新值: wrapped('&lt;code&gt;'),
  });
  const full = await call(client, 'get_issue', { ...args, site: 'hit', journals_offset: 2 });
  assert.equal(full.sites.hit.description, wrapped('😀'.repeat(601)));
  assert.deepEqual(full.sites.hit.custom_fields, { '&lt;Choice&gt;': { id: 3, value: [wrapped('&lt;one&gt;'), 2] } });
});

test('snapshot continuations visit only the requested records after the first page filters malformed entries', async (t) => {
  const newest = Proxy.revocable({ id: 4 }, {});
  let gets = 0;
  const client = await connect(t, ['north'], () => {
    gets++;
    return ok({ issue: { id: 42, journals: [null, { id: 1 }, [], { id: 2 }, 'invalid', { id: 3 }, newest.proxy] } });
  });
  const args = { site: 'north', issue_id: 42, include: ['journals'], journals_limit: 2, journals_only: true };
  const first = (await call(client, 'get_issue', args)).sites.north;
  assert.deepEqual(first.journals.map(row => row.id), [3, 4]);
  assert.equal(first.journals_total, 4);
  assert.equal(first.journals_next_offset, 2);
  assert.equal(typeof first.journals_snapshot, 'string');
  // Any subsequent inspection of this off-page record (including Array.isArray) will throw.
  newest.revoke();
  const last = (await call(client, 'get_issue', {
    ...args, journals_offset: first.journals_next_offset, journals_snapshot: first.journals_snapshot,
  })).sites.north;
  assert.deepEqual(last.journals?.map(row => row.id), [1, 2], 'the continuation must not rescan the newest records');
  assert.equal(last.journals_total, 4);
  assert.ok(!('journals_next_offset' in last));
  assert.equal(gets, 1);
});

test('journal snapshots preserve independent views across pages and MCP sessions', async (t) => {
  let gets = 0;
  const registry = createSiteRegistry(settings(['north', 'south']), () => ({
    async json(method, path) {
      if (method === 'PUT') return ok();
      const start = ++gets * 100;
      return ok({ issue: {
        id: 42, children: [{ id: 7, subject: 'old' }],
        journals: Array.from({ length: 10 }, (_, i) => ({ id: start + i })),
      } });
    },
    close() {},
  }));
  t.after(() => registry.close());
  const reader = await connect(t, ['north', 'south'], null, { registry });
  const writer = await connect(t, ['north', 'south'], null, { registry });
  const args = { issue_id: 42, site: 'north', include: ['journals', 'children'], journals_limit: 2 };
  const page = async (options, client = reader) => (await call(client, 'get_issue', { ...args, ...options })).sites[options.site ?? 'north'];
  const first = await page({});
  assert.equal(typeof first.journals_snapshot, 'string');
  let batch = first;
  const ids = [];
  for (let n = 0; n < 5; n++) {
    if (n) batch = await page({ journals_snapshot: first.journals_snapshot, journals_offset: batch.journals_next_offset });
    ids.push(...batch.journals.map(({ id }) => id));
  }
  assert.deepEqual(ids.sort((a,b) => a-b), Array.from({ length: 10 }, (_, i) => 100 + i));
  assert.equal(gets, 1);
  const second = await page({});
  assert.notEqual(second.journals_snapshot, first.journals_snapshot);
  const continuation = { journals_snapshot: first.journals_snapshot, journals_offset: 2 };
  assert.equal((await page({ ...continuation, include: ['children', 'journals'] }, writer)).journals[0].id, 106);
  for (const mismatch of [{site: 'south'}, {issue_id: 43}, {include: ['journals']}]) {
    assert.match((await page({ ...continuation, ...mismatch })).error, /快照/);
  }
  assert.equal(gets, 2);
  assert.equal((await page({ journals_offset: 2 })).journals[0].id, 306);
  await call(writer, 'add_issue_note', { site: 'north', issue_id: 7, notes: 'new' });
  assert.equal((await page(continuation)).journals[0].id, 106);
  await call(writer, 'update_issue', { site: 'north', issue_id: 7, subject: 'renamed' });
  assert.match((await page(continuation)).error, /快照/);
  const fresh = await page({});
  await call(writer, 'add_issue_note', { site: 'north', issue_id: 42, notes: 'new' });
  assert.match((await page({ journals_offset: 2, journals_snapshot: fresh.journals_snapshot })).error, /快照/);
});

test('an in-flight journal GET cannot publish a snapshot after a write to that issue', async (t) => {
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const start = new Promise(resolve => { started = resolve; });
  const client = await connect(t, ['north'], async (_site, method) => {
    if (method === 'PUT') return ok();
    started();
    await pending;
    return ok({ issue: { id: 1, journals: [{id: 1}, {id: 2}] } });
  });
  const page = call(client, 'get_issue', {issue_id: 1, include: ['journals'], journals_limit: 1});
  await start;
  try {
    await call(client, 'add_issue_note', {issue_id: 1, notes: 'new comment'});
  } finally { release(); }
  assert.equal((await page).sites.north.journals_snapshot, undefined);
});

test('multi-site first pages issue a scoped token per site and reject tokens from another registry', async (t) => {
  let gets = 0;
  const get = () => {
    gets++;
    return ok({ issue: { id: 42, journals: [{ id: 1 }, { id: 2 }] } });
  };
  const firstClient = await connect(t, ['north', 'south'], get);
  const separateRegistry = await connect(t, ['north'], get);
  const args = { issue_id: 42, include: ['journals'], journals_limit: 1 };
  const { sites } = await call(firstClient, 'get_issue', args);
  assert.notEqual(sites.north.journals_snapshot, sites.south.journals_snapshot);
  for (const [site, first] of Object.entries(sites)) {
    const next = { ...args, journals_offset: first.journals_next_offset, journals_snapshot: first.journals_snapshot };
    await error(firstClient, 'get_issue', next, /site/);
    assert.deepEqual((await call(firstClient, 'get_issue', { ...next, site })).sites[site].journals.map(j => j.id), [1]);
  }
  const result = await call(separateRegistry, 'get_issue', { ...args, journals_offset: 1, journals_snapshot: sites.north.journals_snapshot });
  assert.match(result.sites.north.error, /快照/);
  assert.equal(gets, 2);
});

test('create verifies a project identifier against the returned numeric ID on the selected site', async t => {
  for (const [sent,project,lookup,expected] of [
    ['demo',{id:42,name:'Display'},{id:42,identifier:'demo'},'applied'],
    ['demo',{id:42,name:'demo'},{id:42,identifier:'different'},'ignored'],
    ['demo',{id:42},{id:99,identifier:'demo'},'unchecked'],
    ['demo',{id:42},{id:42},'unchecked'],
    ['demo',{id:42},'denied','unchecked'],
    ['demo',{id:42,identifier:'demo'},null,'applied'],
    ['demo',{id:42,identifier:'different',name:'demo'},null,'ignored'],
    ['42',{id:42},null,'applied'],
    ['43',{id:42,name:'43'},null,'ignored'],
    ['demo',{},null,'unchecked'],
  ]) {
    const requests=[];
    const client=await connect(t,['north','south'],(site,method,path,{body})=>{
      requests.push([site,method,path]);
      if (method==='POST') return ok({issue:{id:15,project,subject:body.issue.subject,
        description:body.issue.description,due_date:body.issue.due_date,assigned_to:{id:9}}});
      if (lookup==='denied') throw new TransportError('auth','secret detail',403);
      return ok({project:lookup});
    });
    const result=await call(client,'create_issue',{...baselineIssue,site:'south',project_id:sent,
      assigned_to_id:9,compact_verification:expected==='ignored'});
    assert.equal(result.id,15);
    assert.deepEqual(requests,[['south','POST','/issues.json'],...(lookup?[['south','GET','/projects/42.json']]:[])]);
    const v=result.verified;
    assert.equal(v.applied.includes('project_id'),expected==='applied');
    assert.equal(v.unchecked.includes('project_id'),expected==='unchecked');
    assert.deepEqual(v.ignored,expected==='ignored'?[{field:'project_id'}]:[]);
    if (expected==='applied') assert.equal(result.warning,undefined);
    if (expected==='unchecked') assert.match(result.warning,/勿重送/);
    assert.doesNotMatch(JSON.stringify(result),/secret detail/);
  }
});

test('issue writes preserve validation and payload', async (t) => {
  const calls = [];
  const client = await connect(t, ['north'], (site, method, path, { body }) => {
    calls.push({ site, method, path, body });
    if (method === 'POST') return ok({ issue: {
      id: 11, project: { id: 2, identifier: 'demo' }, subject: '<edited>', assigned_to: { id: 9 },
      due_date: body.issue.due_date, description: body.issue.description.replaceAll('\n', '\r\n'),
      custom_fields: [{ id: 4, value: '7' }],
    } });
    if (method === 'GET') throw new TransportError('auth', 'API key 無效或權限不足', 403);
    return { status: 204, data: {} };
  });
  for (const [name, args, pattern] of [
    ['create_issue', { ...baselineIssue, due_date: undefined }, /due_date/],
    ['create_issue', { ...baselineIssue, due_date: '２０２８-０２-２９' }, /YYYY-MM-DD 格式/],
    ['create_issue', { ...baselineIssue, due_date: '2027-02-29' }, /不是有效日期/],
    ['create_issue', { ...baselineIssue, subject: '  ' }, /subject 不可為空白/],
    ['create_issue', { ...baselineIssue, description: '太短' }, /description 太短/],
    ['create_issue', { ...baselineIssue, description: '標題舉例\nh2. 這是一個舊標記。' }, /textile/],
    ['create_issue', { ...baselineIssue, custom_fields: { no: 7 } }, /custom_fields 的 key/],
    ['update_issue', { issue_id: 11, notes: ' ', description: null }, /至少要提供/],
    ['update_issue', { issue_id: 11, notes: 'ok', uploads: [{ token: 'a', x: 'y' }] }, /不支援的欄位/],
    ['add_issue_note', { issue_id: 11, notes: 'ok', uploads: [{ filename: 'x.png' }] }, /缺少 token/],
    ['add_issue_note', { issue_id: 11, notes: ' ' }, /notes 不可為空白/],
  ]) await error(client, name, args, pattern);
  assert.deepEqual(calls, []);
  const description = '## 佐證\n內文內含足夠的驗證資料\n\n## 下一節\n請勿移除';
  const created = await call(client, 'create_issue', {
    ...baselineIssue, description, assigned_to_id: 9, ignored_argument: 'ignored', custom_fields: { '4': 7 },
    uploads: [{ token: ' ab ', filename: 'a b.png', description: '' }],
  });
  assert.deepEqual(calls[0], { site: 'north', method: 'POST', path: '/issues.json', body: { issue: {
    ...baselineIssue,
    assigned_to_id: 9,
    description: '## 佐證\n內文內含足夠的驗證資料\n\n![](<a b.png>)\n\n## 下一節\n請勿移除',
    custom_fields: [{ id: 4, value: 7 }],
    uploads: [{ token: 'ab', filename: 'a b.png' }],
  } } });
  assert.deepEqual(created.verified, {
    applied: ['assigned_to_id', 'custom_fields', 'description', 'due_date', 'project_id'],
    ignored: [{ field: 'subject', sent: wrapped(baselineIssue.subject), actual: wrapped('&lt;edited&gt;') }],
    unchecked: ['uploads'],
  });
  assert.match(created.warning, /subject 未套用/);
  assert.match(created.next_step, /stage=diagnose/);
  const updated = await call(client, 'update_issue', { issue_id: 11, done_ratio: 0, subject: null, notes: 'progress' });
  assert.deepEqual(calls[1], { site: 'north', method: 'PUT', path: '/issues/11.json', body: { issue: { done_ratio: 0, notes: 'progress' } } });
  assert.equal(calls[2].method, 'GET');
  assert.equal(updated.updated, true);
  assert.deepEqual(updated.fields, ['done_ratio', 'notes']);
  assert.deepEqual(updated.verified.unchecked, ['notes']);
  assert.match(updated.verified.error, /寫入已送出，但回查以確認結果時失敗/);
  const uploadOnly = await call(client, 'update_issue', { issue_id: 11, uploads: [{ token: 'x', filename: 'file.png' }] });
  assert.deepEqual(calls[3].body.issue, { uploads: [{ token: 'x', filename: 'file.png' }] });
  assert.deepEqual(uploadOnly.verified, { applied: [], ignored: [], unchecked: ['uploads'] });
  const note = await call(client, 'add_issue_note', {
    issue_id: 11, notes: '見 `x.png`。', private_notes: true,
    uploads: [{ token: 'x', filename: 'x.png' }, { token: 'same', filename: 'x.png' }, { token: 'txt', filename: 'x.txt' }],
  });
  assert.equal(calls.length, 5);
  assert.equal(calls[4].body.issue.notes, '見 `x.png`。\n\n![](x.png)');
  assert.equal(calls[4].body.issue.private_notes, true);
  assert.deepEqual(note, { site: 'north', issue_id: 11, note_added: true, uploads: 3 });
});

test('issue creation sends one request per requested issue and links an optional child with parent_issue_id', async (t) => {
  const bodies = [];
  const client = await connect(t, ['north'], (_site, method, path, { body }) => {
    assert.equal(method, 'POST');
    assert.equal(path, '/issues.json');
    bodies.push(body.issue);
    return ok({ issue: { id: bodies.length, ...body.issue } });
  });
  const main = await call(client, 'create_issue', { ...baselineIssue, assigned_to_id: 9 });
  assert.equal(bodies.length, 1);
  assert.ok(!Object.hasOwn(bodies[0], 'parent_issue_id'));
  assert.match(main.next_step, /已獲授權且有查證事實才發布.*bug 診斷（stage=diagnose）.*change 評估（stage=assess）.*add_issue_note/);
  assert.match(main.next_step, /經授權用 update_issue 將驗收、待確認及 feature 評估與修正寫入概述/);
  assert.match(main.next_step, /資料表與關聯寫在資料工作的承辦單概述，未拆則寫在需求主單概述/);
  assert.match(main.next_step, /另建子單須明確授權/);
  await call(client, 'create_issue', { ...baselineIssue, assigned_to_id: 9, parent_issue_id: main.id });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].parent_issue_id, main.id);
});

test('issue creation assigns the current user of the selected site by default', async (t) => {
  const calls = [];
  const client = await connect(t, ['north', 'south'], (site, method, path, { body }) => {
    assert.equal(site, 'south');
    calls.push([method, path]);
    if (method === 'GET') return ok({ user: { id: 27 } });
    assert.equal(body.issue.assigned_to_id, 27);
    return ok({ issue: { id: 11, assigned_to: { id: 27 } } });
  });
  const created = await call(client, 'create_issue', { ...baselineIssue, site: 'south' });
  assert.ok(created.verified.applied.includes('assigned_to_id'));
  assert.deepEqual(calls, [['GET', '/users/current.json'], ['POST', '/issues.json']]);
});

test('issue creation stops when the current account cannot be resolved', async (t) => {
  const calls = [];
  const client = await connect(t, ['north', 'south'], (site, method, path) => {
    calls.push([site, method, path]);
    if (site === 'north') return ok({ user: { id: 0 } });
    throw new TransportError('auth', 'API key 無效或權限不足', 403);
  });
  await error(client, 'create_issue', { ...baselineIssue, site: 'north' }, /未回傳有效的當前帳號 ID/);
  await error(client, 'create_issue', { ...baselineIssue, site: 'south' }, /API key 無效或權限不足/);
  assert.deepEqual(calls, [
    ['north', 'GET', '/users/current.json'], ['south', 'GET', '/users/current.json'],
  ]);
});

test('metadata caches formatted successes by site, retries failures, and leaves changing lists uncached', async (t) => {
  const requests = [];
  const client = await connect(t, ['north', 'south'], (site, method, path, { body, query }) => {
    requests.push({ site, method, path, body, query });
    if (path === '/trackers.json') {
      if (site === 'south' && requests.filter((request) => request.site === site && request.path === path).length === 1) {
        throw new Error('private error ' + secret);
      }
      return ok({ trackers: [{ id: site === 'north' ? 1 : 5, name: '<Story>' }] });
    }
    if (path === '/custom_fields.json') return ok({ custom_fields: [{
      id: 3, name: '<Phase>', customized_type: 'issue', field_format: 'list',
      possible_values: Array.from({ length: 51 }, () => ({ value: '<phase>' })),
    }] });
    if (path === '/issue_statuses.json') return ok({ issue_statuses: [{ id: 2, name: 'Done' }] });
    if (path === '/enumerations/issue_priorities.json') return ok({ issue_priorities: [{ id: 3, name: 'Urgent' }] });
    if (path === '/users/current.json') return ok({ user: {
      id: 20, login: '<account>', firstname: ' User', lastname: ' <name> ', mail: '<example>',
    } });
    if (path === '/projects.json' && method === 'GET') return ok({
      projects: [{ id: 7, name: '<Demo>', identifier: 'demo' }], total_count: 10, offset: 7, limit: 100,
    });
    if (path === '/projects.json' && method === 'POST') return ok({ project: { id: 7, name: '<Demo>' } });
    assert.fail('Unexpected request ' + method + ' ' + path);
  });
  const first = await call(client, 'list_trackers');
  assert.deepEqual(first.sites.south, { error: '查詢此站台時發生非預期錯誤' });
  const second = await call(client, 'list_trackers');
  assert.deepEqual(second.sites, {
    north: { trackers: [{ id: 1, name: '&lt;Story&gt;' }] },
    south: { trackers: [{ id: 5, name: '&lt;Story&gt;' }] },
  });
  assert.equal(requests.filter(({ path }) => path === '/trackers.json').length, 3);
  const fields = await call(client, 'list_custom_fields', { site: 'south' });
  assert.deepEqual(fields.sites.south.custom_fields[0], {
    id: 3, name: '&lt;Phase&gt;', customized_type: 'issue', field_format: 'list',
    possible_values: Array.from({ length: 50 }, () => '&lt;phase&gt;'),
    possible_values_total: 51, possible_values_truncated: true,
  });
  assert.deepEqual(await call(client, 'list_issue_statuses', { site: 'south' }), {
    sites: { south: { issue_statuses: [{ id: 2, name: 'Done' }] } },
  });
  assert.deepEqual(await call(client, 'list_priorities', { site: 'south' }), {
    sites: { south: { priorities: [{ id: 3, name: 'Urgent' }] } },
  });
  assert.deepEqual(await call(client, 'get_current_user', { site: 'south' }), {
    sites: { south: { id: 20, login: '&lt;account&gt;', name: 'User &lt;name&gt;', mail: '&lt;example&gt;' } },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await call(client, 'list_projects', { site: 'north', offset: 7, limit: 120 }), {
      sites: { north: { projects: [{ id: 7, name: '&lt;Demo&gt;', identifier: 'demo' }], total_count: 10, offset: 7, limit: 100 } },
    });
  }
  assert.equal(requests.filter(({ path }) => path === '/projects.json').length, 2);
  assert.deepEqual(requests.at(-1).query, { offset: 7, limit: 100 });
  await error(client, 'create_project', { site: 'north', name: 'test', identifier: 'Demo' }, /identifier 只能用小寫/);
  assert.deepEqual(await call(client, 'create_project', {
    site: 'north', name: ' Demo ', identifier: ' demo ', inherit_members: false, tracker_ids: [],
  }), { site: 'north', id: 7, name: '&lt;Demo&gt;', identifier: 'demo' });
  assert.deepEqual(requests.at(-1).body, {
    project: { name: 'Demo', identifier: 'demo', is_public: false, inherit_members: false, tracker_ids: [] },
  });
});

test('injected registry remains open across MCP disconnects and closes every site once', async (t) => {
  const names = ['8', '2'];
  const closed = [];
  const registry = createSiteRegistry(settings(names), ({ name }) => ({
    json: () => ok({ trackers: [{ id: Number(name), name: 'Bug' }] }),
    close() {
      closed.push(name);
      if (name === '8') throw new Error('opaque fixture error');
    },
  }));
  const first = await connect(t, names, () => assert.fail(), { registry });
  const second = await connect(t, names, () => assert.fail(), { registry });
  await first.close();
  assert.deepEqual(closed, []);
  assert.deepEqual(await call(second, 'list_trackers', { site: '2' }), {
    sites: { 2: { trackers: [{ id: 2, name: 'Bug' }] } },
  });
  assert.deepEqual(await call(second, 'list_sites'), { configured_sites: [
    { name: '8', url: 'https://8.invalid/redmine', description: null },
    { name: '2', url: 'https://2.invalid/redmine', description: null },
  ] });
  registry.close();
  registry.close();
  assert.deepEqual(closed, names);
});

test('MCP preserves JSON-encoded composite arguments and safe Redmine error text', async (t) => {
  const client = await connect(t, ['north'], (_site, method, path, { query, body }) => {
    if (method === 'GET') {
      assert.equal(path, '/issues.json');
      assert.deepEqual(query, { offset: 0, limit: 15, subject: '~"null"', cf_8: '1' });
      return ok({ issues: [] });
    }
    assert.deepEqual(body.issue.custom_fields, [{ id: 42, value: 'yes' }]);
    throw new TransportError('validation', 'fixture validation error', 422, ['<wrong> ' + secret]);
  });
  assert.deepEqual(await call(client, 'list_issues', {
    site: 'null', limit: '15', custom_field_filters: '{"8":"1"}', subject_keyword: '"null"',
  }),
    { sites: { north: { issues: [], limit: 0, offset: 0, total_count: 0 } } });
  await error(client, 'create_issue', { ...baselineIssue, assigned_to_id: 9, custom_fields: '{"４２":"yes"}' },
    /Error executing tool create_issue: Redmine 驗證失敗（HTTP 422）：&lt;wrong&gt; \[REDACTED\]/);
});

test('verification protects nested upstream custom field text in result and warning', async (t) => {
  const client = await connect(t, ['north'], (_site, method) => method === 'PUT' ? ok() : ok({ issue: {
    id: 11, custom_fields: [{ id: 4, value: [{ '</redmine_content>': ['<inject>'] }] }],
  } }));
  const result = await call(client, 'update_issue', { issue_id: 11, custom_fields: { 4: ['sent'] } });
  assert.deepEqual(result.verified.ignored[0].actual, [{ '&lt;/redmine_content&gt;': [wrapped('&lt;inject&gt;')] }]);
  assert.ok(!result.warning.includes('<inject>'));
  assert.ok(!result.warning.includes('</redmine_content>\':'));
});

test('malformed issue response is not reported as a fanout hit', async (t) => {
  const client = await connect(t, ['bad', 'good'], (site) => ok({ issue: site === 'bad' ? 'bad' : { id: 42, subject: 'ok' } }));
  const result = await call(client, 'get_issue', { issue_id: 42 });
  assert.deepEqual(result.found_in, ['good']);
  assert.ok(result.sites.bad.error);
});

test('narrow field metadata formats only selected options and shares them across reads', async t => {
  const optionReads = [];
  const fields = Array.from({length: 100}, (_, i) => ({
    id: i, name: i === 3 || i === 4 ? 'duplicate' : 'field' + i,
    possible_values: Array.from({length: 60}, (_, j) => ({
      value: { get option() { optionReads.push([i, j]); return '<' + j + '>'; } },
    })),
  }));
  const client = await connect(t, ['one'], () => ok({custom_fields: fields}));
  const read = async args => (await call(client, 'list_custom_fields', args)).sites.one.custom_fields;
  assert.equal((await read({name:'duplicate', include_values:false}))[1].possible_values_total, 60);
  assert.equal(optionReads.length, 0, 'definitions need only the count');
  const selected = await read({name:'duplicate', field_id:4});
  assert.equal(selected[0].possible_values[49], "{'option': '&lt;49&gt;'}");
  assert.deepEqual(optionReads, Array.from({length:50}, (_, i) => [4, i]));
  assert.deepEqual(await read({field_id:4}), selected);
  assert.equal(optionReads.length, 50);
});

test('numeric IDs skip text coercion and a singleton projection validates without deduplication', async t => {
  const {integer, selectFields} = await import('../dist/tool-registry.js');
  const number = integer(), selection = selectFields(['id','status'],'');
  const regexTest = RegExp.prototype.test;
  const probe = t.mock.method(RegExp.prototype,'test',function(value) {
    if (value === '') assert.fail('validated a numeric ID as an empty string');
    return regexTest.call(this,value);
  });
  assert.equal(number.read(17,'id'),17);probe.mock.restore();
  assert.deepEqual(selection.read(Array(1),'fields'), [undefined]);
  assert.deepEqual(selection.read(['status'],'fields'),['status']);assert.throws(()=>selection.read(['bad'],'fields'),/fields\[0\]/);
});

test('singleton projections preserve Array iteration and return an ordinary independent array', async () => {
  const { selectFields } = await import('../dist/tool-registry.js');
  const projection = selectFields(['id', 'status'], '');
  class CustomOrder extends Array {
    *[Symbol.iterator]() { yield 'status'; yield 'id'; }
  }
  assert.deepEqual(projection.read(new CustomOrder('id'), 'fields'), ['status', 'id']);
  const sparse = projection.read(Array(1), 'fields');
  assert.deepEqual(sparse, [undefined]);
  assert.ok(Object.hasOwn(sparse, 0));
});

test('registration captures required fields before parsing defaults and advertises the resulting schemas', async () => {
  const { bindToolRegistry, nullable, string, dictionary } = await import('../dist/tool-registry.js');
  const callbacks = [];
  const tools = bindToolRegistry({server: {setRequestHandler(_, callback) { callbacks.push(callback); }}}, text => text);
  const later = string();
  const first = nullable(string());
  const init = first.read;
  first.read = (value, path) => {
    later.schema = {...later.schema, default: 'added during registration'};
    return init(value, path);
  };
  later.read = value => value ?? 'after';
  const fields = Object.fromEntries([['first', first], ['__proto__', later]]);
  tools.register({name:'probe', description:'', annotations:{}, fields}, args => args);
  const [definition] = callbacks[0]().tools;
  assert.deepEqual(definition.inputSchema.required, ['__proto__']);
  assert.equal(Object.getPrototypeOf(definition.inputSchema.properties), Object.prototype);
  assert.equal(definition.inputSchema.properties.__proto__.default, 'added during registration');
  const result = await callbacks[1]({params:{name:'probe'}}, {signal:new AbortController().signal});
  assert.deepEqual(result.structuredContent, Object.fromEntries([['first',null],['__proto__','after']]));
  const bag = dictionary('', string()).read(Object.fromEntries([['__proto__','plain'],['constructor','text']]), 'bag');
  assert.equal(Object.getPrototypeOf(bag), Object.prototype);
  assert.equal(bag.__proto__, 'plain');
  assert.equal(bag.constructor, 'text');
});

test('an SDK client can request just journal note text with the advertised projection', async t => {
  const client=await connect(t,['one'],()=>ok({issue:{id:7,journals:[{id:3,notes:'<hello>',details:[{name:'wide'}]}]}}));
  const page=await call(client,'get_issue',{issue_id:7,include:['journals'],journals_only:true,journal_fields:'["notes"]'});
  assert.deepEqual(page.sites.one.journals,[{id:3,notes:wrapped('&lt;hello&gt;')}]);
});

test('narrow issue queries retain per-site counts, access failures and missing issues over MCP', async t => {
  const client=await connect(t,['ok','denied','missing'],(site,method,path)=>{
    if(site==='denied') throw new TransportError('auth','denied',403);
    if(path==='/issues.json') return ok({total_count:site==='ok'?123:0,issues:[]});
    if(site==='missing') throw new TransportError('not_found','absent',404);
    return ok({issue:{id:7,updated_on:'D',custom_fields:[{id:2,name:'<tag>',value:'<value>'}]}});
  });
  const totals=await call(client,'list_issues',{count_only:true});
  assert.deepEqual(totals.sites.ok,{total_count:123});assert.deepEqual(totals.sites.missing,{total_count:0});
  assert.match(totals.sites.denied.error,/403/);
  const row=await call(client,'get_issue',{issue_id:7,custom_field_ids:'[2]'});
  assert.deepEqual(row.found_in,['ok']);assert.equal(row.sites.missing,null);assert.match(row.sites.denied.error,/403/);
  assert.deepEqual(row.sites.ok.custom_fields,[{id:2,name:'&lt;tag&gt;',value:wrapped('&lt;value&gt;')}]);
});

test('compact create and update still verify writes without echoing mismatched content', async t => {
  const calls = [];
  const original = {...baselineIssue, assigned_to_id:7};
  const old = '舊版概述'.repeat(300);
  const created = {id:42, subject:original.subject, project:{identifier:'demo'}, due_date:original.due_date, assigned_to:{id:7},description:old};
  const client = await connect(t,['one'],(_,method,path,{body}) => {
    calls.push(method);
    if (body) assert.equal(Object.hasOwn(body.issue,'compact_verification'),false);
    return ok(method === 'PUT' ? {} : {issue:created});
  });
  const create = await call(client,'create_issue',{...original,compact_verification:true});
  const update = await call(client,'update_issue',{issue_id:42,description:original.description,notes:'reply',compact_verification:true});
  for (const item of [create,update]) {
    assert.deepEqual(item.verified.ignored,[{field:'description'}]);
    assert.match(item.warning,/未套用/);
    assert.ok(!JSON.stringify(item).includes(old));
  }
  assert.deepEqual(update.verified.unchecked,['notes']);
  assert.deepEqual(calls,['POST','PUT','GET']);
});

test('custom field discovery exposes per-site projected pages, independent permission errors and validation', async t => {
  let gets = 0;
  const client = await connect(t,['north','denied'],(site,method,path) => {
    if (site==='denied') throw new TransportError('auth','forbidden',403);
    gets++;
    assert.equal(path,'/custom_fields.json');
    return ok({custom_fields:[{id:2,name:'<A>'},{id:7,name:'B'}]});
  });
  const page = await call(client,'list_custom_fields',{fields:['name'],limit:1});
  assert.deepEqual(page.sites.north,{total_count:2,next_offset:1,custom_fields:[{id:2,name:'&lt;A&gt;'}]});
  assert.match(page.sites.denied.error,/權限/);
  assert.deepEqual((await call(client,'list_custom_fields',{site:'north',fields:['id'],offset:page.sites.north.next_offset})).sites.north,
    {total_count:2,custom_fields:[{id:7}]});
  for (const [args,expected] of [[{fields:[]},/fields/],[{fields:['unknown']},/fields/],[{offset:-1},/offset/],[{limit:0},/limit/],
    [{include_values:false,fields:['possible_values']},/include_values/]]) await error(client,'list_custom_fields',args,expected);
  assert.equal(gets,1);
});

test('five table reads reconstruct the default rows and preserve pagination, redaction and site errors', async t => {
  const records = [{ id: 2, name: '<dup>', subject: '<外部>', tracker: {name:'T'} }, null, { name: '<dup>' }];
  const client = await connect(t, ['one','denied'], (site, method, path, {query}) => {
    if (site === 'denied') throw new TransportError('auth', 'denied', 403);
    assert.equal(method, 'GET'); assert.ok(!Object.hasOwn(query ?? {}, 'output'));
    return ok({issues: records, projects: records, trackers: records, issue_statuses: records,
      issue_priorities: records, limit: 20, offset: 3, total_count: 9});
  });
  for (const [name, key, args] of [
    ['list_issues','issues',{}], ['list_issues','issues',{fields:['subject','id','status']}],
    ['list_issues','issues',{ids_only:true}], ['list_issues','issues',{subjects_only:true}],
    ['list_projects','projects',{name:'<dup>'}], ['list_trackers','trackers',{name:'<dup>'}],
    ['list_issue_statuses','issue_statuses',{}], ['list_priorities','priorities',{}],
  ]) {
    const full = await call(client, name, args);
    const table = await call(client, name, {...args, output:'table'});
    const {columns, sites, ...extra} = table;
    assert.deepEqual(columns, Object.keys(full.sites.one[key][0]));
    assert.deepEqual({...extra, sites:{...sites, one:{...sites.one,
      [key]:sites.one[key].map(row => Object.fromEntries(columns.map((col,i) => [col,row[i]])))}}}, full);
    assert.equal(sites.one[key].length, 2);
  }
  await error(client, 'list_issues', {output:'table',count_only:true}, /count_only/);
  await error(client, 'list_priorities', {output:'invalid'}, /rows.*table/);
});
