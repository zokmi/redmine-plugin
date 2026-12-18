---
name: redmine-doctor
description: Redmine MCP 缺少 REDMINE_MCP_LOCAL_TOKEN、環境變數繼承異常、ECONNREFUSED、Couldn't reconnect、連線中斷或啟動逾時時，自動診斷並安全恢復。
---

# Redmine MCP doctor

Windows 發生本機連線錯誤時，從實際載入的 SKILL.md 解析 plugin 根目錄 `../..`，確認 `scripts/doctor.ps1` 存在。執行 `& '<plugin 絕對路徑>/scripts/doctor.ps1'`，PowerShell 路徑中的單引號須加倍。MCP 無法連線時仍可執行此 CLI。

Doctor 可自動啟動同一份已安裝服務。已確認身分的程序未監聽或持續回 502／503 時，核對設定後可例行重啟。它暫用同一 Windows 使用者的加密快照還原啟動環境，保留權杖並核對設定，最後恢復呼叫端環境。

- 即使服務健康，也要看附註。ENV_REFRESH_SENT 表示已廣播；Claude Code 以 headersHelper 讀取登錄檔，直接用 `/mcp` 重連即可，Codex 等其他宿主仍須完全退出再從開始功能表開啟。ENV_REFRESH_FAILED 提示儲存後登出再登入。TOKEN_OVERRIDE 檢查宿主覆寫，不改權杖。
- 成功時重連 MCP，以 `get_current_user` 驗證（多站明寫 site），繼續原任務。前次寫入未收到結果，先查是否已寫入，再決定是否補送。
- 自動修復限一次。埠占用、程序身分不符、權杖／設定不相容或缺少部署，保留現場資訊、回報診斷，按需用 redmine-setup。
- 舊 manifest 缺少快照且回報 `ENVIRONMENT_CHANGED`，說明原因，勿重試或猜原 shell。僅在服務已停止、埠空閒且使用者授權時，用 `install-local-service.ps1 -Restart -AdoptEnvironment` 驗證及採用目前環境；不得繞過設定或權杖核對。
- macOS／Linux 依 [README](../../README.md#啟動本機共用服務)檢查前景程序或使用者服務。只回報狀態、處理結果與後續動作，隱去金鑰、token 及完整設定。
