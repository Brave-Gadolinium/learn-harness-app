$ErrorActionPreference = 'Continue'
$env:OLLAMA_HOST = '127.0.0.1:11434'
$models = @('qwen3:8b', 'qwen2.5-coder:7b', 'deepseek-r1:8b', 'gemma3:4b', 'qwen3.5:9b', 'gemma4:e4b')
$modelStore = if ($env:OLLAMA_MODELS) { $env:OLLAMA_MODELS } else { Join-Path $env:LOCALAPPDATA 'Ollama\models' }
$logPath = Join-Path $modelStore 'pull-models.log'
$tempPath = Join-Path $modelStore 'pull-models.tmp'
New-Item -ItemType Directory -Path $modelStore -Force | Out-Null

Set-Content -LiteralPath $logPath -Value "Started $(Get-Date -Format o)"
foreach ($model in $models) {
  Add-Content -LiteralPath $logPath -Value "PULL $model $(Get-Date -Format o)"
  & ollama pull $model *> $tempPath
  $exitCode = $LASTEXITCODE
  Get-Content -LiteralPath $tempPath | Select-Object -Last 3 | Add-Content -LiteralPath $logPath
  Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
  Add-Content -LiteralPath $logPath -Value "RESULT $model exit=$exitCode"
}
Add-Content -LiteralPath $logPath -Value "Finished $(Get-Date -Format o)"
ollama list
