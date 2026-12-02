---
name: redmine-setup
description: 當使用者首次設定 Redmine plugin、設定站台與 API 金鑰，或安裝後 MCP 因缺少設定而無法啟動時使用。連線中斷先用 redmine-doctor 診斷。
---

# Redmine plugin 站台初始化

1. 從實際載入的 SKILL.md 解析 `../../redmine-mcp-node` 絕對路徑，核對套件名稱 `redmine-mcp-node`。缺少 Node.js 22+ 或 npm 時請使用者安裝；找不到 skill 時請重新安裝或啟用 plugin，勿改用其他 GitHub server 或註冊獨立 MCP。
2. 在套件目錄執行 `npm ci --no-audit --no-fund`、`npm run build`。快取唯讀時，將同版 `package.json`、`package-lock.json`、`tsconfig.json` 與 `src` 複製到新的可寫目錄後建置。
3. 建置成功後，請使用者在自己的互動終端機執行 `node '<絕對路徑>/dist/cli.js' setup`，輸入網址、站台代號與 API 金鑰。引用路徑須保留空白及特殊字元。金鑰不可貼進對話、命令列參數或工具輸出。
4. 精靈與共用服務須用同一設定檔。預設為 Windows `%APPDATA%/redmine-mcp/config.toml` 或其他平台 `~/.config/redmine-mcp/config.toml`（遵循 `XDG_CONFIG_HOME`），可用 `REDMINE_CONFIG` 覆寫。僅查看精靈結果或遮罩後的 `config show`。維護沿用同一 CLI，只做使用者要求的 `config show`、`config set-site` 或 `config remove-site`。
5. 依[共用服務指引](../../README.md#啟動本機共用服務)啟動。Windows 安裝、升級及舊 Python 遷移均用 `scripts/install-local-service.ps1` 無視窗啟動 Node.js 服務。`-Restart` 沿用已安裝引擎；設定變更於下次啟動載入。埠被占用先核對監聽程序身分，再依指引切換。
6. 讓 Codex 與 Claude 繼承同一權杖，重連後以 `get_current_user` 驗證，多站明寫 site。未驗證標「待驗證」。本機拒絕連線（ECONNREFUSED）、重連失敗或啟動逾時，先用 redmine-doctor；恢復後重連、驗證並繼續原任務。
