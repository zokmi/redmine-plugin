# 在 PowerShell 蒐集異動

沿用步驟 1 指定的範圍、單號或兩者。將 `$skill` 與 `$repo` 設為絕對路徑。以下也適用 Windows PowerShell 5.1，以 UTF-8 讀取 Node 輸出，寫成無 BOM 的 JSON。

```powershell
$changes = [IO.Path]::GetTempFileName()
$previousEncoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $json = node "$skill/scripts/collect_changes.mjs" --repo "$repo" --range main..release --issues '4590,4432'
    if ($LASTEXITCODE -ne 0) { throw '蒐集失敗' }
    [IO.File]::WriteAllText($changes, ($json -join "`n") + "`n")
} finally { [Console]::OutputEncoding = $previousEncoding }
$changes
node "$skill/scripts/read_changes.mjs" "$changes" --summary --limit 20
```

步驟 4 可在另一個 PowerShell 呼叫中將 `$changes` 設為這次顯示的路徑。若步驟 2 用 Git Bash，先在其中執行 `cygpath -am "$changes"` 取得 Windows 路徑。
