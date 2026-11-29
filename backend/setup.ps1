# One-time setup on the PC. Run from the backend folder:
#   powershell -ExecutionPolicy Bypass -File setup.ps1
param(
  [string]$DataDir = "G:\AudioLab_data",
  [switch]$SkipModels
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
New-Item -ItemType Directory -Force -Path $DataDir, "$DataDir\bin", "$DataDir\cache" | Out-Null

# Keep big caches off C: (it is nearly full).
[Environment]::SetEnvironmentVariable("AUDIOLAB_DATA", $DataDir, "User")
[Environment]::SetEnvironmentVariable("HF_HOME", "$DataDir\cache\hf", "User")
[Environment]::SetEnvironmentVariable("TORCH_HOME", "$DataDir\cache\torch", "User")
$env:AUDIOLAB_DATA = $DataDir; $env:HF_HOME = "$DataDir\cache\hf"; $env:TORCH_HOME = "$DataDir\cache\torch"
$env:PIP_CACHE_DIR = "$DataDir\cache\pip"

if (-not (Test-Path .venv)) { py -3.10 -m venv .venv }
$py = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
& $py -m pip install --upgrade pip wheel
& $py -m pip install -r requirements-core.txt -r requirements-dev.txt

if (-not $SkipModels) {
  # CUDA 12.8 build of PyTorch: required for RTX 50-series (Blackwell) GPUs.
  # constraints-torch.txt stops later installs from swapping in a CPU build.
  $cu = "https://download.pytorch.org/whl/cu128"
  & $py -m pip install -r constraints-torch.txt --index-url $cu --extra-index-url https://pypi.org/simple
  & $py -m pip install -r requirements-ml.txt -c constraints-torch.txt --extra-index-url $cu
  # allin1 (verse/chorus labels) is optional. On Windows it installs but cannot import
  # (madmom and natten have no Windows wheels). The pipeline falls back to A/B/C labels.
  & $py -m pip install allin1 -c constraints-torch.txt --extra-index-url $cu
  $ErrorActionPreference = "Continue"
  & $py -c "import allin1" 2>&1 | Out-Null
  $ok = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = "Stop"
  if (-not $ok) { Write-Warning "allin1 cannot be imported: sections will be labelled A/B/C instead of names." }
  & $py -c "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')"
}

# Chromaprint fingerprinting tool (fpcalc), about 2 MB.
$fp = "$DataDir\bin\fpcalc.exe"
if (-not (Test-Path $fp)) {
  $zip = "$DataDir\cache\chromaprint.zip"
  Invoke-WebRequest "https://github.com/acoustid/chromaprint/releases/download/v1.5.1/chromaprint-fpcalc-1.5.1-windows-x86_64.zip" -OutFile $zip
  Expand-Archive $zip -DestinationPath "$DataDir\cache\chromaprint" -Force
  Get-ChildItem "$DataDir\cache\chromaprint" -Recurse -Filter fpcalc.exe | Select-Object -First 1 | Copy-Item -Destination $fp
}

& $py -m pytest -q tests
Write-Host ""
Write-Host "Phone key (paste into AudioLab v3 > Lab > Secret key):"
& $py -m audiolab_backend --show-key
