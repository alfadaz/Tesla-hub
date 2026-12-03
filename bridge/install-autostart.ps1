# Starts the WhatsApp bridge automatically whenever Windows starts (even before anyone signs in).
# Run from an Administrator PowerShell window:
#   powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1

$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = "CarHubWhatsAppBridge"

if (-not (Test-Path (Join-Path $dir ".wwebjs_auth"))) {
    Write-Host "WhatsApp isn't linked yet. Run 'npm start' in this folder first and scan the QR code." -ForegroundColor Yellow
    exit 1
}

$action    = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$dir\start.bat`"" -WorkingDirectory $dir
$trigger   = New-ScheduledTaskTrigger -AtStartup
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
               -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Host "Done. The bridge is running in the background and will start with Windows." -ForegroundColor Green
Write-Host "Its log is in: $dir\bridge.log"
