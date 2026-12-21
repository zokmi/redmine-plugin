---
name: redmine-doctor
description: Redmine MCP 憑證遺失、401、ECONNREFUSED、工具消失、連線中斷或啟動逾時時診斷與恢復。
---

# Redmine MCP doctor

只依本次工作階段的工具清單與實測判斷。歷史 401、ENV_REFRESH_SENT 不能證明目前故障。先用 `get_current_user` 唯讀驗證（多站明寫 site）。成功就繼續原任務，前次寫入未收到結果，先查是否已寫入，勿直接重送。

Windows 連線失敗時，從載入的 SKILL.md 向上兩層確認腳本，執行 `& '<plugin 絕對路徑>/scripts/doctor.ps1'`，路徑單引號加倍。MCP 離線時也可執行。自動修復限一次。doctor 只啟動已安裝部署，核對身分與設定後可重啟未監聽或持續回 502／503 的程序，暫用同一使用者的加密快照並還原環境。

- HEALTHY／RECOVERED 僅證明服務握手成功。核對外掛、服務版本和 stdio 橋接。unknown 或 bundled 時可用 `codex plugin list -m redmine-plugins --json`、`claude plugin list` 查安裝版本。版本不一致時依 README 核對升級需求。
- 重連後再查 `get_current_user`。工具仍缺少時回報該工作階段未驗證，Claude 用 /mcp 重連或開新工作階段。勿推測環境變數或引用舊版診斷。
- TOKEN_UNAVAILABLE 復原同一使用者的加密檔，勿重建權杖。埠占用、身分不符、憑證或設定不相容、缺部署時保留現場，按需用 redmine-setup。
- 舊 manifest 缺快照且回報 ENVIRONMENT_CHANGED 時勿重試或猜原 shell。僅在服務已停止、埠空閒且使用者授權時，用 `install-local-service.ps1 -Restart -AdoptEnvironment` 驗證並採用目前環境。
- macOS／Linux 依 [README](../../README.md#啟動本機共用服務)檢查服務。只回報狀態與處置，隱去金鑰、token 和完整設定。
