import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const scenarios = [
  ['initial setup', 'skills/redmine-setup/SKILL.md', 1476,
    ['node', 'npm ci --no-audit --no-fund', 'npm run build', 'dist/cli.js', '互動終端機', 'REDMINE_CONFIG', 'XDG_CONFIG_HOME',
      '權杖', 'get_current_user', '待驗證', 'config remove-site', 'redmine-doctor', 'install-local-service.ps1']],
  ['connection recovery', 'skills/redmine-doctor/SKILL.md', 1009,
    ['doctor.ps1', '502', '503', '加密快照', '使用者', 'get_current_user','寫入', '一次', 'ENVIRONMENT_CHANGED',
      '-Restart -AdoptEnvironment', '授權', '埠', 'macOS', 'Linux','token',
      '本次', '歷史', 'ENV_REFRESH_SENT', 'HEALTHY', 'stdio', '工作階段', '版本']],
  ['read-only audit', 'skills/issue-code-consistency-check/SKILL.md', 5151,
    ['--range', '--commits','--issues','--overview','--scoped-file-stats','--with-diff','--max-commits',
      'out_of_scope_issues','merge_commits','unlabeled','journal_detail_values','journals_only','journals_snapshot','待確認',
      '既有實作','codegraph_explore','未涵蓋','references/verdict-guide.md','references/bdd-write-gate.md','references/report-example.md']],
  ['report a bug', 'skills/redmine-issue-writing/references/bug_report/report.md', 3522,
    ['## 問題描述','## 重現步驟','## 驗收標準','## 自我檢查','預期看到','實際看到','priority_id','due_date','未確認',
      '資料','替代','附件','授權','舊資料','權限','三個','一次一題','概述']],
  ['fill a release row', 'skills/release-change-items/references/column-guide.md', 2939,
    ['## 1. Redmine編號','## 2. 簡述','## 3. 異動SQL','## 4. 異動設定檔','## 5. 異動程式','## 6. 影響之重大功能','## 7. 備註',
      'UPDATE','DELETE','備份','Migration','敏感值','PROD','路由','M 編號','待確認','CDN','回滾','#0000']],
];
for (const [label, file, baselineLength, required] of scenarios) {
  test(label + ' keeps its workflow and dependencies in less text than v0.21.0', async () => {
    const text = (await read(file)).replaceAll('\r\n','\n');
    for (const fragment of required) assert.ok(text.includes(fragment), fragment);
    // Compare with the published v0.21.0 file. The separate measurement counts tokens over the full reading path.
    assert.ok(Array.from(text).length < baselineLength, file + ' reverted to its full v0.21.0 length');
  });
}

test('the five reading routes resolve deployed instructions, evidence requirements and recovery commands', async () => {
  const setup = await read('skills/redmine-setup/SKILL.md'), doctor = await read('skills/redmine-doctor/SKILL.md');
  const audit = await read('skills/issue-code-consistency-check/SKILL.md'), release = await read('skills/release-change-items/SKILL.md');
  const writer = await read('skills/redmine-issue-writing/SKILL.md');
  for (const [source, file, section] of [
    [setup, 'README.md', '啟動本機共用服務'],
    [audit, 'skills/issue-code-consistency-check/references/verdict-guide.md', '判讀準則'],
    [audit, 'skills/issue-code-consistency-check/references/bdd-write-gate.md', 'PASS'],
    [audit, 'skills/issue-code-consistency-check/references/report-example.md', '需求條目'],
    [writer, 'skills/redmine-issue-writing/references/bug_report/report.md', '內文骨架'],
    [release, 'skills/release-change-items/references/column-guide.md', '異動SQL'],
  ]) {
    assert.ok(source.includes(file.split('/').at(-1)));
    assert.ok((await read(file)).includes(section));
  }
  for (const path of ['scripts/doctor.ps1','scripts/install-local-service.ps1','redmine-mcp-node/package.json',
    'redmine-mcp-node/package-lock.json','redmine-mcp-node/tsconfig.json','redmine-mcp-node/src/cli.ts']) {
    assert.ok((await read(path)).length > 0, path);
  }
  assert.match(setup, /金鑰不可.*對話.*命令列參數.*工具輸出/);
  assert.match(doctor, /前次寫入未收到結果，先查是否已寫入/);
  assert.match(doctor, /服務已停止、埠空閒且使用者授權時/);
  assert.match(audit, /只有 .PASS. 可以回寫/);
  assert.match(writer, /已有明確寫入授權且通過適用審核就執行，否則取得確認/);
  assert.match(release, /每次過版仍須全數檢核/);
});

test('BDD drafts use the shared format when available and keep local review and fallback', async () => {
  const base = 'skills/redmine-issue-writing/';
  const writer = await read(base + 'SKILL.md');
  const template = await read(base + 'references/bdd-verification-note.md');
  const gate = await read(base + 'references/bdd-draft-review.md');
  assert.ok(writer.includes('references/bdd-verification-note.md'));
  assert.ok(writer.includes('references/bdd-draft-review.md'));
  assert.ok(template.includes('agent-workflows:issue-writing'));
  assert.ok(template.includes('references/verification.md'));
  assert.match(template, /未安裝.*內建/);
  assert.match(template, /不再.*叫用/);
  assert.match(template, /## 修正結果\s+### 修正項目/);
  assert.match(template, /## 修正結果\s+- 修正項目/);
  for (const required of ['review_key', 'snapshot', '獨立唯讀', '回讀']) {
    assert.ok(gate.includes(required), required);
  }
});

test('six shared draft routes retain Redmine destinations and standalone templates', async () => {
  const base = 'skills/redmine-issue-writing/';
  const writer = await read(base + 'SKILL.md');
  const routes = writer.slice(writer.indexOf('先判單別'), writer.indexOf('## 判別與落點'));
  assert.ok(routes.includes('agent-workflows:issue-writing'));
  assert.match(routes, /未安裝.*內建/);
  for (const [kind, file, destination] of [
    ['bug+report', 'bug_report/report', '概述'],
    ['bug+diagnose', 'bug_report/diagnose', '明確要求發布診斷時新增註記'],
    ['change', 'change_request/change', '概述'],
    ['change+assess', 'change_request/assess', '新增註記'],
    ['feature', 'feature_request/feature', '概述'],
    ['feature+assess', 'feature_request/assess', '承辦資料異動的工單概述'],
  ]) {
    const row = routes.split('\n').find(line => line.startsWith('| `' + kind + '`'));
    assert.ok(row?.includes('references/' + file + '.md') && row.includes(destination), kind);
    assert.ok((await read(base + 'references/' + file + '.md')).includes('## 內文骨架'));
  }
  for (const guard of ['similar_to', 'due_date', 'parent_issue_id', 'description_only',
    'review_key', 'dry_run', 'expected_updated_on', 'idempotency_key']) assert.ok(writer.includes(guard), guard);
});
