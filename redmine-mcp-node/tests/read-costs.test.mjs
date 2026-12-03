import assert from 'node:assert/strict';
import test from 'node:test';
import { journalSnapshots } from '../dist/journal-snapshots.js';
import { formatIssueDetail } from '../dist/issue-formatting.js';
import { neutralizeUntrustedMarkers, wrapUntrusted } from '../dist/formatting.js';

const options={summary:true,journals_limit:20,journals_offset:0};
test('plain labels and one-sided markup avoid redundant escape passes', t => {
  const plain='文字 ABC #123', oneSided='次數 < 上限 '.repeat(2000);
  const escaped=oneSided.replaceAll('<','&lt;'), replace=String.prototype.replaceAll;
  t.mock.method(String.prototype,'replaceAll',function(...args){
    assert.notEqual(this.valueOf(),plain,'ran replacement passes on plain text');
    assert.notEqual(this.valueOf(),escaped,'scanned already expanded one-sided text');
    return replace.apply(this,args);
  });
  assert.equal(neutralizeUntrustedMarkers(plain),plain);
  assert.equal(neutralizeUntrustedMarkers(oneSided),escaped);
  assert.equal(neutralizeUntrustedMarkers('<x> << >>'), '&lt;x&gt; &lt;&lt; &gt;&gt;');
});

test('sparse relations retain own schema fields without building intermediate key/value tuples', t => {
  const from=Object.fromEntries;
  t.mock.method(Object,'fromEntries',function(entries){
    if(Array.isArray(entries)) assert.ok(!entries.some(([key])=>key==='issue_to_id'), 'materialized relation tuples');
    return from(entries);
  });
  const relation=Object.assign(Object.create({delay:88}),{issue_to_id:7,id:3,unknown:'drop'});
  const {relations}=formatIssueDetail({relations:[null,relation,{}]},options);
  assert.deepEqual(relations,[{id:3,issue_to_id:7},{}]);
  assert.deepEqual(Object.keys(relations[0]),['id','issue_to_id']);
});

test('ordinary journal details render in one pass while malformed entries are omitted', t => {
  const details=[null,{name:'subject',old_value:'<before>',new_value:8},'bad'];
  Object.defineProperty(details,'filter',{value:()=>assert.fail('copied journal details before rendering them')});
  assert.deepEqual(formatIssueDetail({journals:[{details}]},options).journals[0].details,
    [{欄位:'subject',原值:wrapUntrusted('<before>'),新值:8}]);
});

test('snapshot budget traversal handles nested arrays without allocating a values iterator per array', async t => {
  const cache=journalSnapshots({}),site={};t.after(()=>cache.invalidate(site));
  const leaf=[42];
  Object.defineProperty(leaf,'values',{value:()=>assert.fail('allocated an iterator per retained array')});
  const req={site,issueId:1,includes:'journals'};
  const signal=new AbortController().signal;
  const first=await cache.page(req,null,signal,async()=>({journals:[{details:[{values:leaf}]},{}]}),()=>({journals_next_offset:1}));
  assert.ok(first.journals_snapshot);
  assert.equal((await cache.page(req,first.journals_snapshot,signal,()=>assert.fail('extra GET'),x=>({id:x.journals[0].details[0].values[0]}))).id,42);
});

test('invalidating an in-flight snapshot stops sizing discarded data on the next yield', async () => {
  const cache=journalSnapshots({}),site={};
  const journals=Array.from({length:16000},(_,id)=>({id}));
  let visited=false;
  const issue={journals,get unused(){visited=true;return 'tail';}};
  setImmediate(()=>cache.invalidate(site,7));
  const page=await cache.page({site,issueId:7,includes:'journals'},null,new AbortController().signal,
    async()=>issue,()=>({journals_next_offset:1}));
  assert.deepEqual(page,{journals_next_offset:1});
  assert.equal(visited,false);
});

test('snapshot accounting accepts the exact 32 MiB boundary and declines one extra character', async t => {
  const cache = journalSnapshots({});
  const site = {};
  t.after(() => cache.invalidate(site));
  const query = { site, issueId: 3, includes: 'journals' };
  // Root, own keys, arrays, two entries and the string account for 252 bytes before its UTF-16 content.
  const marker = 'x'.repeat((32 * 1024 * 1024 - 252) / 2);
  const save = text => cache.page(query, null, new AbortController().signal,
    async () => ({ journals: [{}, {}], marker: text }), () => ({ journals_next_offset: 1 }));
  assert.ok((await save(marker)).journals_snapshot);
  assert.deepEqual(await save(marker + 'x'), { journals_next_offset: 1 });
});

test('an over-budget container is not enumerated', async () => {
  const marker = 'x'.repeat((32 * 1024 * 1024 - 252 - 64) / 2);
  const tail = new Proxy({}, { ownKeys: () => assert.fail('enumerated an over-budget object') });
  const query = { site: {}, issueId: 1, includes: 'journals' };
  const page = await journalSnapshots({}).page(query, null, new AbortController().signal,
    async () => ({ journals: [{}, {}], marker, tail }), () => ({ journals_next_offset: 1 }));
  assert.deepEqual(page, { journals_next_offset: 1 });
});

test('projected collections retain malformed-row filtering and isolated special field names in one traversal', () => {
  function rows(items) { return new Proxy(items, {get(target,key,receiver) {
    if (key === 'filter') assert.fail('built a separate filtered copy');
    return Reflect.get(target,key,receiver);
  }}); }
  const raw = {children:rows([null,{id:1,subject:'S'}]),relations:rows([{id:7},0]),attachments:rows([false,{id:4}]),
    custom_fields:rows([[],{id:1,name:'__proto__',value:8},{id:2,name:'__proto__',value:9}])};
  const result = formatIssueDetail(raw,{summary:false,journals_limit:20,journals_offset:0});
  assert.deepEqual(result.relations,[{id:7}]);assert.equal(result.children[0].id,1);assert.equal(result.attachments[0].id,4);
  assert.deepEqual(result.custom_fields.__proto__,{id:2,value:9});assert.equal(Object.getPrototypeOf(result.custom_fields),Object.prototype);
});

test('count queries request one row and custom-field selections keep duplicate names and missing totals explicit', async () => {
  const {registerIssues}=await import('../dist/tools/issues.js');
  const cases=new Map(), requests=[];
  const site={settings:{name:'one'},transport:{async json(method,path,options){
    requests.push({path,query:options.query});
    if(path==='/issues.json') return {data:{total_count:undefined,issues:[{get subject(){assert.fail('count formatted subject');}}]}};
    return {data:{issue:{id:7,updated_on:'today',get description(){assert.fail('narrow read touched description');},custom_fields:[
      {id:4,name:'<State>',value:'<Ready>'},{id:'5',name:'<State>',value:2},{id:9,name:'Other',value:'no'},
    ]}}};
  }}};
  registerIssues({register(def,fn){cases.set(def.name, input=>fn(Object.fromEntries(Object.entries(def.fields).map(([key,field])=>[key,field.read(input[key],key)])),new AbortController().signal));}},
    {resolve:()=>new Map([['one',site]])});
  const count=await cases.get('list_issues')({count_only:true,offset:40,limit:50,status_id:'closed',custom_field_filters:{'4':'x'}});
  assert.deepEqual(count,{sites:{one:{total_count:null}},count_only:true});
  assert.deepEqual(requests[0].query,{offset:0,limit:1,status_id:'closed',cf_4:'x'});
  const fields=await cases.get('get_issue')({issue_id:7,custom_field_ids:[5,4,8,5]});
  assert.deepEqual(fields.sites.one,{id:7,updated_on:'today',custom_fields:[
    {id:4,name:'&lt;State&gt;',value:wrapUntrusted('<Ready>')},{id:'5',name:'&lt;State&gt;',value:2}]});
  const before=requests.length;
  await assert.rejects(cases.get('list_issues')({count_only:true,fields:['id']}),/count_only/);
  await assert.rejects(cases.get('get_issue')({issue_id:7,custom_field_ids:[5],include:['journals']}),/custom_field_ids/);
  await assert.rejects(cases.get('get_issue')({issue_id:7,custom_field_ids:[]}),/custom_field_ids/);
  assert.equal(requests.length,before);
});

test('an explicitly selected issue identity is read once per output column', async () => {
  const {registerIssues}=await import('../dist/tools/issues.js');
  let read,idReads=0,dateReads=0;
  const issue={get id(){idReads++;return 7;},get updated_on(){dateReads++;return 'today';}};
  registerIssues({register(def,fn){if(def.name==='get_issue') read=input=>fn(Object.fromEntries(Object.entries(def.fields).map(([k,f])=>[k,f.read(input[k],k)])),new AbortController().signal);}},
    {resolve:()=>new Map([['one',{transport:{json:async()=>({data:{issue}})}}]])});
  assert.deepEqual((await read({issue_id:7,fields:['id','updated_on']})).sites.one,{id:7,updated_on:'today'});
  assert.deepEqual([idReads,dateReads],[1,1]);
});

test('custom field discovery projects and pages after filtering without expanding options on other rows', async () => {
  const {registerMetadata} = await import('../dist/tools/metadata.js');
  const options = Array.from({length:52}, (_,i)=>({value:'<Option '+i+'>'}));
  const rows = [null,{id:4,name:'<dup>',possible_values:options},{id:8,name:'other'},{id:9,name:'<dup>',possible_values:options}];
  let calls=0;
  const site={settings:{name:'one'},transport:{async json(){ calls++; return {status:200,data:{custom_fields:rows}}; }}};
  const names=new Map([['one',site]]), handlers=new Map();
  registerMetadata({register(def,handler){handlers.set(def.name,handler)}},{resolve:()=>names});
  const read=async args=>(await handlers.get('list_custom_fields')(args,new AbortController().signal)).sites.one;
  assert.deepEqual(await read({fields:['name'],name:'<dup>',limit:1}),{total_count:2,next_offset:1,custom_fields:[{id:4,name:'&lt;dup&gt;'}]});
  const end=await read({fields:['possible_values_total','possible_values'],offset:1,limit:1,name:'<dup>'});
  assert.deepEqual(end,{total_count:2,custom_fields:[{id:9,possible_values_total:52,possible_values:options.slice(0,50).map((_,i)=>'&lt;Option '+i+'&gt;'),possible_values_truncated:true}]});
  end.custom_fields[0].possible_values.pop();
  assert.equal((await read({field_id:9})).custom_fields[0].possible_values.length,50);
  assert.deepEqual(await read({name:'missing',fields:['id'],offset:2}),{total_count:0,custom_fields:[]});
  assert.equal(calls,1);
});
