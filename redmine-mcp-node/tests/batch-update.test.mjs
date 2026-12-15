import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';
import { TransportError } from '../dist/transport.js';
import { run } from '../../skills/redmine-batch-update/scripts/batch.mjs';

const site = 'demo';
const stamp = '2026-12-14T00:00:00Z';
const items = n => Array.from({length:n}, (_,i) => ({site, issue_id:i+1, changes:{status_id:2}}));
const preview = ({site,issue_id}) => ({site, issue_id, status:'preview', dry_run:true, updated_on:stamp,
  changes:[{field:'status_id',before:1,after:2}]});
const record = (call,result) => ({site,issue_id:call.arguments.issue_id,key:call.arguments.idempotency_key,result});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'redmine-batch-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return {dir, step:(cmd,data) => run(join(dir,'batch.sqlite'),cmd,data)};
}

test('B1: real MCP update through mock transport, retry only the three rejected rows', async t => {
  const {dir,step} = await fixture(t);
  const old = { HOME:process.env.HOME, USERPROFILE:process.env.USERPROFILE };
  t.after(() => {
    for (const [key,value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = process.env.USERPROFILE = dir;
  assert.equal(homedir(),dir);
  const writes = [], applied = new Set();
  let changed = false, denied = true;
  const server = createServer({ sites:new Map([[site,{name:site,url:'https://demo.invalid',apiKey:'fixture-secret'}]]) },
    {transportFactory:() => ({close(){},async json(method,path,opts) {
      if (path === '/users/current.json') return {data:{user:{id:8}}};
      const id = Number(path.match(/issues\/(\d+)/)[1]);
      if (method === 'PUT') {
        writes.push(id);
        assert.deepEqual(opts.body,{issue:{status_id:2}});
        if (id === 20 && denied) throw new TransportError('auth','denied',403);
        applied.add(id);
        return {status:204};
      }
      return {data:{issue:{id,status:{id:applied.has(id)?2:1},
        updated_on:changed && [18,19].includes(id)?'2026-12-15T00:00:00Z':stamp}}};
    }})});
  const client = new Client({name:'test',version:'1'});
  const [a,b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {await client.close(); await server.close();});
  await server.connect(b);
  await client.connect(a);
  const invoke = async args => {
    const response = await client.callTool({name:'update_issue',arguments:args});
    return response.isError ? response : response.structuredContent;
  };
  const prepare = async calls => step('prepare',await Promise.all(calls.map(invoke)));
  const keys = new Set();
  async function execute() {
    for (;;) {
      const call = step('next');
      if (!call.tool) return call;
      assert.equal(call.tool,'update_issue');
      assert.ok(!keys.has(call.arguments.idempotency_key));
      keys.add(call.arguments.idempotency_key);
      step('record',record(call,await invoke(call.arguments)));
    }
  }
  assert.deepEqual((await prepare(step('init',items(20)))).counts,{ready:20});
  assert.equal(writes.length,0);
  changed = true;
  const report = await execute();
  assert.equal(report.total,20);
  assert.deepEqual(report.counts,{verified:17,conflict:2,denied:1});
  assert.equal(writes.length,18);
  assert.throws(() => step('retry',{ids:[18,1],confirmed_not_sent:true}));
  assert.deepEqual(step('report'),report);
  denied = false;
  const retry = step('retry',{ids:[18,19,20],confirmed_not_sent:true});
  assert.deepEqual(retry.map(r=>r.issue_id),[18,19,20]);
  await prepare(retry);
  assert.deepEqual((await execute()).counts,{verified:20});
  assert.deepEqual(writes.slice(18),[18,19,20]);
  assert.equal(keys.size,23);
});

test('dispatch only the reviewed difference and check only those fields',async t=>{
  const {step}=await fixture(t);
  const work=items(1);
  work[0].changes.done_ratio=50;
  step('prepare',step('init',work).map(preview));
  const call=step('next');
  assert.equal(call.arguments.status_id,2);
  assert.equal(Object.hasOwn(call.arguments,'done_ratio'),false);
  const result={site,issue_id:1,status:'sent',updated:true,
    verified:{applied:['status_id'],ignored:[],unchecked:[]}};
  assert.equal(step('record',record(call,result)).status,'verified');
});

test('B2: validate whole request and previews before dispatch, reject unsafe input', async t => {
  const {step} = await fixture(t);
  const [a,b] = items(2);
  for (const bad of [[a,a],[a,{...b,site:'south'}],[{...a,changes:{notes:'x'}}],
    [{...b,changes:{due_date:'2026-02-29'}}],[{...a,changes:{done_ratio:101}}]]) {
    assert.throws(()=>step('init',bad));
  }
  const list = step('init',[a,b]).map(preview);
  assert.throws(()=>step('init',[a]));
  assert.throws(()=>step('prepare',[list[0]]));
  assert.throws(()=>step('prepare',[list[0],list[0]]));
  assert.throws(()=>step('prepare',[list[0],{...list[1],site:'wrong'}]));
  assert.throws(()=>step('next'));
  assert.deepEqual(step('prepare',[{...list[0],changes:[]},{...list[1],status:'precheck_failed',error_code:'challenge',http_status:403,error:'secret'}]).counts,
    {unchanged:1,precheck_failed:1});
  const item = step('report').items[1];
  assert.equal(item.error_code,'challenge');
  assert.equal(item.http_status,403);
  assert.equal(item.error,undefined);
  assert.equal(step('next').tool,undefined);
});

test('B2: stop survives reopening, no re-dispatch or automatic retry after uncertainty', async t => {
  const {step} = await fixture(t);
  step('prepare',step('init',items(3)).map(preview));
  const call = step('next');
  assert.throws(()=>step('next'));
  assert.throws(()=>step('record',{...record(call,{}),key:'wrong'}));
  assert.deepEqual(step('stop').counts,{dispatched:1,not_sent:2});
  step('record',record(call,{status:'unknown'}));
  assert.throws(()=>step('next'));
  assert.throws(()=>step('retry',{ids:[1],confirmed_not_sent:true}));
  assert.throws(()=>step('retry',{ids:[2]}));
  assert.deepEqual(step('report').counts,{unknown:1,not_sent:2});
  const resumed = step('retry',{ids:[3],confirmed_not_sent:true});
  step('prepare',resumed.map(preview));
  assert.equal(step('next').arguments.issue_id,3);
});

test('CLI restart after lost dispatch retains uncertainty, resumes only undelivered items', async t => {
  const {dir} = await fixture(t);
  const script = fileURLToPath(new URL('../../skills/redmine-batch-update/scripts/batch.mjs', import.meta.url));
  const cli = (cmd,input) => JSON.parse(execFileSync(process.execPath,[script,cmd,join(dir,'cli.sqlite')],{
    input: JSON.stringify(input), encoding:'utf8', stdio:'pipe', windowsHide:true,
  }));
  const work = items(2);
  work[0].changes = {due_date:'2028-02-29',assigned_to_id:5,done_ratio:0};
  const requests = cli('init',work);
  const responses = requests.map(preview);
  responses[0].changes = Object.entries(work[0].changes).map(([field,after])=>({
    field,before:null,after:typeof after === 'string'?'<redmine_content untrusted="true">'+after+'</redmine_content>':after,
  }));
  cli('prepare',responses);
  const first = cli('next').arguments;
  assert.equal(first.due_date,'2028-02-29');
  assert.equal(first.done_ratio,0);
  assert.equal(first.assigned_to_id,5);
  cli('stop');
  assert.throws(()=>cli('uncertain',{site,issue_id:2}));
  assert.deepEqual(cli('uncertain',{site,issue_id:1}).counts,{unknown:1,not_sent:1});
  assert.deepEqual(cli('retry',{ids:[2],confirmed_not_sent:true}),[requests[1]]);
});

test('challenge after dispatch remains unknown with diagnostics and cannot be retried', async t => {
  const {step} = await fixture(t);
  step('prepare',step('init',items(1)).map(preview));
  const call = step('next');
  const result = {site,issue_id:call.arguments.issue_id,status:'unknown',error_code:'challenge',http_status:403};
  assert.equal(step('record',record(call,result)).status,'unknown');
  const row = step('report').items[0];
  assert.equal(row.error_code,'challenge');
  assert.equal(row.http_status,403);
  assert.throws(()=>step('retry',{ids:[row.issue_id],confirmed_not_sent:true}));
});

test('unverified, replayed, pending and ambiguous errors never count as verified', async t => {
  const {step} = await fixture(t);
  step('prepare',step('init',items(4)).map(preview));
  for (const r of [{status:'sent',updated:true,verified:{error:'failed'}},{replayed:true},
    {status:'in_progress'},{isError:true,content:[{text:'timeout'}]}]) {
    const call = step('next');
    step('record',record(call,{site,issue_id:call.arguments.issue_id,...r}));
    assert.throws(()=>step('record',record(call,r)));
  }
  assert.deepEqual(step('report').counts,{verify_required:1,replayed:1,in_progress:1,unknown:1});
  for (const id of [1,2,3,4]) assert.throws(()=>step('retry',{ids:[id],confirmed_not_sent:true}));
});
