[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Test,
    [switch]$Sow,
    [string]$PythonPath = $env:SOW_PYTHON,
    [string]$ModelPath = $env:WHISPER_MODEL_PATH,
    [string]$Language = $env:WHISPER_LANGUAGE
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($PythonPath)) {
    throw 'Specify -PythonPath or set SOW_PYTHON to the Python executable with Faster-Whisper installed. Example from the repository root: .\tools\discord-voice-test\run.ps1 -PythonPath "C:\Path\To\Python\python.exe" -Test'
}
if (-not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) { throw "Python not found: $PythonPath" }
$PythonPath = (Resolve-Path -LiteralPath $PythonPath).ProviderPath
$portableNode = Join-Path $PSScriptRoot '.runtime\node-v24.23.0-win-x64\node.exe'
if (Test-Path -LiteralPath $portableNode) {
    $nodeExecutable = $portableNode
} else {
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCommand) { throw 'Node.js >=22.12 is required. See README.md.' }
    $nodeExecutable = $nodeCommand.Source
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules\discord.js'))) {
    throw 'Node dependencies are missing. Install them with npm ci in this directory (README.md).'
}

if ($Test) {
    & $nodeExecutable --test (Join-Path $PSScriptRoot 'test\core.test.mjs') (Join-Path $PSScriptRoot 'test\sow_sink.test.mjs') (Join-Path $PSScriptRoot '..\foundry-sow-bridge\test\bridge.test.mjs')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & $PythonPath -B (Join-Path $PSScriptRoot 'test\sow_bridge_test.py')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $testArguments = @((Join-Path $PSScriptRoot 'test\integration.mjs'), '--python', $PythonPath)
    if ($ModelPath) { $testArguments += @('--model-path', $ModelPath) }
    if ($Sow) { $testArguments += '--sow' }
    & $nodeExecutable @testArguments
    exit $LASTEXITCODE
}
$nodeArguments = @((Join-Path $PSScriptRoot 'receive.mjs'), '--python', $PythonPath)
if ($Check) { $nodeArguments += '--check' }
if ($Sow) { $nodeArguments += '--sow' }
if ($ModelPath) { $nodeArguments += @('--model-path', $ModelPath) }
if ($Language) { $nodeArguments += @('--language', $Language) }
& $nodeExecutable @nodeArguments
exit $LASTEXITCODE
