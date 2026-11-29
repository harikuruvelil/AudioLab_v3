# Restart the backend (for example after installing Tailscale).
#   powershell -ExecutionPolicy Bypass -File restart.ps1
$name = "AudioLab backend"
Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
# Stopping the task can leave the python process running and holding the port.
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match "audiolab_backend" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName $name
Start-Sleep -Seconds 15
$ts = "C:\Program Files\Tailscale\tailscale.exe"
try { $r = Invoke-WebRequest http://127.0.0.1:8765/health -UseBasicParsing; $code = $r.StatusCode }
catch { $code = $_.Exception.Response.StatusCode.value__ }
if ($code -eq 401) { Write-Host "Backend is running." } else { Write-Warning "Backend did not answer (status: $code). See G:\AudioLab_data\backend.log" }
if (Test-Path $ts) { & $ts serve status }
