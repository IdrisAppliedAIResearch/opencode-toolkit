# ============================================================================
# GPU KILL-WINDOW WAKER  (run DETACHED, autonomous resume)
#
# Polls the status file. When the window is finished (RESTORED / RESTORE_FAILED /
# WATCHDOG_RESTORED) AND the backend answers a ping, it re-awakens the agent's
# session with a message telling it to read the results and report. This is how
# the agent continues the task WITHOUT the user having to ping.
#
# If $sessionId is empty it cannot resume the agent, so it degrades gracefully:
# it still writes a receipt (for a human or a scheduled task to pick up) and
# exits. That is a valid, safe outcome, not an error.
# ============================================================================

# ============================ CONFIG =======================================
$root        = '__HOME__\llm-control'
$statusFile  = '__HOME__\llm-control\logs\my-window-status.json'
$resultsFile = '__HOME__\llm-control\logs\my-results.json'
$receiptFile = '__HOME__\llm-control\logs\waker-receipt.json'
$opencode    = '__HOME__\AppData\Roaming\npm\node_modules\opencode-ai\bin\opencode.exe'
$attachUrl   = 'http://127.0.0.1:4096'     # the opencode attach endpoint
$sessionId   = 'ses_...'                   # the AGENT's current session; '' = no auto-resume
$agentDir    = '__HOME__\PycharmProjects'
$healthUrl   = 'http://127.0.0.1:8000/health'   # '' = only require the backend port to be listening
$backendPort = 8000
$deadlineHours = 8
# the message the agent receives on resume ({0}=status, {1}=status file, {2}=results file)
$wakeMessage = "The exclusive-GPU kill window has ended (status: {0}). Read {1} and {2}, then analyze the results and report: what loaded, the key metric, VRAM peak, and whether it OOMed or silently slowed down."
# =============================================================================

$ErrorActionPreference = 'Continue'
$deadline = (Get-Date).AddHours($deadlineHours)

function Backend-Ready {
    if ($healthUrl) {
        try { return (Invoke-WebRequest -Uri $healthUrl -TimeoutSec 120 -UseBasicParsing).StatusCode -eq 200 } catch { return $false }
    }
    try { $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $backendPort); $c.Close(); return $true } catch { return $false }
}

while ((Get-Date) -lt $deadline) {
    $st = $null
    if (Test-Path $statusFile) { try { $st = (Get-Content $statusFile -Raw | ConvertFrom-Json).state } catch { } }
    if ($st -in 'RESTORED','RESTORE_FAILED','WATCHDOG_RESTORED') {
        if (Backend-Ready) {
            $msg  = $wakeMessage -f $st, $statusFile, $resultsFile
            $auto = $false
            $w    = $null
            if ($sessionId) {
                $w = Start-Process -FilePath $opencode `
                    -ArgumentList @('run','--attach',$attachUrl,'-s',$sessionId,'--dir',$agentDir,$msg) `
                    -WindowStyle Hidden -PassThru
                $auto = $true
            }
            try {
                ([pscustomobject]@{ auto_resume = $auto; wake_pid = ($w.Id); status = $st; ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }) |
                    ConvertTo-Json | Out-File $receiptFile -Encoding UTF8
            } catch { }
            exit 0
        }
    }
    Start-Sleep -Seconds 60
}
