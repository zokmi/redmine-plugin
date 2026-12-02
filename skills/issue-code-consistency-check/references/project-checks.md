# 專案規範檢查表

先確認目標 repo 的 `CLAUDE.md` 適用於本次查核。以下為跨專案規則的查證線索，發現附上目標版本與位置，獨立於需求條目表列出。

| 適用異動 | 查核內容 |
|---|---|
| `App.BLL`／Service 的資格、規則、狀態、計價，以及前端 service／component 的行為 | 核對對應單元測試與 `*.spec.ts`。缺少涵蓋時列為缺口；自動產生的 API client 除外。 |
| 新增或修改 DB 時間欄位 | 檢查 `DateTime.Now`、`AddHours(8)`。依規範存 UTC+0，讀取端才轉台北時間。 |
| 匿名端點 | 登入、OTP、驗證碼、webhook、公開查詢須有限流，查 `[EnableRateLimiting(...)]`。 |
| 欄位、DTO、介面、公開方法、helper | 查中文用途說明或 JSDoc。 |
| 欄位轉時區、格式化、遮罩或加解密 | 查屬性的 converter／pipe；service 迴圈逐筆轉換列為規範缺口。 |
