param([switch]$ModelOnly)

$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runtimeDir = Join-Path $projectRoot '.runtime'
$modelDir = Join-Path $runtimeDir 'models'
$logDir = Join-Path $runtimeDir 'logs'
$portableOllama = Join-Path $runtimeDir 'ollama\ollama.exe'
$ollamaExecutable = $null
if (Test-Path -LiteralPath $portableOllama) {
    $ollamaExecutable = $portableOllama
} else {
    $installedOllama = Get-Command ollama.exe -ErrorAction SilentlyContinue
    if ($installedOllama) { $ollamaExecutable = $installedOllama.Source }
}

# These settings apply only to a server launched by this script.
$env:OLLAMA_HOST = '127.0.0.1:11434'
$env:OLLAMA_MODELS = $modelDir
$env:OLLAMA_CONTEXT_LENGTH = '12288'
$env:OLLAMA_NO_CLOUD = '1'
$env:OLLAMA_NUM_PARALLEL = '1'

function Test-LocalOllama {
    try {
        $version = Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec 2
        return [bool]$version.version
    } catch { return $false }
}

if (Test-LocalOllama) {
    Write-Host 'Using the existing local Ollama server. Its model path and startup settings are unchanged.'
} else {
    if (-not $ollamaExecutable) {
        throw 'Ollama not found. Extract the official Windows standalone archive into .runtime\ollama, or install Ollama. See docs\SETUP.md.'
    }
    New-Item -ItemType Directory -Path $modelDir, $logDir -Force | Out-Null
    $ollamaProcess = Start-Process -FilePath $ollamaExecutable -ArgumentList 'serve' -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'ollama.stdout.log') -RedirectStandardError (Join-Path $logDir 'ollama.stderr.log') -PassThru
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if (Test-LocalOllama) { $ready = $true; break }
        if ($ollamaProcess.HasExited) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { throw 'Ollama did not become ready. Inspect .runtime\logs\ollama.stderr.log; an occupied port may require attention.' }
    Write-Host ('Started local-only Ollama, PID ' + $ollamaProcess.Id + '. Models: ' + $modelDir)
}

if ($ModelOnly) {
    Write-Host 'Model server is ready. Download your chosen model with ollama pull if needed.'
    return
}
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot '.env'))) {
    throw 'Local .env is missing. Run npm.cmd run setup before starting the agent.'
}
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'Node.js 24 or newer is required.' }
Push-Location -LiteralPath $projectRoot
try {
    Write-Host 'Starting the local agent. Keep this terminal open; Ctrl+C stops the agent. Ollama remains running.'
    & node.exe --env-file-if-exists=.env src/server.js
    if ($LASTEXITCODE -ne 0) { throw ('Agent exited with code ' + $LASTEXITCODE) }
} finally { Pop-Location }
