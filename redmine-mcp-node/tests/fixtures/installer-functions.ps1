# Import only function definitions. Top-level installer statements must never run in a probe.
param([string]$Installer, [string[]]$Names)
$errors = $null
$tree = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$functions = $tree.FindAll({ param($ast)
    $ast -is [Management.Automation.Language.FunctionDefinitionAst] -and $ast.Name -in $Names
}, $true)
if ($functions.Count -ne $Names.Count) { throw 'Incomplete installer function fixture.' }
# Preserve $PSScriptRoot for the real validators' relative helper paths.
$definitions = ($functions | ForEach-Object { $_.Extent.Text }) -join [Environment]::NewLine
[Management.Automation.Language.Parser]::ParseInput($definitions, $Installer, [ref]$null, [ref]$null).GetScriptBlock()
