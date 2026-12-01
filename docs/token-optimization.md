# 執行效能與 token 用量驗證

## v0.19.2 歷程續頁

以 v0.19.2（`0c7357f`）為基準，從 Node MCP 的 `get_issue` 讀取同一張合成工單。工單含 10,000 字中文概述與 60 則留言，每頁 20 則。兩版首頁相同。新版後兩頁帶 `journals_only: true`，60 則留言內容與順序逐頁核對一致。

| 量測項目 | 原有續頁 | 只回歷程的續頁 |
|---|---:|---:|
| 三頁 `structuredContent` 緊湊 JSON，o200k_base tokens | 35,611 | 14,417 |
| 三頁 `content[0].text`，o200k_base tokens | 36,577 | 15,337 |
| 單次完整 `tools/list` 緊湊 JSON，o200k_base tokens | 5,917 | 5,950 |
| 跨程序 stdio 三次呼叫耗時中位數 | 8.60 ms | 7.26 ms |
| 跨程序 stdio 三次呼叫耗時 p95 | 40.91 ms | 37.39 ms |

計數將兩版的隨機快照識別碼替換為相同的 24 字元範例。MCP 同時提供兩種輸出表示，模型用量取決於用戶端使用哪一份。完整 16 個工具定義增加 33 tokens。耗時使用 Windows、Node 22.23.4、標準 MCP SDK 用戶端與 stdio 傳輸。每輪每版預熱 30 組，再交替量測各 100 組，共兩輪、每版 200 組。Redmine 回應由記憶體中的合成資料提供。

## v0.19.2 Git 差異查核

在同一個 Windows 暫存 Git 倉庫以 Node 執行兩版 `collect_issue_changes.mjs --commits <SHA>,<SHA> --with-diff`，比較完整標準輸出。40 個小檔屬於同一個 commit，該 commit 同時關聯兩張單。三次交錯執行的中位數從 **34.948 秒降至 5.575 秒**。測試期間同機亦執行其他測試，耗時會受主機負載影響。

| 同一份 40 檔輸入 | v0.19.2 | 批次取 diff |
|---|---:|---:|
| Git 子行程數（含查詢設定與屬性） | 42 | 5 |
| 其中的 `git show` 次數 | 40 | 1 |
| 標準輸出（UTF-8 bytes，含末尾換行） | 31,250 | 31,250 |
| 標準輸出（o200k_base tokens） | 10,071 | 10,071 |

另一個案例有 50 個約 34 KiB 的檔案，每檔取 3 行。超過 1 MiB 的試讀按需切批，`git show` 次數從 50 降至 3。兩個案例的新舊輸出逐位元組相同。單一超大首檔耗完預算時，新版可能多做一次有上限的試讀；自訂差異轉換器只在實際需要該檔時啟動。

## v0.19.2 CI 儲存測試

原流程先跑完整 Node 測試，準備 Python 後又執行三個儲存測試檔。新流程在完整測試前提供 `STORAGE_TEST_PYTHON`，同一次執行即包含舊資料、ZIP 及跨語言檔案鎖案例。Windows、Ubuntu、macOS 的矩陣與 collector 測試均保留。

在 Windows 以 Node 22.23.4、Python 3.13.5 單獨重現這三檔的排程。第一輪先跑舊流程，第二輪反轉順序。逐項比對通過案例名稱，兩版每輪都涵蓋相同的 27 項。原流程另重跑 23 項。

| Windows 儲存測試 | v0.19.2 | 修改後 |
|---|---:|---:|
| 第一輪耗時 | 24.877 秒 | 14.801 秒 |
| 第二輪耗時 | 32.536 秒 | 15.487 秒 |
| 平均耗時 | 28.71 秒 | 15.14 秒 |
| 第一輪完整 TAP 輸出，o200k_base tokens | 3,510 | 1,750 |
| 第二輪完整 TAP 輸出，o200k_base tokens | 3,506 | 1,747 |

TAP token 數表示把完整測試日誌交給模型時的文字量。CI 本身沒有模型呼叫。Ubuntu 與 macOS 依平台條件各省 5 項重跑，本次計時僅涵蓋本機 Windows。

修改版在 Windows 以 4 個測試工作程序完成建置與兩套測試，合計 478.92 秒。Node 套件 149 項通過、11 項依環境略過，版更 collector 另有 2 項通過。原版整套在兩次執行中分別遇到傳輸或安裝復原時序失敗，原版傳輸測試獨立重跑 12 項通過。上表以兩輪全數通過的儲存測試比較 CI 排程差異。

## 既有技能與指示詞量測

以 o200k_base 計數；文字載入量估算，不代表實際帳單。基準為本機 HEAD（8754d79）。

|內容|優化前|優化後|
|---|---:|---:|
|`redmine-mcp/src/redmine_mcp/server.py`|1138|208|
|`skills/redmine-issue-writing/SKILL.md`|1842|997|
|`skills/redmine-issue-writing/references/feature_request/feature.md`|6558|1563|
|`skills/redmine-issue-writing/references/bug_report/diagnose.md`|4911|1227|
|`skills/issue-code-consistency-check/SKILL.md`|3073|2940|
|`skills/release-change-items/SKILL.md`|2860|2863|

新需求基本載入（MCP base＋寫單 skill＋feature 骨架）：9538 → 2768，下降 71.0%。不含工具 schema、issue 資料、對話；需要詳細範例時另載 details，節省幅度會降低。

## 使用方式

- get_issue 預設完整模式保持相容；summary=true 只供初步瀏覽，長內文／留言提供 600 字預覽與截斷標記，編輯前重讀完整模式。
- 摘要查詢省略 include 中的 journals，需要異動紀錄時才指定 include: ["journals"]。
- `get_issue` 首次讀取 `include: ["journals"]` 時，工具回傳目前概述與最近的歷程。有更早紀錄時，使用該站的 `journals_next_offset` 作為 `journals_offset`，帶回 `journals_snapshot`（若有）並沿用相同的 `site`、`issue_id` 和 `include`。續頁可加 `journals_only: true`，取得工單 ID、更新時間、本頁留言、欄位異動與分頁資訊。預設 `summary: false` 保留留言全文；明確要求摘要時可搭配 `summary: true`。需要完整查核時請讀完相關討論，未讀範圍明列待確認。
- 快照自建立起可用 60 秒，每個服務最多保留 32 份，資料合計上限為估計 32 MiB。若回傳頁面只有 offset，可用它直接向 Redmine 讀較早紀錄。若已取得的快照過期、被淘汰或因工單寫入而失效，從第一頁重新取得最新資料。
- `collect_issue_changes.mjs --with-diff` 預設整批 1200 行／48000 字元，各檔仍最多 400 行；重複 patch 只輸出一次，截斷或省略需按 commit／檔案補讀。可用 --max-total-diff-lines 與 --max-total-diff-chars 調整。
- 兩個 collector 預設緊湊 JSON；人工閱讀可加 --pretty。
- 版更預設摘要＋TSV＋必檢清單，要求完整表格時才追加，避免重複輸出全文。

## 驗證

- 針對摘要、留言分批、工具 schema、格式化與 diff 預算的 76 項測試通過。
- 完整回歸：835 passed、2 skipped、1 failed；失敗為既有 test_SETUP_的安裝步驟數與實際註冊數一致，仍以正規表示式找手動安裝步驟數。測試與 SETUP.md 均與 HEAD 一致，本次未修改。
- MCP src 與修改測試的 Ruff 通過；兩個 collector 的 F 規則通過；src Mypy 通過（29 個檔案）。
- 真實 repo 的 collector 緊湊／pretty JSON 解析結果一致；5 行／100 字元的整批 patch 上限驗證通過。
- 新功能 DB 不動、既有 bug 診斷、無附件工具三個提示詞情境已唯讀檢查，並修正按需 details 的重複確認與 DB 檢核適用條件。
