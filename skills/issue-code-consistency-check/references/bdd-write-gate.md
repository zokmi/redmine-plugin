# BDD 回寫前的一致性審核

階段、最終及更正先依[全文送審規則](../../redmine-issue-writing/references/bdd-draft-review.md)辦理。以下完整結案條件適用於 BDD 全通過後回寫修正／驗收結果、變更狀態或結案。一般開單及日常更新依寫單 skill。

依當下可用 skill 的觸發條件評選。輸入 issue 系統、單號、完整描述與註解，repo 路徑、分支、基準與受測 commit，本輪修正、BDD 報告、`verification.json`、證據位置，以及各 skill 名稱、描述、版本與路徑。Redmine 逐項核對需求與程式時優先選本 skill；候選須能讀需求與 Git。

審核子代理必須唯讀，僅回傳報告。程式、測試、BDD 證據及 issue 的變更由主流程處理。

| 判定 | 處理 |
|---|---|
| `PASS` | 每項需求都有具體證據，範圍外異動已處理。仍須全文與附件審核。 |
| `FAIL` | 有漏做或未處理的範圍外異動。列條目、檔案:行號與 commit。 |
| `UNVERIFIED` | 列出欠缺的需求、版本或證據。 |
| `UNAVAILABLE` | 缺適用 skill 或無法啟動唯讀子代理。 |

後三種結果停止回寫，保存 BDD 輸出、回報原因。可執行腳本時，匯入 [consistency_gate.mjs](../scripts/consistency_gate.mjs)，用 `select_skill(context)` 選 skill、`can_update_redmine(evidence)` 判斷完整結案條件。draftReview 帶入本機 send 完整輸出，readback 帶入同次正式工具回傳的 bdd_readback。只有 final、closeable、相同 review_key 與請求摘要、有效 journal_id 才能評估結案。bdd 須列正數 passed，failed、blocked、notRun 均明填 0。screenshots.allMasked 與 screenshots.attachmentsVerified 均須核對後為 true，不能以單一 PASS 字串代替。
