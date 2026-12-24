# Redmine Plugin

[v1.1.3](docs/v1.1.3.md) 在 Windows 本機服務拒絕連線時自動執行 Doctor。請同時更新外掛和共用服務，再開新工作階段。

[v1.0.3](docs/v1.0.3.md) 的 BDD 註記直接呈現逐項修正成果與必要證據。版本、統計和補充留在使用者對話與本機報告。

[v1.0.2](docs/v1.0.2.md) 加入 [BDD 全文送審與回讀](skills/redmine-issue-writing/references/bdd-draft-review.md)，需同步更新 skill 和 Node 服務才能核對預覽摘要。上一版見 [v1.0.1](docs/v1.0.1.md)。升級前請先閱讀 [寫入保護與回復限制](docs/v1.0.0.md)。

同一服務內，每個站台預設一次送出一筆 JSON GET，不同站台可並行。站台可承受更多並行查詢時，在對應的 `[sites.代號]` 下加入 `max_concurrent_queries = 2`（1 至 4），重新載入服務後生效。排隊計入工具逾時，取消的查詢不會送出。

本套件僅提供 **plugin 安裝**，整合 Redmine MCP、工單工作流程、站台初始化與診斷。由 Claude Code／Codex 的 plugin 管理器統一載入、更新與移除。

## 內容

- `redmine-mcp-node/` 提供正式的 Node.js MCP 服務、16 個工具、多站台查詢與附件功能。
- `skills/redmine-issue-writing/` 提供公司標準 Redmine 單子格式。臭蟲回報與診斷、功能調整與影響評估、新需求與資料評估優先採用 `agent-workflows:issue-writing` 的對應草稿。缺少該範本時仍可使用內建骨架，查重、欄位、寫入位置及授權依[本包規範](skills/redmine-issue-writing/SKILL.md)。[新需求模板](skills/redmine-issue-writing/references/feature_request/feature.md)預設用一張單記錄需求與驗收，有可獨立交付、需要分開追蹤的成果時再拆子單。
- `skills/issue-code-consistency-check/`：需求與程式異動一致性查核。
- `skills/release-change-items/`：版更項目與重大功能檢核彙整。

- [批次更新](skills/redmine-batch-update/SKILL.md) 可預覽及逐筆修改同站工單的狀態、負責人、完成度或到期日。

- [每日工作摘要](skills/redmine-daily-brief/SKILL.md) 依所在時區整理本人未結案工單。

## 每日工作摘要

可以直接問「今天有哪些指派給我的單？先列出逾期和今天到期的項目」。或使用 `list_issues` 傳入 `{"daily_brief":true,"time_zone":"Asia/Taipei"}`。省略 site 時合併各站，省略 time_zone 時採服務本機時區。按需查詢，不建立排程。

每張工單按站台與單號去重，列入逾期、今日到期、未來到期、無期限、日期未知其中一類。清單缺少到期日欄位時按需補查，明確空值表示無期限，無法確認時列為未知。可附加 `"verification_status_ids":{"office":[5,8]}` 指定各站待驗證狀態 ID，未設定的站台不推算待驗證數量。

若 complete 為 false，總數只涵蓋已取得的工單。請看各站的 received、total_count 及 warnings，確認哪些站台、分頁或日期未能完整取得。

## 開單前查重

例如「查 demo 專案是否已有帳號登入失敗 E401 的工單」。使用 `list_issues` 傳入 `{"site":"office","project_id":"demo","similar_to":"帳號登入失敗 E401"}`，不搭配其他篩選。此模式只讀取指定站台和專案，不會寫入或自動合併工單。

依工單編號由新到舊讀取帳號可見的清單，包含已結案工單。每頁最多 100 筆，最多五頁。依主旨的共同詞組、常見用語與錯誤碼排序，列出最多五筆候選。分數是排序依據，不能當作重複機率。必要時另讀候選概述確認差異。

查看 `sites[站台]` 的 scanned、total_count、complete 與 warnings。權限不足、逾時、分頁截斷或結案狀態不明時會標示搜尋不完整。即使 complete 為 true，也只表示已處理可見清單，無法排除使用不同用字或只有概述提及的問題。

## 批次更新

例如「先預覽 demo 站 #42、#43 的完成度改為 100%，不要送出」。核對後可指定執行。批次 Skill 使用既有 update_issue 和本機 SQLite 檔保存進度，需支援 node:sqlite 的 Node.js。指令、輸入格式與復原方式見 [批次更新指引](skills/redmine-batch-update/SKILL.md)。

批次限定單一站台，重複編號會拒絕整批。每張單獨立驗證。停止時保留已完成的修改，尚未派送的項目標為 not_sent。重試須指定已排除問題且確認未寫入的編號，先重新預覽。批次檔包含站台、工單編號、欄位差異及操作鍵，請存放於私人目錄。

## 工單安全寫入

v1.0.2 保留一般開單、留言、更新與附件上傳的參數和回傳格式。既有插件可照常呼叫，無須傳入 `review_key` 或 `general`。

撰寫 BDD 驗收註記時，優先使用 `agent-workflows:issue-writing` 的[共用草稿格式與 Redmine 適用規則](skills/redmine-issue-writing/references/bdd-verification-note.md)。未安裝或格式不相容時可直接使用 Redmine 內建範本。共用技能只負責草稿，定稿、審核及寫入仍走原流程。

BDD 階段、最終驗收及更正依[全文送審與回讀](skills/redmine-issue-writing/references/bdd-draft-review.md)先建立快照。註記直接列逐項修正成果、限制與必要圖片，版本、統計及補充只在對話與本機報告提供。上傳及回覆都必須帶核准的 `review_key`。本機核准程式和新版 MCP 服務須使用同一作業系統帳號。省略鍵、傳入 null 或填 general 都不能解除已登記的 BDD 內容、附件或操作鍵限制。

一般上傳會在本機 `~/.redmine-mcp/bdd-reviews` 記錄站台與 token 組合的雜湊及檔案摘要，需有寫入權限。同一服務內，指向相同 Redmine 網址的站台別名共用攔截檢查。已列入 BDD 草稿的同內容檔案，即使改名、換單或撤銷核准也會被保護。

升級後先重新連線，透過 MCP `tools/list` 核對服務支援的參數。三個工單寫入工具都應提供 `dry_run` 和 `idempotency_key`，更新與留言另有 `expected_updated_on`。舊服務可能忽略未知參數而直接寫入，切勿用送出請求的方式測試預覽支援性。

開單、更新、留言可帶 `dry_run: true` 預覽。預覽會讀取必要資料，不檢驗所有伺服器權限，也不保留操作鍵。附件上傳是獨立操作，純預覽請勿呼叫上傳工具。

例如先以 `update_issue` 傳入 `{"site":"demo","issue_id":42,"status_id":2,"dry_run":true}`。核對預覽與原單後，送出時移除 dry_run，帶入原單的 `expected_updated_on` 與本次唯一的 `idempotency_key`。更新和留言會在送出前比對時間，仍有讀取後至寫入前的競態與時間精度限制。

操作鍵需要可載入 `node:sqlite` 的 Node.js，建議使用 Node.js 24。服務將雜湊、狀態、時間與工單 ID 存於服務帳號的 `~/.redmine-mcp/writes/operations.sqlite`。同一資料目錄、站台 URL、帳號、工具與操作鍵共用紀錄。成功紀錄保留七天，未決紀錄不自動過期。跨主機、刪除資料庫或超過保留期無法防止重送。

遇到 `conflict` 或 `precheck_failed` 請重讀工單。遇到 `in_progress`、`unknown` 或 `replayed: true` 請核對工單及歷程，勿換鍵重送。程序中斷後，未完成的操作兩分鐘後顯示 unknown。送出成功仍須檢查 verified 與警告。省略選用參數維持原有操作方式。

## 前置需求

安裝支援 plugin 的 Claude Code 或 Codex、Node.js 22 以上及 npm。在執行設定與共用服務的終端機，用 `node --version` 與 `npm --version` 確認版本。

## 安裝到 Claude Code

在 Claude Code 互動工作階段執行：

```text
/plugin marketplace add https://github.com/zokmi/redmine-plugin.git
/plugin install redmine@redmine-plugins
```

依提示選擇安裝範圍。安裝由 GitHub 取得，無需自行 clone 或提供本機 marketplace 路徑。
首次設定執行 `/redmine:redmine-setup`。工作流程指令包括 `/redmine:redmine-issue-writing`、`/redmine:redmine-batch-update`、`/redmine:redmine-daily-brief`、`/redmine:issue-code-consistency-check` 和 `/redmine:release-change-items`。

## 安裝到 Codex

```text
codex plugin marketplace add https://github.com/zokmi/redmine-plugin.git --ref main
codex plugin add redmine@redmine-plugins
```

安裝後重開 Codex，請它「使用 redmine-setup 設定 Redmine 站台」。Plugin 管理器負責下載與快取，不需要本機原始碼目錄。

## 設定 Redmine 站台

`redmine-setup` 會依已安裝 skill 的位置，找到同一份 plugin 內的 MCP 套件，產生可從任何工作目錄執行的設定命令。
在自己的終端機執行該命令，依提示輸入站台代號、網址與個人 API 金鑰；不需要把金鑰貼到對話。

設定只寫入站台參數，不安裝獨立工具、不複製 skills、不執行 `claude mcp add`。
金鑰保存在 plugin 目錄外：Windows `%APPDATA%\redmine-mcp\config.toml`；macOS／Linux `~/.config/redmine-mcp/config.toml`（有 `XDG_CONFIG_HOME` 時沿用）。更新或移除 plugin 不會刪除站台設定。

## 啟動本機共用服務

Windows 登入後，共用服務可能尚未啟動。更新套件後請完整執行安裝腳本並重開用戶端工作階段，讓橋接載入新版本。初始化或允許重試的唯讀操作遇到本機連線被拒時，橋接會呼叫已安裝的 Doctor 驗證並嘗試恢復原部署。同一橋接的並行請求共用一次修復，每次最多等待 12 秒。若診斷未通過，30 秒內停止轉送請求。若仍失敗，請執行 `scripts/doctor.ps1` 查看原因。寫入與未知操作不會觸發修復或自動重送。

Codex 與 Claude 的 Redmine plugin 都連到 `http://127.0.0.1:18765/mcp`。服務啟動一次後，可同時開啟兩個工具的多個工作階段。升級時先將兩邊的 plugin 更新到支援共用服務的版本，並結束舊工作階段，讓原有 stdio 程序退出。

### Windows

首次安裝及每次更新 plugin 後，在 PowerShell 執行：

```powershell
& '<已安裝 plugin 根目錄>/scripts/install-local-service.ps1'
```

v0.19.0 起，直接執行上方腳本即可安裝或升級到 Node.js。腳本依 npm 鎖檔建置新部署，沿用目前的站台設定、服務權杖與附件目錄。舊部署會保留供升級失敗時回復。使用舊 Python 部署者請在遷移成功前保留該部署的執行環境。

Windows 附件目錄與其中的檔案必須由執行服務的使用者擁有。若舊 Python 曾以提升權限執行，部分目錄、鎖檔或附件可能屬於內建的 Administrators 群組。Node 讀取這些項目時會拒絕並回報 `owned by the Windows Administrators group`。請保留原目錄，以服務帳號配置新的私有附件目錄，再從 Redmine 重新下載需要的附件。僅存在本機的內容應由原管理者另行備份。

服務安裝於目前使用者的 `%LOCALAPPDATA%\redmine-mcp\service`。Node.js worker 退出後，共用端點會在兩秒後重啟 worker。復原期間端點回傳 HTTP 503。既有自動化可繼續使用 `-UseNode`。`-Restart` 會重啟已安裝的引擎；從 Python 升級時請執行不加參數的安裝命令。

連線失敗、401 或啟動逾時時，請執行 redmine-doctor。請以本次執行結果判斷。HEALTHY 代表已通過本機服務的授權初始化，還需在受影響的工作階段實際呼叫 `get_current_user` 確認工具可用。版本及恢復限制見 [v1.1.3](docs/v1.1.3.md)。

```powershell
& '<已安裝 plugin 根目錄>/scripts/doctor.ps1'
```

Windows 安裝時以目前使用者的 DPAPI 加密保存服務權杖。沿用原有檔名 `redmine-mcp/service/claude-token.dpapi`。Claude Code 與 Codex 均透過 stdio 啟動已安裝的 `dist/bridge.js` 轉送 MCP 訊息。兩者都需要 Node.js。工作程序的短期權杖僅經由父程序的私有管線傳遞。

新安裝會產生專用權杖。已有部署若缺少加密檔或解密失敗，請先恢復同一使用者的原始憑證。Doctor 回報 `TOKEN_UNAVAILABLE` 時不會自動更換權杖。安裝後重新載入兩個外掛。

### 從舊版移轉本機權杖

僅在已有部署且尚無加密檔時執行。備妥原本的本機服務權杖，使用同一 Windows 帳號在自己的 PowerShell 終端機輸入。請勿將權杖貼到聊天、命令列參數或版本庫。以下指令會拒絕覆寫既有檔案。

```powershell
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'redmine-mcp/service'
if (!(Test-Path -LiteralPath (Join-Path $root 'active.json'))) { throw '找不到既有部署' }
$secret = Read-Host '原本的本機服務權杖' -AsSecureString
try {
    $cipher = ConvertFrom-SecureString $secret
    $file = [IO.File]::Open((Join-Path $root 'claude-token.dpapi'), 'CreateNew', 'Write', 'None')
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($cipher)
        $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
} finally { $secret.Dispose() }
```

接著執行新版 `scripts/doctor.ps1` 核對仍在運行的服務。確認 `HEALTHY` 後執行新版 `scripts/install-local-service.ps1` 完整升級。驗證失敗時請保留原服務，核對輸入的權杖及使用者身分。

### 服務診斷

Node CLI 也提供 `node '<套件絕對路徑>/dist/cli.js' doctor`。Doctor 會檢查部署紀錄、程序身分、監聽連接埠及 MCP 授權初始化。服務已健康時回報結果；確認已安裝服務停止且連接埠空閒時，自動啟動同一份服務並驗證。已登錄程序仍在，但未監聽或持續回應 502／503 時，doctor 會核對啟動身分及設定後重啟同一部署。遇到外部程序占用、PID 重用、權杖或設定不相容時，回報具體原因並結束。Agent 在成功後重新連線，以 `get_current_user` 驗證再接續任務。

v0.18.5 起，安裝或成功重啟會以 Windows 目前使用者的 DPAPI 加密保存啟動環境。Doctor 在不同 PowerShell、Git Bash 或 agent 工作階段執行時，會暫時還原該環境，核對原有環境指紋及設定後恢復服務；結束時還原呼叫端的環境變數。使用者權杖、設定內容、程序身分與埠占用檢查仍然保留；快照無法解密或設定改變時不會強行重啟。

0.18.2 以前的狀態檔只有雜湊，無法還原原環境。若服務已停止，且 doctor 回報 `ENVIRONMENT_CHANGED`，可明確採用目前終端機的環境：

```powershell
& '<已安裝 plugin 根目錄>/scripts/install-local-service.ps1' -Restart -AdoptEnvironment
```

此操作會驗證目前設定，僅允許已登錄的服務停止且埠空閒時執行，不會停止仍在執行的程序。先核對目前站台、設定來源及環境，再執行；之後的 doctor 可直接使用加密快照。快照僅可由同一 Windows 使用者解密。一般設定內容修改仍使用 `-Restart`。

安裝及手動 `-Restart` 會保存固定的 doctor 入口與設定驗證腳本。已安裝舊版的使用者可在原有設定環境執行一次 `-Restart` 採用最新診斷功能。設定檔修改後同樣使用 `-Restart`，它會先驗證設定，並沿用原引擎。診斷引數與狀態檔不含明文權杖或 API 金鑰。

舊版狀態檔沒有可驗證的環境指紋，不能直接用 `-UseNode` 升級；請先在與既有服務相同的設定環境中執行 `-Restart`，確認服務正常後再切換。舊版未記錄啟動時環境，因此首次採用無法證明環境完全相同。早期 Node 候選版使用混合指紋；若當時的設定已修改，請先恢復服務啟動時的設定並重啟一次，以採用新指紋格式。

本機權杖與 Redmine 站台 API 金鑰分開保存。

### macOS／Linux

首次安裝與每次更新 plugin 後，在已安裝的套件目錄建置 Node.js 服務。已有站台設定可直接沿用。

```sh
runtime='<已安裝 plugin 根目錄>/redmine-mcp-node'
npm --prefix "$runtime" ci --no-audit --no-fund
npm --prefix "$runtime" run build
# 首次設定站台時執行
node "$runtime/dist/cli.js" setup
```

在 `~/.config/redmine-mcp` 建立本人專用的權杖檔，並將 `runtime` 連結至已建置的套件。下列首次安裝指令會保留既有檔案。更新後請確認連結仍指向目前的套件。

```sh
mkdir -p "$HOME/.config/redmine-mcp"
(umask 077; set -C; node -p "require('node:crypto').randomBytes(32).toString('base64url')" > "$HOME/.config/redmine-mcp/local-token")
ln -s "$runtime" "$HOME/.config/redmine-mcp/runtime"
```

停止舊服務後，在上述終端機執行 `node "$runtime/dist/cli.js" serve`。若使用系統的使用者服務管理器，將它的啟動命令改為 Node 與 `dist/cli.js serve` 的絕對路徑。

## 更新與移除

遇到連接埠占用時，先確認監聽程序的身分。切換或更新共用服務會中斷連線，請選擇兩個客戶端都沒有進行 Redmine 操作的時段。

新版本發布後，透過 plugin 管理器更新 marketplace 與 plugin，再更新本機共用服務並重開客戶端。

Claude Code 可在 `/plugin` 的 Installed 管理更新與移除；Codex 使用 plugin 管理介面，或 `codex plugin remove redmine@redmine-plugins`。若不再使用 Windows 共用服務，可停止服務程序。若不再使用 Redmine，可自行刪除上述參數檔。

## GitHub Release

發布前同步更新三個 plugin manifest、`redmine-mcp-node/package.json` 及 `redmine-mcp-node/package-lock.json`。正式版標籤採 `vMAJOR.MINOR.PATCH`，候選版採 `vMAJOR.MINOR.PATCH-rc.N`，N 從 1 開始。以下指令僅檢查本機檔案。

```sh
node scripts/check-plugin-release.mjs v1.0.2
```

推送版本標籤後，Release workflow 檢查目標提交是否已合併至 `main`、版本及資源是否一致，通過跨平台測試後才建立 GitHub Release。有相應的 `docs/<標籤>.md` 時一併附上版本說明。候選版標示為預發布，且不設為 Latest。兩個市集來源均追蹤 `main`，合併到該分支仍會影響從市集更新的使用者。

若 tag 已推送但 Release 尚未建立，可在 Actions 手動執行 Release workflow，輸入既有 tag。

## 舊版遷移

ZIP 安裝腳本、獨立 CLI 安裝命令與手動複製 skills 的方式已移除。先移除舊版手動註冊的 Redmine MCP，以及舊版放在使用者 skills 目錄的同名 skills，再以 plugin 安裝，避免載入兩份。現有 `config.toml` 可沿用；本套件不會自動改動工具的全域設定或刪除既有安裝。

## 維護與驗證

`redmine-mcp/` 保留已棄用的 Python v0.18.6 原始碼，供舊部署診斷與比對。正式版本、設定命令及服務由 `redmine-mcp-node/` 提供。`redmine-issue-skills/` 保留格式參考與既有測試資料，plugin 技能來源為 `skills/`。

Plugin 格式參考：[OpenAI plugin 文件](https://developers.openai.com/plugins/build/plugins)、[Claude Code plugin 文件](https://code.claude.com/docs/en/plugins-reference)。


## 附件與自動暫存

`upload_attachment.file_path` 預設只接受套件管理的下載附件。若要上傳其他本機檔案，請在目標站台的 `[sites.<代號>]` 設定 `attachment_upload_root` 為專用上傳目錄的絕對路徑，並將要上傳的檔案放進該目錄。圖片也可直接傳入 `content_base64`。

站台預設要求 HTTPS。仍使用 HTTP 的舊站須在自己的站台設定加入 `allow_insecure_http = true`，HTTP 會以明文傳送 API key 與工單資料。修改設定後請重新啟動服務。

下載的附件與套件建立的暫存依站台網址隔離，存放在下列使用者資料目錄，無需設定：

| 平台 | 附件根目錄 |
| --- | --- |
| Windows | `%LOCALAPPDATA%/redmine-mcp/attachments`；未設定或非絕對路徑時用 `~/AppData/Local/redmine-mcp/attachments` |
| macOS | `~/Library/Application Support/redmine-mcp/attachments` |
| Linux | `$XDG_DATA_HOME/redmine-mcp/attachments`；未設定或非絕對路徑時用 `~/.local/share/redmine-mcp/attachments` |

macOS／Linux 請將設定檔與受管理附件放在支援檔案鎖、目錄同步與原子重新命名的本機檔案系統，例如 APFS 或 ext4。服務以這些操作保護同時寫入、升級及中斷後的資料。

套件只以自身觀察到的最後使用時間判定閒置；直接在其他程式開啟檔案不會更新這個時間。套件建立的暫存閒置滿 7 天後壓成 ZIP，驗證完成才移除未壓縮的暫存；從壓縮完成起再保留 30 天，之後刪除 ZIP 與對應記錄。期限固定，沒有新增管理參數；`max_attachment_mb` 仍控制單一附件大小上限。

清理在 server 啟動時觸發，附件操作也會觸發，但同一行程最多每小時掃描一次。沒有常駐行程或附件操作時不保證準點清理。需要舊暫存時，可在刪除前手動解開 ZIP，或從 Redmine 重新下載附件。

從 v0.19.1 起，Windows 在背景執行緒掃描及封存附件，MCP 可在掃描期間接受初始化與工具查詢。安裝或重啟時可直接沿用既有附件目錄。

使用者的原始檔、舊自訂目錄與 Redmine 伺服器附件不會被遷移或清理。舊 TOML 的 `download_dir`、`upload_dir`（含全域、站台與扁平格式）及 `REDMINE_DOWNLOAD_DIR`、`REDMINE_UPLOAD_DIR` 環境變數仍可存在，但值一律忽略，載入時只警告名稱。留白或刪除舊設定不再停用附件功能。一般設定修改與舊格式轉換會保留未修改的舊路徑文字；舊 CLI 路徑選項與清空舊鍵會回報已改自動管理，且不寫檔。

## 授權

本套件採用 [Apache License 2.0](LICENSE)。

Copyright (c) 2026 Kenny Zheng
