# BDD 回寫前的一致性審核

本閘門適用於 BDD 全通過後回寫修正／驗收結果（含由此流程變更狀態或結案）。一般開單、需求整理與日常欄位更新依寫單 skill 執行，不套用此 BDD 閘門。

進入上述回寫流程前，主流程要依當下上下文動態選擇一致性審核 skill，
不可把某個 skill 名稱硬編碼成所有專案的唯一入口。選擇器至少提供：

- issue 系統與單號、完整需求來源（描述與註解）
- repo 路徑、目前分支、基準與受測 commit 範圍
- 本輪修正項目、BDD 報告、`verification.json` 與證據位置
- 當下可用 skill 的名稱、描述、版本與讀取路徑

依 skill 的觸發條件與上述上下文評分；Redmine issue 且需求要和程式異動逐條比對時，
優先選本 skill。若沒有 skill 能同時讀取需求與 git 事實，回傳 `UNAVAILABLE`，不得繞過審核。

審核子代理必須唯讀執行，只回傳查核報告，不修改程式、測試、BDD 證據或 issue。結果固定為：

- `PASS`：每個需求條目都有具體證據，且沒有未處理的範圍外異動。
- `FAIL`：發現漏做或範圍外異動；列出需求條目、檔案:行號與 commit。
- `UNVERIFIED`：需求、版本範圍或證據不足，列出需要補齊的資料。
- `UNAVAILABLE`：沒有適用的審核 skill 或無法啟動唯讀子代理。

只有 `PASS` 可以進入 Redmine 更新；其他結果都要保留 BDD 輸出並回報阻擋原因。
若流程可執行本 plugin 的腳本，以 Node.js 匯入 [consistency_gate.mjs](../scripts/consistency_gate.mjs) 的 `select_skill(context)` 與 `can_update_redmine(evidence)`。前者選擇審核 skill，後者依證據判定是否可回寫。
