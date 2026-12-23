$ErrorActionPreference = 'Continue'
$env:OLLAMA_HOST = '127.0.0.1:11434'
$models = @('qwen3:8b', 'qwen2.5-coder:7b', 'deepseek-r1:8b', 'gemma3:4b', 'qwen3.5:9b', 'gemma4:e4b')
$logPath = 'D:\OllamaModels\pull-models.log'

Set-Content -LiteralPath $logPath -Value "Started $(Get-Date -Format o)"
foreach ($model in $models) {
  Add-Content -LiteralPath $logPath -Value "PULL $model $(Get-Date -Format o)"
  & ollama pull $model *> "$logPath.tmp"
  $exitCode = $LASTEXITCODE
  Get-Content -LiteralPath "$logPath.tmp" | Select-Object -Last 3 | Add-Content -LiteralPath $logPath
  Remove-Item -LiteralPath "$logPath.tmp" -Force -ErrorAction SilentlyContinue
  Add-Content -LiteralPath $logPath -Value "RESULT $model exit=$exitCode"
}
Add-Content -LiteralPath $logPath -Value "Finished $(Get-Date -Format o)"
ollama list
