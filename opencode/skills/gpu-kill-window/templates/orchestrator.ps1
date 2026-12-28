# ============================================================================
# GPU KILL-WINDOW ORCHESTRATOR  (run DETACHED)
#
# Stops the agent's own model backend, runs a self-contained battery against a
# model/runtime that cannot coexist on the GPU, and GUARANTEED-restores the
# backend. The restore is in a 'finally' so a battery failure/timeout can never
# strand the backend. This is the only process the agent waits on.
#
# Fill the CONFIG block, and the three environment-specific function bodies
# (Stop-Backend, Clean-TestProcesses, Restore-Backend). Everything else is
# reusable as-is across environments.
# ============================================================================

# ============================ CONFIG =======================================
$root           = '__HOME__\llm-control'
$stopScript     = '__HOME__\llm-control\stop-model.ps1'     # stop the AGENT backend
$restoreScript  = '__HOME__\llm-control\serve-swap.ps1'      # CANONICAL restore path
$restorePreload = '27b'                                             # what to reload after
$restoreRegister = $true                                            # pass -RegisterOwner
$restorePort    = 8001                                              # backend's port after restore
$agentPort      = 8000                                              # running stack's port (idle check)
$py             = '__HOME__\AppData\Local\Programs\Python\Python313\python.exe'
$battery        = '__HOME__\llm-control\my-battery.py'       # the test program
$batProcMatch   = 'my-battery|serve-mytest'                        # regex to catch stray battery procs
$testModelProc  = 'strata-dsv41'                                   # process name of the model under test
$statusFile     = '__HOME__\llm-control\logs\my-window-status.json'
$flushSeconds   = 90                                                # let the starting turn flush before the kill
$restoreTimeoutS = 900                                             # max wait for the backend to return
# =============================================================================

$ErrorActionPreference = 'Continue'
$stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
$logDir = Join-Path $root 'logs'
if (!(Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

function Set-Status([string]$s, [string]$note, [string]$phase = '') {
    $o = [pscustomobject]@{ state = $s; phase = $phase; note = $note; ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
    try { ($o | ConvertTo-Json) | Set-Content -LiteralPath $statusFile -Encoding UTF8 } catch { }
}
function Port-Listens([int]$port) { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

# ---- ENVIRONMENT-SPECIFIC: stop the agent's own backend, then wait for its port ----
function Stop-Backend {
    try { & $stopScript 2>&1 | Out-File (Join-Path $logDir ("kill-$stamp.log")) } catch { }
    Start-Sleep -Seconds 5
    # (env-specific: also kill the router/launcher here if your stack has one)
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline -and (Port-Listens $agentPort)) { Start-Sleep -Seconds 3 }
}

# ---- ENVIRONMENT-SPECIFIC: free the GPU before the backend can reload ----
function Clean-TestProcesses {
    Get-Process -Name $testModelProc -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -match $batProcMatch } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 5
    Get-Process -Name 'ninfer-serve','llama-swap' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -match 'handoff-router' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline -and (Port-Listens $agentPort)) { Start-Sleep -Seconds 3 }
}

# ---- ENVIRONMENT-SPECIFIC: restore via the canonical script; poll the port ----
function Restore-Backend {
    $restoreArgs = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$restoreScript,'-Preload',$restorePreload)
    if ($restoreRegister) { $restoreArgs += '-RegisterOwner' }
    $p = Start-Process powershell -WindowStyle Hidden -ArgumentList $restoreArgs -PassThru
    $ok = $false
    $deadline = (Get-Date).AddSeconds($restoreTimeoutS)
    while ((Get-Date) -lt $deadline) {
        if (Port-Listens $restorePort) { $ok = $true; break }
        if ($p.HasExited) { break }
        Start-Sleep -Seconds 5
    }
    return $ok
}

# Let the starting agent turn flush to the opencode DB before the backend dies,
# or the in-flight conversation is lost.
Start-Sleep $flushSeconds

$batteryExit = 'n/a'
try {
    Set-Status 'BACKEND_STOPPED' 'stopping the agent backend' 'stop'
    Stop-Backend

    Set-Status 'BATTERY_RUNNING' 'running the battery' 'battery'
    $batOut = Join-Path $logDir ("battery-$stamp.out.log")
    $batErr = Join-Path $logDir ("battery-$stamp.err.log")
    $bat = Start-Process -FilePath $py -ArgumentList "`"$battery`"" `
        -RedirectStandardOutput $batOut -RedirectStandardError $batErr -WindowStyle Hidden -PassThru
    $bat.WaitForExit()
    if ($null -ne $bat.ExitCode) { $batteryExit = [string]$bat.ExitCode }
    # A null exit code (a detached quirk) is fine: the battery wrote its results
    # JSON before printing, so the out-log + results file are the record.
    Set-Status 'BATTERY_DONE' ("battery exit=" + $batteryExit + " (out: " + $batOut + ")") 'battery'
}
finally {
    # THE CORE GUARANTEE: the restore runs no matter what the battery did.
    Set-Status 'RESTORING_BACKEND' 'restoring the agent backend' 'restore'
    Clean-TestProcesses
    $ok = Restore-Backend
    if ($ok) { Set-Status 'RESTORED' ("backend back (battery exit=" + $batteryExit + ")") 'done' }
    else      { Set-Status 'RESTORE_FAILED' "restore did not reach port $restorePort" 'failed' }
}
