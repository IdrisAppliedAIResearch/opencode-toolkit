# ============================================================================
# GPU KILL-WINDOW LAUNCHER  (run from the agent turn, NOT detached)
#
# Launches the three detached processes (watchdog, waker, orchestrator) so that
# canceling the agent's tool call does NOT kill them (tree-kill only reaches
# the launcher, which exits immediately). Then records the PIDs in the status
# file as the LAUNCHED heartbeat. This is the only thing the agent runs inline;
# the three children outlive the turn.
#
# The agent reports to the user: window launched, ETA, where results land, and
# the live PIDs — then ends the turn (or continues with other work) and waits
# for the waker to resume it.
# ============================================================================

# ============================ CONFIG =======================================
$root   = '__HOME__\llm-control'
$wdFile = "$root\logs\my-window-watchdog.ps1"   # the watchdog template, filled in
$wkFile = "$root\logs\my-window-waker.ps1"      # the waker template, filled in
$orFile = "$root\logs\my-window-orchestrator.ps1"  # the orchestrator template, filled in
$statusFile = "$root\logs\my-window-status.json"
# =============================================================================

function Launch([string]$script) {
    Start-Process powershell -WindowStyle Hidden `
        -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$script -PassThru
}

$wd = Launch $wdFile
$wk = Launch $wkFile
$or = Launch $orFile

([pscustomobject]@{
    state = 'WINDOW_LAUNCHED'; phase = 'launch'
    note = ("watchdog={0} waker={1} orchestrator={2}" -f $wd.Id, $wk.Id, $or.Id)
    watchdog = $wd.Id; waker = $wk.Id; orchestrator = $or.Id
    ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
}) | ConvertTo-Json | Set-Content -LiteralPath $statusFile -Encoding UTF8

"window launched: watchdog=$($wd.Id) waker=$($wk.Id) orchestrator=$($or.Id)"
