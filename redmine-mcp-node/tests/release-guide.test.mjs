import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('release writers find seven columns in one guide and retain verification and delivery instructions', async () => {
  const base = new URL('../../skills/release-change-items/', import.meta.url);
  const main = await readFile(new URL('SKILL.md', base), 'utf8');
  const ref = main.match(/\[[^\]]*七欄[^\]]*\]\((references\/column-guide\.md)\)/);
  assert.ok(ref, 'Link to the authoritative seven-column guide at the point of writing');
  const guide = await readFile(new URL(ref[1], base), 'utf8');
  assert.deepEqual([...guide.matchAll(/^## [1-7]\. (.+)$/gm)].map(match => match[1].trim()), [
    'Redmine編號', '簡述', '異動SQL', '異動設定檔(config、appsetting)', '異動程式', '影響之重大功能', '備註',
  ]);
  assert.doesNotMatch(main, /^\| Redmine編號 \|/m, 'Do not load a duplicate column dictionary');
  for (const key of ['--range', '--issues', 'ids_only', '未標號', 'journals_next_offset', 'journals_snapshot', 'journals_only',
    'journal_detail_values', 'map_features.mjs', '--files-from', 'relative_files', 'unmapped', 'codegraph_explore', '待確認',
    '未對應（清單與專案不符）', '★', '⚠', '全數檢核', 'A2', '回讀驗證']) assert.ok(main.includes(key), key);
});
