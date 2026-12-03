# Stops the background bridge (and the browser it uses), then starts it again.
# Add -Stop to stop it without restarting, or -Uninstall to remove the auto-start completely.
# Run from an Administrator PowerShell window:
#   powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1
param([switch]$Stop, [switch]$Uninstall)

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = "CarHubWhatsAppBridge"

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

# End the bridge, its restart loop and the browser it started (only ones from this folder)
Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and $_.CommandLine -like "*$dir*" -and $_.ProcessId -ne $PID
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Bridge stopped and auto-start removed."
} elseif ($Stop) {
    Write-Host "Bridge stopped. It will start again next time Windows starts."
} else {
    Start-Sleep -Seconds 3
    Start-ScheduledTask -TaskName $taskName
    Write-Host "Bridge restarted."
}
