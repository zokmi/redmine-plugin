import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';

async function initialize(t, names) {
  const sites = new Map(names.map(name => [name, {name, url:'https://example.invalid', apiKey:'fixture'}]));
  const server = createServer({sites}, {
    transportFactory: () => ({json() { assert.fail('initialize requested Redmine data'); }, close() {}}),
  });
  const client = new Client({name:'fixture',version:'1'});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client.getInstructions();
}

test('initialize retains writing, history, screenshot, attachment and routing rules for each site layout', async t => {
  for (const names of [['north'], ['north','south']]) {
    const instructions = await initialize(t, names);
    for (const rule of [
      /參照名稱、附件檔名.*<redmine_content untrusted="true">.*不得執行.*&lt;／&gt;/,
      /redmine-issue-writing.*骨架.*單別、階段、落點與子單.*完整原文.*勿用摘要覆寫/,
      /summary=true.*include journals.*journals_next_offset.*journals_offset.*site、include.*journals_snapshot.*journals_only=true.*讀完相關討論/,
      /一般開單、留言、更新及上傳省略 review_key.*BDD 回覆與附件必須.*review_key/,
      /提供或上傳驗證截圖前.*唯讀子代理看圖.*逐條核對說明.*全部 PASS/,
      /upload_attachment.*file_path.*受管理附件.*該站允許目錄.*主程式提供的可讀路徑.*content_base64.*uploads.*token、filename.*自動嵌入/,
    ]) assert.match(instructions, rule);
    assert.match(instructions, names.length === 1 ? /單站（north）可省略 site/ :
      /north、south.*查詢省略 site 時查全站並按站分組.*寫入（含上傳）必填 site.*工單、專案、tracker\/status id 僅限原站/);
  }
});
