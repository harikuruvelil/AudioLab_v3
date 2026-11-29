# Starts the API + worker, and shares it to your phone over Tailscale HTTPS.
#   powershell -ExecutionPolicy Bypass -File start.ps1
Set-Location $PSScriptRoot
if (-not $env:AUDIOLAB_DATA) { $env:AUDIOLAB_DATA = "G:\AudioLab_data" }
if (-not $env:HF_HOME) { $env:HF_HOME = "$env:AUDIOLAB_DATA\cache\hf" }
if (-not $env:TORCH_HOME) { $env:TORCH_HOME = "$env:AUDIOLAB_DATA\cache\torch" }
$env:PATH = "$env:AUDIOLAB_DATA\bin;$env:PATH"
$ts = "C:\Program Files\Tailscale\tailscale.exe"
if (Test-Path $ts) {
  # Private HTTPS for devices on your tailnet only (not Funnel, not public).
  & $ts serve --bg 8765 | Out-Null
}
& (Join-Path $PSScriptRoot ".venv\Scripts\python.exe") -m audiolab_backend
