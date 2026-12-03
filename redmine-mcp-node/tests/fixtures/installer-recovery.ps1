param([string]$Installer)
$ErrorActionPreference = 'Stop'
. (& (Join-Path $PSScriptRoot 'installer-functions.ps1') $Installer @(
    'Get-ProcessEnvironmentEntry','Restore-ProcessEnvironmentVariable','Get-ServiceEnvironment',
    'Protect-ServiceEnvironment','Enter-ServiceEnvironment','Exit-ServiceEnvironment',
    'Get-ServicePaths','Get-LaunchOverrides','Context-Fingerprint','New-LaunchContext','Listener-Owned','Assert-DoctorContext','Invoke-ServiceDoctor'
))
$env:REDMINE_TEST_SECRET = 'private-test-value'
Restore-ProcessEnvironmentVariable 'REDMINE_TEST_EMPTY' ([pscustomobject]@{Value=''})
$tokenName = 'REDMINE_MCP_LOCAL_TOKEN'
$env:HOME = 'installed-home'
$saved = Protect-ServiceEnvironment
if ($saved -match 'private-test-value|installed-home') { throw 'Snapshot leaked plaintext' }
$env:HOME = 'other-shell'
$env:REDMINE_TEST_EXTRA = 'caller-only'
$previous = Enter-ServiceEnvironment $saved
try {
    $empty = Get-ProcessEnvironmentEntry 'REDMINE_TEST_EMPTY'
    if ($null -eq $empty -or $empty.Value -cne '') { throw 'Present empty variable not restored' }
    if ($env:HOME -cne 'installed-home') { throw 'HOME not restored' }
    if (Test-Path Env:REDMINE_TEST_EXTRA) { throw 'Caller-only variable survived' }
} finally { Exit-ServiceEnvironment $previous }
if ($env:HOME -cne 'other-shell' -or $env:REDMINE_TEST_EXTRA -cne 'caller-only') { throw 'Caller environment not restored' }
$failed = $false
try { Enter-ServiceEnvironment 'invalid ciphertext' } catch { $failed = $true }
if (-not $failed -or $env:HOME -cne 'other-shell') { throw 'Corrupt snapshot mutated environment' }
Write-Output 'PASS: encrypted snapshot, cross-shell restoration, caller cleanup, corrupt snapshot'
# Exercise the real doctor orchestration and fingerprint functions without touching the installed service.
$tokenName = 'REDMINE_MCP_LOCAL_TOKEN'; $token = 'test-token-only'; $node = (Get-Command node.exe).Source
$script:configPath = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N') + '.toml')
Set-Content $script:configPath 'original configuration'
function Resolve-ServiceConfig { return $script:configPath }
function Get-UserToken { return $script:testToken }
function Find-OwnedProcess { return $null }
function Get-DoctorListeners { return @() }
function Validate-Runtime {}
function Assert-NodeVersion {}
function Validate-Configuration {}
function Validate-Storage {}
function Start-ServiceDeployment { $script:starts++; return @{ recovered = $true } }
function Save-State { $script:saved = $true }
$script:testToken = $token; $script:starts = 0; $script:saved = $false; $Port = 18765
$env:HOME = 'installation shell'
$item = [pscustomobject]@{ contextVersion=2; engine='python'; image=$node; contextSalt=('a'*32); envHash=''; contextHash=''; environmentSnapshot=(Protect-ServiceEnvironment) }
$item.envHash = Context-Fingerprint $item.contextSalt $item $true
$item.contextHash = Context-Fingerprint $item.contextSalt $item
$env:HOME = 'different shell'
if ((Invoke-ServiceDoctor $item) -ne 'RECOVERED' -or $script:starts -ne 1 -or -not $script:saved) { throw 'Doctor failed cross-shell recovery' }
if ($env:HOME -ne 'different shell') { throw 'Doctor leaked restored environment' }
Set-Content $script:configPath 'changed configuration'
$failure = ''
try { Invoke-ServiceDoctor $item } catch { $failure = $_.Exception.Message }
if ($failure -ne 'CONFIGURATION_CHANGED' -or $script:starts -ne 1) { throw 'Doctor bypassed configuration guard' }
Set-Content $script:configPath 'original configuration'
$script:testToken = 'changed token'
try { Invoke-ServiceDoctor $item } catch { $failure = $_.Exception.Message }
if ($failure -ne 'ENVIRONMENT_CHANGED' -or $script:starts -ne 1) { throw 'Doctor bypassed user token guard' }
Remove-Item $script:configPath
Write-Output 'PASS: doctor cross-shell recovery, config guard, token guard, environment cleanup'

# Ownership requires exactly one IPv4 loopback listener, including when the foreign PID appears first.
$ownListener = ' TCP  127.0.0.1:18765  0.0.0.0:0  LISTENING  1234'
$otherPid = ' TCP  127.0.0.1:18765  0.0.0.0:0  LISTENING  4321'
$otherAddress = ' TCP  0.0.0.0:18765  0.0.0.0:0  LISTENING  1234'
if (-not (Listener-Owned 18765 1234 @($otherAddress,$ownListener)) -or
    (Listener-Owned 18765 1234 @($ownListener,$otherPid)) -or
    (Listener-Owned 18765 1234 @($otherPid,$ownListener)) -or
    (Listener-Owned 18765 1234 @($ownListener,$ownListener)) -or
    (Listener-Owned 18765 1234 @($otherAddress))) { throw 'Listener ownership changed.' }

# A bulk snapshot or v2 fingerprint must not scan the process environment again for each key.
$lookup = (Get-Command Get-ProcessEnvironmentEntry).ScriptBlock
$script:singleReads = 0
function Get-ProcessEnvironmentEntry([string]$name) { $script:singleReads++; & $lookup $name }
$snap = Protect-ServiceEnvironment
$previous = Enter-ServiceEnvironment $snap
try { $null = Context-Fingerprint $item.contextSalt $item $true }
finally { Exit-ServiceEnvironment $previous }
if ($script:singleReads -ne 0) { throw "Bulk environment checks repeated $script:singleReads single-entry reads." }

# The saved hashes and encrypted environment must describe one launch snapshot.
& {
    $getEnvironment = (Get-Command Get-ServiceEnvironment).ScriptBlock
    $counts = @{ reads = 0; paths = 0 }
    function Get-ServiceEnvironment([bool]$legacyCombined = $false) {
        $counts.reads++
        & $getEnvironment $legacyCombined
    }
    function Resolve-ServiceConfig { $counts.paths++; return $script:configPath }
    $context = New-LaunchContext $item $item.contextSalt
    if ($counts.reads -ne 1 -or $counts.paths -ne 1) { throw 'Launch manifest re-read its inputs.' }
    if ($context.envHash -cne (Context-Fingerprint $item.contextSalt $item $true) -or
        $context.contextHash -cne (Context-Fingerprint $item.contextSalt $item)) { throw 'Launch manifest hashes changed.' }
    $originalPaths = Get-ServicePaths
    if ($null -eq $context.servicePaths -or $context.servicePaths.Count -ne $originalPaths.Count) { throw 'Incomplete launch paths.' }
    foreach ($key in $originalPaths.Keys) {
        if ($context.servicePaths[$key] -cne $originalPaths[$key]) { throw 'Launch path value changed.' }
    }
    $probe = [pscustomobject]@{contextVersion=2; contextSalt=$item.contextSalt; envHash=$context.envHash; contextHash=$context.contextHash}
    $counts.reads = 0
    function Get-UserToken { $token }
    Assert-DoctorContext $probe
    if ($counts.reads -ne 1) { throw 'Repeated environment enumeration inside a doctor guard.' }
    $savedValue = $env:REDMINE_TEST_SECRET
    $env:REDMINE_TEST_SECRET = 'after capture'
    $prior = Enter-ServiceEnvironment $context.environmentSnapshot
    try { if ($env:REDMINE_TEST_SECRET -cne $savedValue) { throw 'Snapshot did not capture launch values.' } }
    finally { Exit-ServiceEnvironment $prior; $env:REDMINE_TEST_SECRET = $savedValue }
}

# Preserving empty and absent launch overrides matters on Windows PowerShell.
& {
    $priorRoot = Get-ProcessEnvironmentEntry 'REDMINE_MCP_STORAGE_ROOT'
    $priorToken = Get-ProcessEnvironmentEntry $tokenName
    try {
        Restore-ProcessEnvironmentVariable 'REDMINE_MCP_STORAGE_ROOT' ([pscustomobject]@{Value=''})
        Restore-ProcessEnvironmentVariable $tokenName $null
        $pair = Get-LaunchOverrides $tokenName
        if ($null -eq $pair.Root -or $pair.Root.Value -cne '' -or $null -ne $pair.Token) { throw 'Launch override presence changed.' }
        $env:REDMINE_MCP_LOCAL_TOKEN = 'fixture'
        if ((Get-LaunchOverrides $tokenName).Token.Value -cne 'fixture') { throw 'Launch token value changed.' }
    } finally {
        Restore-ProcessEnvironmentVariable $tokenName $priorToken
        Restore-ProcessEnvironmentVariable 'REDMINE_MCP_STORAGE_ROOT' $priorRoot
    }
}

# An unrelated environment variable named Keys must not hide the dictionary's key collection.
$priorKeys = Get-ProcessEnvironmentEntry 'Keys'
try {
    $env:Keys = 'unrelated'
    $before = Context-Fingerprint $item.contextSalt $item $true
    $env:REDMINE_TEST_SECRET += '-changed'
    if ((Context-Fingerprint $item.contextSalt $item $true) -ceq $before) { throw 'Lost fingerprint inputs with an environment variable named Keys.' }
} finally { Restore-ProcessEnvironmentVariable 'Keys' $priorKeys }

# Keep existing manifest fingerprints byte-compatible with the original Env: provider.
function Get-ProviderReferenceFingerprint([int]$version, [bool]$identityOnly, [bool]$legacyCombined) {
    $values = [ordered]@{ token=$token; node=$node }
    $entries = @(Get-ChildItem Env:)
    $names = @($entries | Where-Object {
        ($_.Name -like 'REDMINE_*' -and $_.Name -ne $tokenName) -or
        $_.Name -in @('APPDATA','LOCALAPPDATA','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','XDG_CONFIG_HOME') -or
        (-not $legacyCombined -and $_.Name -in @('PYTHONPATH','PYTHONHOME','NODE_OPTIONS','NODE_PATH','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','CURL_CA_BUNDLE','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY'))
    } | ForEach-Object Name | Sort-Object -Unique)
    foreach ($name in $names) {
        $values[$name] = if ($version -eq 2) { [string]($entries | Where-Object Name -eq $name | Select-Object -First 1).Value }
                         else { [Environment]::GetEnvironmentVariable($name, 'Process') }
    }
    $values['configPath'] = $script:configPath
    if (-not $identityOnly) { $values['configBytes'] = [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:configPath)) }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($item.contextSalt + ($values | ConvertTo-Json -Compress)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
$aliases = @('REDMINE_TEST_' + [char]0xe9; 'REDMINE_TEST_e' + [char]0x301; 'REDMINE_TEST_ASCII'; 'REDMINE_TEST_AS' + [char]0xad + 'CII')
try {
    Set-Content -LiteralPath $script:configPath -Value 'fixture bytes'
    $originalCulture = [Threading.Thread]::CurrentThread.CurrentCulture
    $caseProbe = 'redmine_test_lowercase_culture'
    $previousProbe = Get-ProcessEnvironmentEntry $caseProbe
    try {
        [Environment]::SetEnvironmentVariable($caseProbe, 'fixture', 'Process')
        foreach ($culture in 'en-US','tr-TR','az-Latn-AZ') {
            [Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::GetCultureInfo($culture)
            foreach ($legacy in $true,$false) {
                $expected = Get-ProviderReferenceFingerprint 2 $true $legacy
                if ((Context-Fingerprint $item.contextSalt $item $true $legacy) -cne $expected) {
                    throw "ASCII environment changed the saved fingerprint: culture=$culture legacy=$legacy"
                }
            }
        }
    } finally {
        [Threading.Thread]::CurrentThread.CurrentCulture = $originalCulture
        Restore-ProcessEnvironmentVariable $caseProbe $previousProbe
    }
    foreach ($reverse in $false,$true) {
        if ($reverse) { [Array]::Reverse($aliases) }
        for ($n=0; $n -lt $aliases.Length; $n++) { [Environment]::SetEnvironmentVariable($aliases[$n], "fixture-$n", 'Process') }
        foreach ($version in 1,2) {
            $item.contextVersion = $version
            foreach ($identity in $true,$false) {
                foreach ($legacy in $true,$false) {
                    $expected = Get-ProviderReferenceFingerprint $version $identity $legacy
                    if ((Context-Fingerprint $item.contextSalt $item $identity $legacy) -cne $expected) { throw "Unicode environment changed legacy fingerprint: reverse=$reverse version=$version identity=$identity legacy=$legacy" }
                }
            }
        }
        foreach ($name in $aliases) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
    }
} finally {
    foreach ($name in $aliases) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $script:configPath -ErrorAction SilentlyContinue
}
