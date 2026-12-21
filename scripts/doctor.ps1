[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$messages = @{
    HEALTHY = 'The installed Redmine MCP service answered an authenticated initialize request.'
    RECOVERED = 'Redmine MCP restarted the installed deployment and verified authenticated initialization.'
    NOT_INSTALLED = 'Install the local Redmine MCP service before running doctor.'
    SERVICE_BUSY = 'Doctor could not acquire the service lock. Retry after other service commands finish.'
    INVALID_MANIFEST = 'The active service manifest is invalid. Check the local installation before restarting.'
    TOKEN_UNAVAILABLE = 'The installed user service token is missing or invalid. Check the local service and connector configuration.'
    PID_IDENTITY_MISMATCH = 'The recorded PID does not match the installed process identity. Check the manifest and running processes.'
    PORT_CHECK_FAILED = 'Doctor could not verify local port ownership. Check that Windows netstat is available.'
    PORT_OCCUPIED = 'A different listener holds the configured port. Check port ownership before retrying.'
    AUTHENTICATED_PROBE_FAILED = 'The installed listener failed authenticated MCP initialization. Check the connector token and service logs.'
    LEGACY_MANIFEST = 'The service needs repair and its launch context is unverified. Run install-local-service.ps1 -Restart from the original installation environment.'
    RUNTIME_UNAVAILABLE = 'The installed service runtime is missing or incompatible. Check the recorded deployment and Node.js executable.'
    ENVIRONMENT_CHANGED = 'The saved launch environment could not be restored or verified, or the user token changed. For a stopped legacy service without a snapshot, validate settings and explicitly run install-local-service.ps1 -Restart -AdoptEnvironment.'
    CONFIGURATION_CHANGED = 'The service configuration changed. Run install-local-service.ps1 -Restart to validate and adopt it.'
    CONFIGURATION_INVALID = 'The installed deployment could not validate its configuration. Check the service settings.'
    STORAGE_UNAVAILABLE = 'The installed deployment could not validate its attachment storage. Check that its configured storage is available.'
    STOP_FAILED = 'Doctor could not stop the identified unhealthy service process. Check its process state and logs.'
    STARTUP_FAILED = 'The installed deployment failed to start or authenticate. Check its service logs.'
    MANIFEST_UPDATE_FAILED = 'Doctor could not publish the new active manifest. Check permissions in the local service directory.'
    DOCTOR_FAILED = 'Doctor could not finish. Check the local service installation and PowerShell availability.'
}
try {
    $status = & (Join-Path $PSScriptRoot 'install-local-service.ps1') -Doctor 2>$null 3>$null 4>$null 5>$null 6>$null
} catch {
    $status = $_.Exception.Message
}
if ($status -isnot [string] -or -not $messages.ContainsKey($status)) { $status = 'DOCTOR_FAILED' }
# 僅輸出符合格式的版本號，避免把設定內容或解析錯誤寫入診斷。
function Get-SafeVersion($value) {
    if ($value -is [string] -and $value -cmatch '\A[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}(-rc\.[0-9]{1,8})?\z') { return $value }
    return 'unknown'
}

# 診斷資料缺失時保留原有握手結果，避免將快取推測為執行中的版本。
function Get-BridgeSummary {
    $plugin = $claude = $codex = $service = $bridge = $compatibility = 'unknown'
    $bundle = Split-Path -Parent $PSScriptRoot
    try {
        $plugin = Get-SafeVersion (Get-Content -LiteralPath (Join-Path $bundle 'plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
        $cache = Join-Path $env:USERPROFILE '.codex/plugins/cache/redmine-plugins/redmine'
        if ($plugin -ne 'unknown' -and $bundle -ieq (Join-Path $cache $plugin)) { $codex = "bundled-$plugin" }
    } catch {}
    try {
        $registry = Join-Path $env:USERPROFILE '.claude/plugins/installed_plugins.json'
        $entries = (Get-Content -LiteralPath $registry -Raw -Encoding UTF8 | ConvertFrom-Json).plugins.'redmine@redmine-plugins'
        $userEntries = @($entries | Where-Object { $_.scope -eq 'user' })
        if ($userEntries.Count -eq 1) { $claude = Get-SafeVersion $userEntries[0].version }
    } catch {}
    try {
        $root = Join-Path $env:LOCALAPPDATA 'redmine-mcp/service'
        $active = Get-Content -LiteralPath (Join-Path $root 'active.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($active.deployment -is [string] -and $active.deployment -cmatch '\A[a-f0-9]{32}\z') {
            $dir = Join-Path $root $active.deployment
            $bridge = if (Test-Path -LiteralPath (Join-Path $dir 'dist/bridge.js') -PathType Leaf) { 'present' } else { 'missing' }
            if ($bridge -eq 'missing') { $compatibility = 'upgrade-required' }
            $service = Get-SafeVersion (Get-Content -LiteralPath (Join-Path $dir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
            if ($bridge -eq 'present' -and $plugin -ne 'unknown' -and $service -ne 'unknown') {
                $compatibility = if ($plugin -ne $service -or ($claude -ne 'unknown' -and $claude -ne $plugin)) { 'version-drift' } else { 'matched' }
            }
        }
    } catch {}
    return "plugin=$plugin claude-user=$claude codex=$codex service=$service stdio-bridge=$bridge compatibility=$compatibility authenticated-initialize=ok"
}

$details = if ($status -in @('HEALTHY','RECOVERED')) { ' ' + (Get-BridgeSummary) } else { '' }
Write-Output "$($status): $($messages[$status])$details"
if ($status -in @('HEALTHY','RECOVERED')) { exit 0 }
exit 1
