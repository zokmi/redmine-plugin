import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../skills/release-change-items/scripts/map_features.mjs', import.meta.url));
const readChanges = fileURLToPath(new URL('../../skills/release-change-items/scripts/read_changes.mjs', import.meta.url));

test('route samples preserve duplicate order and count with Unicode unmapped previews', t => {
  const dir = mkdtempSync(join(tmpdir(), 'route-sample-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const index = join(dir, 'routes.json');
  writeFileSync(index, '{"index":{"__proto__":["/page"]}}');
  const mapped = ['__proto__/one','__proto__/two','__proto__/one'];
  const missing = ['x/\ue000','x/𐀀','x/\ud800','x/\ufffd','x/\udfff',
    ...Array.from({length:150}, (_,i) => 'z'+i)];
  const input = JSON.stringify({issues:[{code:[...mapped.slice(1),...missing].map(p=>'M '+p)}]});
  const args = [script,'--repo',dir,'--files',mapped[0],'--files-from','-','--index-from',index,'--compact'];
  const run = (...extra) => JSON.parse(execFileSync(process.execPath,[...args,...extra],{input,encoding:'utf8'}));
  const full = run();
  assert.deepEqual(full.routes[0].relative_files, ['one','two','one']);
  for (const n of [0,1,4,200]) {
    const sampled = run('--mapped-limit',String(n),'--unmapped-limit',String(n));
    assert.deepEqual(sampled.routes, [{...full.routes[0],relative_files:full.routes[0].relative_files.slice(0,n),file_count:3}]);
    assert.equal(sampled.unmapped_count, missing.length);
    assert.deepEqual(sampled.unmapped,[...missing].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))).slice(0,n));
  }
  for (const extra of [['--mapped-limit','-1'], ['--mapped-limit','1','--summary']]) {
    assert.equal(spawnSync(process.execPath,[...args,...extra],{input}).status,1);
  }
});

test('mapping accepts complete projected evidence and rejects truncated file lists or partial issue pages', () => {
  const args = [script,'--files-from','-','--compact'];
  const base = {issue:'123',code:['M page.ts']};
  const report = {issue_count:1,issues:[base],selected_fields:['code']};
  const run = input => spawnSync(process.execPath,args,{input:JSON.stringify(input),encoding:'utf8'});
  for (const partial of [
    {...report,next_offset:1}, {...report,offset:1}, {...report,issue_count:2},
    {...report,limit_per_field:1,issues:[{...base,item_counts:{code:2}}]},
    {...report,limit_per_field:0,issues:[{issue:'123',sql:[],item_counts:{sql:1}}]},
  ]) {
    const result = run(partial);
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/--files-from/);
  }
  for (const complete of [report, {...report,offset:0,selected_issues:['123']},
    {...report,limit_per_field:1,issues:[{...base,doc:[],item_counts:{code:1,doc:9,commits:8}}]}]) {
    const result = run(complete);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).unmapped,['page.ts']);
  }
});

test('mapping a selected saved issue preserves the source scope alongside explicit paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mapped-source-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const saved = join(dir,'changes.json');
  const issues = ['123','456'].map(issue => ({issue,code:['M '+issue+'.ts'],sql:[],config:[],doc:[],build:[],commits:[]}));
  writeFileSync(saved,JSON.stringify({repo:dir,range:'main',issue_count:issues.length,issues}));
  const input = execFileSync(process.execPath,[readChanges,saved,'--issues','456','--fields','code']);
  const args = [script,'--repo',dir,'--files','manual.ts','--compact'];
  const scoped = JSON.parse(execFileSync(process.execPath,[...args,'--files-from','-'],{input}));
  assert.deepEqual(scoped.unmapped,['456.ts','manual.ts']);
  assert.deepEqual(scoped.source_scope,{selected_issues:['456'],source_issue_count:2});
  assert.ok(!Object.hasOwn(JSON.parse(execFileSync(process.execPath,args)),'source_scope'));
  assert.ok(!Object.hasOwn(JSON.parse(execFileSync(process.execPath,[...args,'--files-from',saved])),'source_scope'));
});
