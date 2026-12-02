# 版更項目七欄填寫準則

每張單一列，供停機時的 RD 與複檢人員照著執行。依下列順序填寫。

## 1. Redmine編號

使用 `#4590` 格式，同一單的多個 commit 合成一列。無單號與佔位 `#0000` 合列為「無單號」，備註附 commit 短碼、標題供 PM 判斷是否補單。

## 2. 簡述

以 Redmine 主旨為起點，核對 Git diff 後用一句話寫出正式環境的改變。例如「日週報主委／專案候選為空時回退為文字輸入框」或「Report9 坪數分析改由後端聚合」。只寫「refactor report9」看不出影響。

## 3. 異動SQL

打開 SQL 檔，列出正式執行的語句。長腳本可摘關鍵行並附完整來源，例如 `ALTER TABLE tblCase ADD cIdCard NVARCHAR(20);`（見 `SQL/20260320_alter_tblCase_add_cIdCard.sql`）。索引亦須列出，留意停機時間。EF Core Migration 列名稱與實際結構變更。`UPDATE`／`DELETE` 等資料修正須在備註提醒先備份該表，已查得到的影響筆數一併列出。無 SQL 異動填「無」。

## 4. 異動設定檔(config、appsetting)

用 `git diff <range> -- <設定檔路徑>` 查鍵名、值與所在檔，含前端 `environments/*.ts` 的 API base url。PROD 設定常不在版控或只有示範值，應標出正式機須人工確認的鍵及供值角色。敏感值（API key、連線字串、密碼）只填鍵名及取得方式，例如 `appsettings.PROD.json / Bpm:ApiKey（由 RD 於正式機設定）`；普通鍵可直接寫 `Bpm:Endpoint = https://...`。無異動填「無」。

## 5. 異動程式

挑代表性入口（Controller／Service／主要 component），檔多時依專案分組並標數量，例如 `webAPI：ReportService.cs 等 8 檔 / CRMAG：report9 component 等 5 檔`。純前端異動註明以利確認 CDN 快取。純文件（`doc`）不列；建置檔（`build`）依 diff 判斷，僅版號可略，新增套件相依須列及提醒還原。

## 6. 影響之重大功能

沿用 SKILL.md 步驟 4 的路由及呼叫端證據。只填目標檢核文件已有的 M 編號／功能名稱，多項用頓號。例如共用驗證 helper 同時影響報表與登入，兩者均列。判讀須與本次必檢清單一致。確認只改開發工具等無重大功能影響時填「無」並在備註附理由；清單與專案不符時依主文回報未對應。

## 7. 備註

記錄執行順序（SQL 須在 API 部署前）、外部相依（需 BPM 端開通）、回滾或先還原備份的條件、無單號 commit，以及 Git 與工單說明的差異。尚缺事實時寫具體問題，例如「待確認：正式機 Bpm:ApiKey 由誰提供」。不要填猜測值。

## 完整範例（一列）

```
#4590	串接 BPM 拋轉資料，新增每日同步排程	無	appsettings.PROD.json：「Bpm:Endpoint」/「Bpm:ApiKey」（由 RD 於正式機設定）	webAPI/BpmSync：SyncService.cs 等 4 檔	無	待確認：Bpm:ApiKey 由誰提供；首次排程需人工觀察一輪
```
