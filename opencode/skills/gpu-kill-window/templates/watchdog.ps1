# ============================================================================
# GPU KILL-WINDOW WATCHDOG  (run DETACHED, hard safety net)
#
# Sleeps LONGER than any healthy run (battery + restore + waker window). Then:
#   - if the backend is already back (or the status says RESTORED/WATCHDOG_*),
#     just confirm and exit;
#   - otherwise force-clean the strays and force the canonical restore.
# This is the "the backend MUST come back no matter what" guarantee. The
# orchestrator's 'finally' is the first line of defense; this is the backstop
# for when that line itself dies.
# ============================================================================

# ============================ CONFIG =======================================
$root          = '__HOME__\llm-control'
$statusFile    = '__HOME__\llm-control\logs\my-window-status.json'
$restoreScript = '__HOME__\llm-control\serve-swap.ps1'
$restorePreload = '27b'
$restoreRegister = $true
$restorePort   = 8001
$agentPort     = 8000
$testModelProc = 'strata-dsv41'
$batProcMatch  = 'my-battery|serve-mytest'
$restoreTimeoutS = 900
$sleepSeconds  = 21600       # 6h: must outlast the whole window
# =============================================================================

$ErrorActionPreference = 'Continue'
Start-Sleep $sleepSeconds

function Port-Listens([int]$port) { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }
function Mark([string]$s, [string]$note) {
    ([pscustomobject]@{ state = $s; phase = 'watchdog'; note = $note; ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }) |
        ConvertTo-Json | Set-Content -LiteralPath $statusFile -Encoding UTF8
}

$st = $null
if (Test-Path $statusFile) { try { $st = (Get-Content $statusFile -Raw | ConvertFrom-Json).state } catch { } }

# Already healthy: the orchestrator finished, or the backend is simply up. Confirm, exit.
if ($st -eq 'RESTORED' -or $st -eq 'WATCHDOG_RESTORED' -or (Port-Listens $restorePort)) {
    if ($st -ne 'RESTORED' -and $st -ne 'WATCHDOG_RESTORED') { Mark 'WATCHDOG_CONFIRMED' 'backend up, no forced restore needed' }
    exit 0
}

# Forcible restore: clean up strays, then the canonical restore.
Get-Process -Name $testModelProc,'ninfer-serve','llama-swap' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -eq 'python.exe' -and ($_.CommandLine -match ('handoff-router|' + $batProcMatch)) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 12
$restoreArgs = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$restoreScript,'-Preload',$restorePreload)
if ($restoreRegister) { $restoreArgs += '-RegisterOwner' }
$p = Start-Process powershell -WindowStyle Hidden -ArgumentList $restoreArgs -PassThru
$ok = $false
$deadline = (Get-Date).AddSeconds($restoreTimeoutS)
while ((Get-Date) -lt $deadline) {
    if (Port-Listens $restorePort) { $ok = $true; break }
    Start-Sleep -Seconds 5
}
Mark 'WATCHDOG_RESTORED' ("forced restore of backend (pid {0}) up={1}" -f $p.Id, $ok)
