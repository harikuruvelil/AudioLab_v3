# Start the backend automatically when you log in to Windows (restarts if it crashes).
#   powershell -ExecutionPolicy Bypass -File install_autostart.ps1
#   Remove:  Unregister-ScheduledTask -TaskName "AudioLab backend" -Confirm:$false
$start = Join-Path $PSScriptRoot "start.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName "AudioLab backend" -Action $action -Trigger $trigger -Settings $settings `
  -Description "AudioLab v3 listening backend (API + worker)" -Force | Out-Null
Write-Host "Installed. It starts at your next log-in. Start it now with: Start-ScheduledTask -TaskName 'AudioLab backend'"
