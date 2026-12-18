<#
.SYNOPSIS
Installs or upgrades the local Redmine MCP service using Node.js.
.PARAMETER UseNode
Compatibility switch for existing installation commands. Ordinary installs and upgrades use Node.js.
.PARAMETER Restart
Restarts the recorded deployment with its installed engine. For a legacy Python service,
use this for recovery or to adopt changed settings, then run the installer normally to migrate.
.PARAMETER Doctor
Diagnoses and, when possible, recovers the installed engine in its recorded context.
#>
[CmdletBinding()]
param([switch]$AdoptEnvironment, [switch]$Restart, [switch]$Doctor, [switch]$UseNode, [ValidateRange(1,65535)][int]$Port = 18765)
$ErrorActionPreference = 'Stop'
if ($AdoptEnvironment -and (-not $Restart -or $Doctor)) { throw '-AdoptEnvironment requires -Restart and cannot be used with -Doctor.' }
if ($Doctor -and ($Restart -or $UseNode -or $PSBoundParameters.ContainsKey('Port'))) { throw '-Doctor uses the installed engine and port; run it on its own.' }
$serviceRoot = Join-Path $env:LOCALAPPDATA 'redmine-mcp/service'
$statePath = Join-Path $serviceRoot 'active.json'
if ($Doctor -and -not (Test-Path -LiteralPath $statePath -PathType Leaf)) { throw 'NOT_INSTALLED' }
# A process-held exclusive handle serializes staging, stop and manifest publication.
$null = New-Item -ItemType Directory -Path $serviceRoot -Force
try { $installLock = [IO.File]::Open((Join-Path $serviceRoot 'install.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
catch { if ($Doctor) { throw 'SERVICE_BUSY' }; throw 'Another service installation is in progress.' }
try {
$old = $null
if (Test-Path -LiteralPath $statePath -PathType Leaf) {
    # Windows PowerShell 5 otherwise reads a BOM-less PowerShell 7 manifest as ANSI.
    try {
        $old = Get-Content -LiteralPath $statePath -Encoding UTF8 -Raw | ConvertFrom-Json
        if ($old.deployment -cnotmatch '\A[a-f0-9]{32}\z' -or ($old.engine -and $old.engine -notin @('python','node'))) { throw 'Invalid active service manifest.' }
    } catch { if ($Doctor) { throw 'INVALID_MANIFEST' }; throw }
}
if ($Doctor) {
    if (-not $old) { throw 'NOT_INSTALLED' }
    $servicePort = 18765
    $servicePid = 0
    $serviceStart = [long]0
    if (($null -ne $old.port -and (-not [int]::TryParse([string]$old.port, [ref]$servicePort) -or $servicePort -lt 1 -or $servicePort -gt 65535)) -or
        -not [int]::TryParse([string]$old.pid, [ref]$servicePid) -or $servicePid -lt 1 -or
        -not [long]::TryParse([string]$old.startedAt, [ref]$serviceStart) -or $serviceStart -lt 1) { throw 'INVALID_MANIFEST' }
    $Port = $servicePort
    $node = if ($old.image) { [string]$old.image } else { (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
} else { $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source }
function Assert-NodeVersion {
    $version = & $node --version
    if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) { throw 'Redmine MCP requires Node.js 22 or later.' }
}
if (-not $Doctor) { Assert-NodeVersion }
$tokenName = 'REDMINE_MCP_LOCAL_TOKEN'
function Get-UserToken { return [Environment]::GetEnvironmentVariable($tokenName, 'User') }
$token = Get-UserToken
$originalUserToken = $token
$persistToken = $false
if ($Doctor -and $token -cnotmatch '\A[A-Za-z0-9_-]{32,}\z') { throw 'TOKEN_UNAVAILABLE' }
if (-not $token) { $token = [Environment]::GetEnvironmentVariable($tokenName, 'Process'); if ($token -cmatch '\A[A-Za-z0-9_-]{32,}\z') { $persistToken = $true } }
if (-not $token) {
    $bytes = New-Object byte[] 32; $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $token = [BitConverter]::ToString($bytes).Replace('-', '')
    $persistToken = $true
}
if ($token -cnotmatch '\A[A-Za-z0-9_-]{32,}\z') { throw "$tokenName must contain at least 32 URL-safe characters." }
function Get-ProcessEnvironmentEntry([string]$name) {
    # The provider preserves an inherited empty value even on Windows PowerShell 5.1.
    if ([Environment]::GetEnvironmentVariables('Process').psbase.Keys -match '[^\x20-\x7e]') {
        return Get-ChildItem Env: | Where-Object Name -eq $name | Select-Object -First 1
    }
    Get-Item -LiteralPath "Env:$name" -ErrorAction Ignore
}
function Get-LaunchOverrides([string]$tokenKey) {
    $rootKey = 'REDMINE_MCP_STORAGE_ROOT'
    $result = [pscustomobject]@{Root=$null; Token=$null}
    $entries = if ([Environment]::GetEnvironmentVariables('Process').psbase.Keys -match '[^\x20-\x7e]') {
        Get-ChildItem Env:
    } else { Get-Item -LiteralPath "Env:$rootKey","Env:$tokenKey" -ErrorAction Ignore }
    foreach ($entry in $entries) {
        if ($entry.Name -eq $rootKey -and $null -eq $result.Root) { $result.Root = $entry }
        if ($entry.Name -eq $tokenKey -and $null -eq $result.Token) { $result.Token = $entry }
    }
    return $result
}
function Restore-ProcessEnvironmentVariable([string]$name, $previous) {
    if ($null -eq $previous) {
        # Passing null to the .NET setter from PowerShell 7.6 can leave an empty entry.
        Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    } elseif ($previous.Value -ceq '' -and $PSVersionTable.PSVersion -lt [version]'7.5') {
        # Older PowerShell versions delete empty values through the provider. Win32 can restore them.
        if (-not ('RedmineMcp.ProcessEnvironment' -as [type])) {
            Add-Type -Namespace RedmineMcp -Name ProcessEnvironment -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
public static extern bool SetEnvironmentVariableW(string name, string value);
'@
        }
        if (-not [RedmineMcp.ProcessEnvironment]::SetEnvironmentVariableW($name, '')) {
            throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
        }
    } else {
        Set-Item -LiteralPath "Env:$name" -Value $previous.Value
    }
}
function Get-ServicePaths($snapshot) {
    $paths = @{}
    $useProvider = if ($null -eq $snapshot) { [Environment]::GetEnvironmentVariables('Process').psbase.Keys -match '[^\x20-\x7e]' } else { $null -ne $snapshot.Provider }
    $entries = if ($useProvider) {
        Get-ChildItem Env: | Where-Object { $_.Name -in @('REDMINE_CONFIG','REDMINE_MCP_STORAGE_ROOT') }
    } else { Get-Item -LiteralPath 'Env:REDMINE_CONFIG','Env:REDMINE_MCP_STORAGE_ROOT' -ErrorAction Ignore }
    foreach ($entry in $entries) {
        if ($entry.Value) { $paths[$entry.Name] = $entry.Value }
    }
    return $paths
}
# Run the bundled validator without publishing its output or mutating the installer's environment.
function Invoke-ConfigProbe([string]$program, [string]$arguments, [string]$directory, [bool]$python, [bool]$readPath) {
    $info = [Diagnostics.ProcessStartInfo]::new($program, $arguments)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WorkingDirectory = $directory
    $info.RedirectStandardError = $true
    $info.RedirectStandardOutput = $true
    if ($readPath) { $info.StandardOutputEncoding = [Text.Encoding]::UTF8 }
    if ($python) { $info.EnvironmentVariables['PYTHONUTF8'] = '1' }
    $child = [Diagnostics.Process]::Start($info)
    try {
        $errors = $child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if ($readPath) {
            $path = $child.StandardOutput.ReadLine()
            $extra = $child.StandardOutput.ReadLine()
        }
        # Drain both pipes even on malformed or noisy validator output.
        $child.StandardOutput.BaseStream.CopyTo([IO.Stream]::Null)
        $errors.GetAwaiter().GetResult() | Out-Null
        $child.WaitForExit()
        if ($child.ExitCode -ne 0) { throw 'Configuration probe failed.' }
        if ($readPath) {
            if (-not $path -or $null -ne $extra -or -not [IO.Path]::IsPathRooted($path)) { throw 'Invalid configuration path.' }
            return $path
        }
    } finally { $child.Dispose() }
}
function Resolve-ServiceConfig($item, [bool]$legacyCombined = $false) {
    if ($env:REDMINE_CONFIG) {
        $config = $env:REDMINE_CONFIG.Trim()
        if ($config -eq '~' -or $config.StartsWith('~/') -or $config.StartsWith('~\')) { $config = Join-Path $env:USERPROFILE $config.Substring(1).TrimStart('\','/') }
        if (-not [IO.Path]::IsPathRooted($config)) { throw 'REDMINE_CONFIG must be absolute for service installation.' }
    } else {
        if ($item.engine -eq 'node' -or $legacyCombined) {
            $roaming = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData/Roaming' }
            $config = Join-Path $roaming 'redmine-mcp/config.toml'
            $legacyConfig = if ($item.engine -eq 'node') { Join-Path $serviceRoot 'redmine-mcp/config.toml' } else { Join-Path (Join-Path $serviceRoot $item.deployment) '.venv/Lib/config.toml' }
            if (Test-Path -LiteralPath $legacyConfig -PathType Leaf) { $config = $legacyConfig }
        } else {
            $dir = Join-Path $serviceRoot $item.deployment
            $python = Join-Path $dir '.venv/Scripts/python.exe'
            $arguments = '"{0}" --print-path' -f (Join-Path $PSScriptRoot 'validate-service-config.py')
            try { $config = Invoke-ConfigProbe $python $arguments $dir $true $true }
            catch { throw 'Cannot determine the Python deployment configuration path.' }
        }
    }
    return [IO.Path]::GetFullPath($config)
}
function Get-ServiceEnvironment([bool]$legacyCombined = $false, [bool]$forceProvider = $false) {
    $environment = [Environment]::GetEnvironmentVariables('Process')
    $keys = $environment.psbase.Keys
    $provider = $null
    # Env: and the native dictionary need not enumerate culture-equivalent names
    # in the same order. Preserve the old spelling and first match, including
    # Unicode names that compare equal to printable ASCII names.
    if ($forceProvider -or $keys -match '[^\x20-\x7e]') {
        $entries = @(Get-ChildItem Env:)
        $provider = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::InvariantCultureIgnoreCase)
        $keys = foreach ($entry in $entries) {
            # Where-Object Name -eq historically picked the first culture-equivalent spelling.
            if (-not $provider.psbase.ContainsKey($entry.Name)) { $provider.psbase.Add($entry.Name, $entry) }
            $entry.Name
        }
    }
    $included = @('APPDATA','LOCALAPPDATA','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','XDG_CONFIG_HOME')
    if (-not $legacyCombined) { $included += @('PYTHONPATH','PYTHONHOME','NODE_OPTIONS','NODE_PATH','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','CURL_CA_BUNDLE','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY') }
    $names = if ($null -eq $provider) {
        # PowerShell wildcards follow the current culture. Preserve that behavior
        # for REDMINE_* and invariant equality for the fixed printable ASCII names.
        @($keys -like 'REDMINE_*') -ne $tokenName
        $pattern = '^(?:' + ($included -join '|') + ')$'
        $regex = [regex]::new($pattern, [Text.RegularExpressions.RegexOptions]'IgnoreCase, CultureInvariant')
        $keys -match $regex
    } else {
        foreach ($name in $keys) {
            if (($name -like 'REDMINE_*' -and $name -ne $tokenName) -or $name -in $included) { $name }
        }
    }
    $names = @($names | Sort-Object -Unique)
    $selected = [ordered]@{}
    foreach ($name in $names) {
        $selected[$name] = if ($null -ne $provider) { [string]$provider[$name].Value }
                           else { [string]$environment[$name] }
    }
    return [pscustomobject]@{ Selected=$selected; Provider=$provider }
}
function Protect-ServiceEnvironment($environment = (Get-ServiceEnvironment).Selected) {
    # Agents launched from PowerShell 7 can pass its module path to Windows PowerShell 5.1.
    Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
    # Windows ConvertFrom-SecureString uses current-user DPAPI, never plaintext secrets.
    ConvertFrom-SecureString (ConvertTo-SecureString ($environment | ConvertTo-Json -Compress) -AsPlainText -Force)
}
function Enter-ServiceEnvironment([string]$encrypted) {
    Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
    $secure = ConvertTo-SecureString $encrypted
    $credential = [pscredential]::new('snapshot', $secure)
    $values = $credential.GetNetworkCredential().Password | ConvertFrom-Json
    $previous = @{}
    $savedNames = @($values.PSObject.Properties.Name)
    $snapshot = Get-ServiceEnvironment $false ([bool]($savedNames -match '[^\x20-\x7e]'))
    $environment = $snapshot.Selected
    $names = @(@($environment.psbase.Keys) + $savedNames | Sort-Object -Unique)
    foreach ($name in $names) {
        if ($name -eq $tokenName -or ($name -notlike 'REDMINE_*' -and $name -notin @('APPDATA','LOCALAPPDATA','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','XDG_CONFIG_HOME','PYTHONPATH','PYTHONHOME','NODE_OPTIONS','NODE_PATH','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','CURL_CA_BUNDLE','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY'))) { throw 'Invalid service environment snapshot.' }
        $previous[$name] = if ($null -ne $snapshot.Provider) { $snapshot.Provider[$name] }
                           elseif ($environment.Contains($name)) { [pscustomobject]@{Value=$environment[$name]} }
                           else { $null }
    }
    try {
        foreach ($name in $names) {
            $entry = $values.PSObject.Properties[$name]
            if ($null -eq $entry) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
            else { Restore-ProcessEnvironmentVariable $name ([pscustomobject]@{Value=[string]$entry.Value}) }
        }
    } catch { Exit-ServiceEnvironment $previous; throw }
    return $previous
}
function Exit-ServiceEnvironment($previous) {
    foreach ($name in $previous.Keys) { Restore-ProcessEnvironmentVariable $name $previous[$name] }
}
function Context-Fingerprint([string]$salt, $item, [bool]$identityOnly = $false, [bool]$legacyCombined = $false,
    $environment = $null, $config = $null) {
    $values = [ordered]@{ token = $token; node = $node }
    if ($null -eq $environment) { $environment = (Get-ServiceEnvironment $legacyCombined).Selected }
    foreach ($name in $environment.psbase.Keys) {
        $values[$name] = if ($item.contextVersion -eq 2) { [string]$environment[$name] } else { [Environment]::GetEnvironmentVariable($name, 'Process') }
    }
    if ($null -eq $config) { $config = Resolve-ServiceConfig $item $legacyCombined }
    $values['configPath'] = $config
    if (-not $identityOnly -and (Test-Path -LiteralPath $config -PathType Leaf)) { $values['configBytes'] = [Convert]::ToBase64String([IO.File]::ReadAllBytes($config)) }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $bytes = [Text.Encoding]::UTF8.GetBytes($salt + ($values | ConvertTo-Json -Compress)); return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
}
function New-LaunchContext($item, [string]$salt) {
    # Share inputs only while assembling a single manifest. Validation and rollback take fresh readings.
    $snapshot = Get-ServiceEnvironment
    $environment = $snapshot.Selected
    $config = Resolve-ServiceConfig $item
    return @{
        servicePaths = (Get-ServicePaths $snapshot)
        contextHash = (Context-Fingerprint $salt $item $false $false $environment $config)
        envHash = (Context-Fingerprint $salt $item $true $false $environment $config)
        environmentSnapshot = (Protect-ServiceEnvironment $environment)
    }
}
function Get-PortListeners([int]$port) {
    $lines = @(& (Join-Path $env:SystemRoot 'System32/netstat.exe') -ano)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot verify service port ownership.' }
    return $lines -match ('^\s*TCP\s+\S+:' + $port + '\s+\S+\s+LISTENING\s+\d+\s*$')
}
function Listener-Owned([int]$port, [int]$pidValue, $listeners = @(Get-PortListeners $port)) {
    $loopback = '^\s*TCP\s+127\.0\.0\.1:' + $port + '\s'
    $expectedPid = '\s' + $pidValue + '\s*$'
    $matched = $false
    foreach ($listener in $listeners) {
        if ($listener -notmatch $loopback) { continue }
        if ($matched -or $listener -notmatch $expectedPid) { return $false }
        $matched = $true
    }
    return $matched
}
function Get-ProbeTimeoutSeconds([datetime]$deadline) {
    return [int][Math]::Min(5.0, [Math]::Floor(($deadline - [datetime]::UtcNow).TotalSeconds))
}
function Test-Authorized([int]$port, [int]$pidValue, [ref]$startupPending, [ref]$upstreamUnavailable, [datetime]$deadline = [datetime]::MaxValue) {
    $listeners = @(Get-PortListeners $port)
    if (-not (Listener-Owned $port $pidValue $listeners)) {
        if ($startupPending) { $startupPending.Value = $listeners.Count -eq 0 }
        return $false
    }
    $body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"installer-health","version":"1"}}}'
    $uri = [uri]"http://127.0.0.1:$port/mcp"
    $timeout = Get-ProbeTimeoutSeconds $deadline
    if ($timeout -lt 1) { if ($startupPending) { $startupPending.Value = $true }; return $false }
    $webOptions = @{ UseBasicParsing=$true; TimeoutSec=$timeout; MaximumRedirection=0 }
    if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey('NoProxy')) { $webOptions['NoProxy'] = $true }
    elseif ([Net.WebRequest]::DefaultWebProxy -and -not [Net.WebRequest]::DefaultWebProxy.IsBypassed($uri)) { return $false }
    try {
        $response = Invoke-WebRequest -Uri $uri -Method Post -Headers @{ Authorization="Bearer $token"; Accept='application/json, text/event-stream' } -ContentType 'application/json' -Body $body @webOptions
        if ($response.StatusCode -ne 200) { return $false }
        $session = $response.Headers['mcp-session-id']
        if ($session -and (Listener-Owned $port $pidValue)) {
            $webOptions.TimeoutSec = Get-ProbeTimeoutSeconds $deadline
            if ($webOptions.TimeoutSec -ge 1) {
                try { $null = Invoke-WebRequest -Uri $uri -Method Delete -Headers @{ Authorization="Bearer $token"; 'mcp-session-id'=[string]$session } @webOptions } catch {}
            }
        }
        $payload = $response.Content
        if ($payload -match '(?m)^data:\s*(.+)\s*$') { $payload = $Matches[1] }
        if (-not $payload.TrimStart().StartsWith('{')) { return $false }
        $result = $payload | ConvertFrom-Json
        $info = $result.result.serverInfo
        return $result.jsonrpc -is [string] -and $result.jsonrpc -ceq '2.0' -and
            ($result.id -is [int] -or $result.id -is [long]) -and $result.id -eq 1 -and $null -eq $result.error -and
            $result.result.protocolVersion -is [string] -and $result.result.protocolVersion -cmatch '^\d{4}-\d{2}-\d{2}$' -and
            $result.result.capabilities -is [pscustomobject] -and
            $info.name -is [string] -and -not [string]::IsNullOrWhiteSpace($info.name) -and
            $info.version -is [string] -and -not [string]::IsNullOrWhiteSpace($info.version) -and (Listener-Owned $port $pidValue)
    } catch {
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -in @(502,503)) {
            if ($startupPending) { $startupPending.Value = $true }
            if ($upstreamUnavailable) { $upstreamUnavailable.Value = $true }
        } elseif ($startupPending -and -not $_.Exception.Response) {
            # PowerShell 5.1 uses WebException.Timeout; PowerShell 7 uses TaskCanceledException.
            for ($cause = $_.Exception; $cause; $cause = $cause.InnerException) {
                if ($cause -is [TimeoutException] -or $cause -is [Threading.Tasks.TaskCanceledException] -or
                    ($cause -is [Net.WebException] -and $cause.Status -eq [Net.WebExceptionStatus]::Timeout)) {
                    $startupPending.Value = Listener-Owned $port $pidValue
                    break
                }
            }
        }
        return $false
    }
}
if ($Restart -and -not $old) { throw 'Install the local service once before using -Restart.' }
if ($Restart -and $UseNode) { throw '-Restart uses the installed engine; omit -UseNode.' }
if (-not $Doctor -and $old -and -not $old.contextSalt -and -not $Restart) { throw 'Legacy deployment has no saved context; first restart the installed service to adopt its current environment.' }
$oldConfigChanged = [bool]$old
if (-not $Doctor -and -not $AdoptEnvironment -and $old -and $old.contextSalt) {
    if ($old.contextSalt -cnotmatch '\A[a-f0-9]{32}\z' -or $old.contextHash -cnotmatch '\A[a-f0-9]{64}\z') { throw 'Invalid service context fingerprint.' }
    $legacyFingerprint = -not [bool]$old.envHash
    $priorEnvironment = (Get-ServiceEnvironment $legacyFingerprint).Selected
    $priorConfig = Resolve-ServiceConfig $old $legacyFingerprint
    $oldConfigChanged = (Context-Fingerprint $old.contextSalt $old $false $legacyFingerprint $priorEnvironment $priorConfig) -cne $old.contextHash
    if ($old.envHash) {
        if ($old.envHash -cnotmatch '\A[a-f0-9]{64}\z' -or (Context-Fingerprint $old.contextSalt $old $true $false $priorEnvironment $priorConfig) -cne $old.envHash) { throw 'Service environment, configuration source or effective token changed; refusing to stop the existing deployment.' }
        if ($oldConfigChanged -and -not $Restart) { throw 'Configuration changed since the service started; restart the existing deployment before upgrading.' }
    } elseif ($oldConfigChanged) { throw 'Previous combined context fingerprint cannot be verified. Restore the running configuration and restart once to adopt the new format.' }
    if (-not $old.envHash -and (Resolve-ServiceConfig $old $true) -ine (Resolve-ServiceConfig $old)) { throw 'Previous combined fingerprint used a different configuration source; verify the running configuration before migrating.' }
}
if (-not $Doctor -and $old) {
    if (-not $old.port) { $old | Add-Member -NotePropertyName port -NotePropertyValue 18765 }
    if ($old.port -and ($Restart -or -not $PSBoundParameters.ContainsKey('Port'))) { $Port = [int]$old.port }
}
$reuseDeployment = $Restart -or $Doctor
$engine = if (-not $reuseDeployment) { 'node' } elseif ($old.engine) { $old.engine } else { 'python' }
$id = if ($reuseDeployment) { $old.deployment } else { [Guid]::NewGuid().ToString('N') }
$deployment = Join-Path $serviceRoot $id
function Validate-Runtime($item) {
    $dir = Join-Path $serviceRoot $item.deployment
    if ($item.engine -eq 'node') { $entry = Join-Path $dir 'dist/cli.js' } else { $entry = Join-Path $dir 'local-service.mjs'; if (-not (Test-Path -LiteralPath (Join-Path $dir '.venv/Scripts/python.exe') -PathType Leaf)) { throw 'Python runtime is incomplete.' } }
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Service runtime is incomplete.' }
}
function Validate-Storage($item) {
    if ($item.engine -ne 'node') { return }
    $dir = Join-Path $serviceRoot $item.deployment
    $storage = if ($env:REDMINE_MCP_STORAGE_ROOT) { $env:REDMINE_MCP_STORAGE_ROOT } else { Join-Path $env:LOCALAPPDATA 'redmine-mcp/attachments' }
    & $node (Join-Path $dir 'dist/storage-preflight.js') $storage
    if ($LASTEXITCODE -ne 0) { throw 'Attachment storage is incompatible; existing data and permissions were preserved.' }
}
function Validate-Configuration($item) {
    $dir = Join-Path $serviceRoot $item.deployment
    $isPython = $item.engine -ne 'node'
    if ($isPython) {
        $program = Join-Path $dir '.venv/Scripts/python.exe'
        $arguments = '"{0}"' -f (Join-Path $PSScriptRoot 'validate-service-config.py')
    } else {
        $program = $node
        $arguments = '"{0}" "{1}"' -f (Join-Path $PSScriptRoot 'validate-service-config.mjs'), (Join-Path $dir 'dist/config.js')
    }
    try { Invoke-ConfigProbe $program $arguments $dir $isPython $false }
    catch { throw 'Configuration validation failed; existing service was not stopped.' }
}
function Find-OwnedProcess($item) {
    $p = Get-Process -Id ([int]$item.pid) -ErrorAction SilentlyContinue
    if (-not $p) { return }
    $expected = if ($item.image) { $item.image } else { $node }
    if ($p.Path -ne $expected -or [string]$p.StartTime.ToUniversalTime().Ticks -ne [string]$item.startedAt) { throw 'Active PID identity does not match manifest.' }
    return $p
}
if ($AdoptEnvironment) {
    if (-not $old) { throw 'Install the local service before adopting an environment.' }
    if (Find-OwnedProcess $old) { throw 'Environment adoption requires the recorded service to be stopped.' }
    if (@(Get-PortListeners $Port).Count) { throw 'Environment adoption requires an unused service port.' }
}
function Stop-Owned($item) {
    $p = Find-OwnedProcess $item
    if (-not $p) { return $false }
    $oldPort = if ($item.port) { [int]$item.port } else { 18765 }
    if (-not (Test-Authorized $oldPort $p.Id)) { throw 'Previous service identity or authenticated health could not be verified; refusing to stop it.' }
    Stop-Process -InputObject $p
    if (-not $p.WaitForExit(5000)) { throw 'Previous service did not stop.' }
    return $true
}
function Start-ServiceDeployment($item, [ref]$processRef) {
    Validate-Runtime $item
    $dir = Join-Path $serviceRoot $item.deployment
    $out = Join-Path $dir 'service.log'; $err = Join-Path $dir 'service.err.log'
    $args = if ($item.engine -eq 'node') { '"{0}" serve --port {1}' -f (Join-Path $dir 'dist/cli.js'), $Port } else { '"{0}" "{1}" {2}' -f (Join-Path $dir 'local-service.mjs'), (Join-Path $dir '.venv/Scripts/python.exe'), $Port }
    $overrides = Get-LaunchOverrides $tokenName
    $previousRoot = $overrides.Root
    $previousToken = $overrides.Token
    $useDefaultStorage = $item.engine -eq 'node' -and ($null -eq $previousRoot -or -not $previousRoot.Value)
    $p = $null
    try {
        try {
            if ($useDefaultStorage) {
                [Environment]::SetEnvironmentVariable('REDMINE_MCP_STORAGE_ROOT', (Join-Path $env:LOCALAPPDATA 'redmine-mcp/attachments'), 'Process')
            }
            [Environment]::SetEnvironmentVariable($tokenName, $token, 'Process')
            $p = Start-Process -FilePath $node -WindowStyle Hidden -PassThru -WorkingDirectory $dir -ArgumentList $args -RedirectStandardOutput $out -RedirectStandardError $err
        } finally {
            try { Restore-ProcessEnvironmentVariable $tokenName $previousToken }
            finally { if ($useDefaultStorage) { Restore-ProcessEnvironmentVariable 'REDMINE_MCP_STORAGE_ROOT' $previousRoot } }
        }
        $deadline = [datetime]::UtcNow.AddSeconds(100)
        $listening = $false
        while ([datetime]::UtcNow -lt $deadline) {
            $p.Refresh(); if ($p.HasExited) { throw "Service exited; see $err" }
            if (-not $listening) {
                $listening = Select-String -LiteralPath $out -SimpleMatch "Redmine MCP Node.js listening at http://127.0.0.1:$Port/mcp" -Quiet -ErrorAction SilentlyContinue
            }
            if ($listening) {
                $startupPending = $false
                if (Test-Authorized $Port $p.Id ([ref]$startupPending) $null $deadline) {
                    if ([datetime]::UtcNow -ge $deadline) { break }
                    $salt = [Guid]::NewGuid().ToString('N')
                    if ($processRef) { $processRef.Value = $p }
                    $context = New-LaunchContext $item $salt
                    return @{ deployment=$item.deployment; engine=$item.engine; pid=$p.Id; startedAt=[string]$p.StartTime.ToUniversalTime().Ticks; image=$node; port=$Port; contextSalt=$salt; contextHash=$context.contextHash; envHash=$context.envHash; servicePaths=$context.servicePaths; contextVersion=$item.contextVersion; environmentSnapshot=$context.environmentSnapshot }
                }
                if (-not $startupPending) { throw 'Service authenticated startup could not be verified.' }
            }
            Start-Sleep -Milliseconds 200
        }
        throw "Service startup timed out; see $err"
    } catch {
        if ($p) {
            Stop-Process -InputObject $p -ErrorAction SilentlyContinue
            $null = $p.WaitForExit(5000)
        }
        throw
    }
}
function Save-State($item) {
    $temp = Join-Path $serviceRoot ('.active-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $backup = $temp + '.bak'
    try { $item | ConvertTo-Json | Set-Content -LiteralPath $temp -Encoding UTF8; if (Test-Path -LiteralPath $statePath) { [IO.File]::Replace($temp, $statePath, $backup) } else { [IO.File]::Move($temp, $statePath) } } finally { Remove-Item -LiteralPath $temp, $backup -Force -ErrorAction SilentlyContinue }
}
function Assert-DoctorContext($item) {
    try {
        $environment = (Get-ServiceEnvironment).Selected
        $identity = Context-Fingerprint $item.contextSalt $item $true $false $environment
    } catch { throw 'ENVIRONMENT_CHANGED' }
    if ($identity -cne $item.envHash -or [string](Get-UserToken) -cne [string]$token) { throw 'ENVIRONMENT_CHANGED' }
    try { $context = Context-Fingerprint $item.contextSalt $item $false $false $environment } catch { throw 'CONFIGURATION_CHANGED' }
    if ($context -cne $item.contextHash) { throw 'CONFIGURATION_CHANGED' }
}
function Get-DoctorListeners {
    try { $listeners = @(Get-PortListeners $Port) } catch { throw 'PORT_CHECK_FAILED' }
    return $listeners
}
function Test-DoctorHealth($process, [int]$attempts) {
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
        $listeners = @(Get-DoctorListeners)
        if (-not (Listener-Owned $Port $process.Id $listeners)) {
            if ($listeners.Count) { throw 'PORT_OCCUPIED' }
            return $false
        }
        $upstreamUnavailable = $false
        if (Test-Authorized $Port $process.Id $null ([ref]$upstreamUnavailable)) { return $true }
        if (-not $upstreamUnavailable) { throw 'AUTHENTICATED_PROBE_FAILED' }
        if ($attempt -lt $attempts) { Start-Sleep -Milliseconds 1000 }
    }
    return $false
}
function Invoke-ServiceDoctor($item) {
    try { $process = Find-OwnedProcess $item } catch { throw 'PID_IDENTITY_MISMATCH' }
    if ($process) {
        if (Test-DoctorHealth $process 3) { Write-Output 'HEALTHY'; return }
    } elseif (@(Get-DoctorListeners).Count) { throw 'PORT_OCCUPIED' }
    if (-not $item.envHash -or -not $item.contextSalt -or -not $item.engine -or -not $item.image) { throw 'LEGACY_MANIFEST' }
    if ($item.contextSalt -cnotmatch '\A[a-f0-9]{32}\z' -or $item.contextHash -cnotmatch '\A[a-f0-9]{64}\z' -or $item.envHash -cnotmatch '\A[a-f0-9]{64}\z') { throw 'INVALID_MANIFEST' }
    if (-not [IO.Path]::IsPathRooted($node) -or -not (Test-Path -LiteralPath $node -PathType Leaf)) { throw 'RUNTIME_UNAVAILABLE' }

    $restoredPaths = @()
    $previousEnvironment = $null
    $launched = $null
    try {
        if ($item.environmentSnapshot) {
            try { $previousEnvironment = Enter-ServiceEnvironment $item.environmentSnapshot } catch { throw 'ENVIRONMENT_CHANGED' }
        }
        # The caller may not inherit explicit paths set by the installation shell.
        $savedPaths = if ($item.servicePaths) { $item.servicePaths } else { $item.recoveryPaths }
        foreach ($path in $savedPaths.PSObject.Properties) {
            if ($path.Name -in @('REDMINE_CONFIG','REDMINE_MCP_STORAGE_ROOT') -and $path.Value -and $null -eq (Get-ProcessEnvironmentEntry $path.Name)) {
                [Environment]::SetEnvironmentVariable($path.Name, [string]$path.Value, 'Process')
                $restoredPaths += $path.Name
            }
        }
        try { Validate-Runtime $item } catch { throw 'RUNTIME_UNAVAILABLE' }
        Assert-DoctorContext $item
        try { Assert-NodeVersion } catch { throw 'RUNTIME_UNAVAILABLE' }
        try { Validate-Configuration $item } catch { throw 'CONFIGURATION_INVALID' }
        try { Validate-Storage $item *> $null } catch { throw 'STORAGE_UNAVAILABLE' }
        Assert-DoctorContext $item
        if ($process) {
            try { $process = Find-OwnedProcess $item } catch { throw 'PID_IDENTITY_MISMATCH' }
            if ($process) {
                if (Test-DoctorHealth $process 1) { Write-Output 'HEALTHY'; return }
                Assert-DoctorContext $item
                try { Stop-Process -InputObject $process; if (-not $process.WaitForExit(5000)) { throw 'STOP_FAILED' } } catch { throw 'STOP_FAILED' }
            }
        }
        if (@(Get-DoctorListeners).Count) { throw 'PORT_OCCUPIED' }
        try { $recovered = Start-ServiceDeployment $item ([ref]$launched) } catch { throw 'STARTUP_FAILED' }
        Assert-DoctorContext $item
        try { Save-State $recovered } catch { throw 'MANIFEST_UPDATE_FAILED' }
        Write-Output 'RECOVERED'
    } catch {
        if ($launched -and -not $launched.HasExited) { $launched.Kill() }
        throw
    } finally {
        foreach ($name in $restoredPaths) { Restore-ProcessEnvironmentVariable $name $null }
        if ($null -ne $previousEnvironment) { Exit-ServiceEnvironment $previousEnvironment }
    }
}
function Install-DoctorHelper {
    $doctorRoot = Join-Path $serviceRoot 'doctor'
    $null = New-Item -ItemType Directory -Path $doctorRoot -Force
    $helpers = @('validate-service-config.mjs','token-inheritance.ps1','install-local-service.ps1','doctor.ps1')
    if ($engine -eq 'python') { $helpers += 'validate-service-config.py' }
    foreach ($name in $helpers) {
        $source = Join-Path $PSScriptRoot $name
        $target = Join-Path $doctorRoot $name
        if ($source -ine $target) {
            $temp = $target + '.tmp'
            $backup = $target + '.bak'
            try {
                [IO.File]::Copy($source, $temp, $true)
                if ([IO.File]::Exists($target)) { [IO.File]::Replace($temp, $target, $backup) } else { [IO.File]::Move($temp, $target) }
            } finally { Remove-Item -LiteralPath $temp, $backup -ErrorAction SilentlyContinue }
        }
    }
}
. (Join-Path $PSScriptRoot 'token-inheritance.ps1')
if ($Doctor) {
    $health = Invoke-ServiceDoctor $old
    Write-Output $health
    if ($health -in @('HEALTHY','RECOVERED') -and [string](Get-UserToken) -ceq $token) {
        Repair-RedmineTokenInheritance $token
    }
    return
}
if (-not $Restart) {
    $null = New-Item -ItemType Directory -Path $deployment -Force
    $source = Join-Path $PSScriptRoot '../redmine-mcp-node'
    foreach ($name in 'package.json','package-lock.json','tsconfig.json','src') { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $deployment -Recurse }
    Push-Location $deployment
    try {
        & npm.cmd ci --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
        & npm.cmd run build; if ($LASTEXITCODE -ne 0) { throw 'Node build failed.' }
        & npm.cmd prune --omit=dev --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw 'npm prune failed.' }
    } finally { Pop-Location }
}
$item = @{ deployment=$id; engine=$engine; contextVersion=2 }
Validate-Runtime $item
Validate-Storage $item
if ($old) {
    if (-not $old.engine) { $old | Add-Member -NotePropertyName engine -NotePropertyValue 'python' }
    if (-not $Restart) { Validate-Runtime $old }
}
$stopped = $false; $started = $null; $persisted = $false
try {
    $currentUserToken = Get-UserToken
    if ([string]$currentUserToken -cne [string]$originalUserToken) { throw 'User service token changed; refusing to stop the existing deployment.' }
    if (-not $AdoptEnvironment -and $old -and $old.contextSalt -and $old.envHash -and (Context-Fingerprint $old.contextSalt $old $true) -cne $old.envHash) { throw 'Service environment changed while preparing the deployment.' }
    if (-not $AdoptEnvironment -and $old -and $old.contextSalt -and -not $old.envHash -and (Context-Fingerprint $old.contextSalt $old $false $true) -cne $old.contextHash) { throw 'Previous combined context fingerprint cannot be verified.' }
    if (-not $AdoptEnvironment -and $old -and $old.contextSalt) {
        $oldConfigChanged = (Context-Fingerprint $old.contextSalt $old $false (-not [bool]$old.envHash)) -cne $old.contextHash
        if ($oldConfigChanged -and -not $Restart) { throw 'Configuration changed during staging; restart the existing deployment before upgrading.' }
    }
    $rollbackSalt = [Guid]::NewGuid().ToString('N')
    $rollbackHash = if ($old) { Context-Fingerprint $rollbackSalt $old } else { $null }
    $candidateSalt = [Guid]::NewGuid().ToString('N')
    $candidateHash = Context-Fingerprint $candidateSalt $item
    Validate-Configuration $item
    if ((Context-Fingerprint $candidateSalt $item) -cne $candidateHash) { throw 'Configuration changed during validation; existing service was not stopped.' }
    if ($old -and (Context-Fingerprint $rollbackSalt $old) -cne $rollbackHash) { throw 'Previous service configuration changed during validation; existing service was not stopped.' }
    if ($old -and -not $Restart -and (Resolve-ServiceConfig $old) -ine (Resolve-ServiceConfig $item)) { throw 'Configuration source differs between deployments; explicit migration is required before upgrading. Existing service was not stopped.' }
    if (-not $AdoptEnvironment -and $old -and $old.contextSalt) {
        $oldConfigChanged = (Context-Fingerprint $old.contextSalt $old $false (-not [bool]$old.envHash)) -cne $old.contextHash
        if ($oldConfigChanged -and (-not $Restart -or -not $old.envHash)) { throw 'Previous configuration changed during validation; existing service was not stopped.' }
    }
    if ($old) { $stopped = Stop-Owned $old }
    if ($Restart -and -not $stopped -and @(Get-PortListeners $Port).Count) { throw 'Service port is occupied by an unrecorded listener.' }
    $started = Start-ServiceDeployment $item
    if ((Context-Fingerprint $candidateSalt $item) -cne $candidateHash -or [string](Get-UserToken) -cne [string]$originalUserToken) { throw 'Service environment changed during startup.' }
    if ($persistToken) { [Environment]::SetEnvironmentVariable($tokenName, $token, 'User'); $persisted = $true }
    Save-State $started
    Write-Output "Redmine MCP started (PID $($started.pid)). Logs: $deployment"
} catch {
    $failure = $_
    if ($started) { $null = Stop-Owned $started }
    if ($stopped) { try { if ($oldConfigChanged) { throw 'The previous running configuration was changed and is unavailable; the file was preserved and the previous service was not restored.' }; $expectedUserToken = if ($persisted) { $token } else { $originalUserToken }; if ((Context-Fingerprint $rollbackSalt $old) -cne $rollbackHash -or [string](Get-UserToken) -cne [string]$expectedUserToken) { throw 'Prior environment changed; automatic rollback is unsafe.' }; if ($old.port) { $Port = [int]$old.port }; $restored = Start-ServiceDeployment $old; Save-State $restored; Write-Warning 'Previous deployment restored.' } catch { throw "Startup failed and rollback failed: $failure; $_" } }
    throw $failure
}
try { Install-DoctorHelper }
catch { throw 'The service is running, but installing the doctor helper failed.' }
} finally { $installLock.Dispose() }
# Persisting a new user variable already sends the Windows notification.
if (-not $persistToken -and [string](Get-UserToken) -ceq $token) {
    $notice = Repair-RedmineTokenInheritance $token
    if ($notice -eq 'ENV_REFRESH_SENT') { Write-Warning 'ENV_REFRESH_SENT. Claude Code: reconnect via /mcp. Codex and other hosts: fully exit and reopen from Start.' }
    if ($notice -eq 'ENV_REFRESH_FAILED') { Write-Warning 'ENV_REFRESH_FAILED. Save work and sign out and back in.' }
    if ($notice -eq 'TOKEN_OVERRIDE') { Write-Warning 'TOKEN_OVERRIDE. Check the host token override. No changes made to it.' }
}
