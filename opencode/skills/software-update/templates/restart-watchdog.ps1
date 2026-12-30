# Does work that needs your model down, from outside of you: stop, work, start again, check. For DSH or the model you
# run on, when "restart_service" is not enough because something has to happen in between.
#
# 1. Copy this file next to your update and fill in the five blocks. The stop and start of each PC are in the skill.
# 2. Check the copy. It stops nothing:      powershell -NoProfile -ExecutionPolicy Bypass -File <copy> -Check
# 3. Start it, outside of your own processes:
#      Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='powershell -NoProfile -ExecutionPolicy Bypass -File <copy>'}
# 4. Start a background job, so that you are woken when the model is back:
#      while (-not (Test-Path '<copy>.result.txt')) { Start-Sleep 5 }; Get-Content '<copy>.result.txt'
# 5. End your turn at once. It waits 60 seconds for that, then your model is gone.
#
# <copy>.log has every step with its time, <copy>.result.txt the outcome in its first line: OK or FAILED.
# It says OK only if the expected model answers. If the work failed, or the model does not come back, it undoes the work
# and starts again. PowerShell 5.1: $Pid and $args are taken, and $LASTEXITCODE is often empty after a .ps1.
param([switch]$Check, [int]$HeadStart = 60, [int]$ReadyWithin = 900)

$Url   = 'http://127.0.0.1:8000'              # llama-swap, on both PCs
$Model = 'FILL-IN: its id in /v1/models'

function Stop-Model {
    # Laptop: & '__HOME__\bin\switch-local-model.ps1' off     Desktop: & '__HOME__\llm-control\stop-model.ps1'
    throw 'FILL-IN: how the model is stopped'
}
function Invoke-Work {
    # Replace files, benchmark, change settings. No deletions: they need the human's approval.
    # Programs do not throw by themselves:  & tool.exe ...; if ($LASTEXITCODE) { throw "tool.exe ended with $LASTEXITCODE" }
    throw 'FILL-IN: the work'
}
function Undo-Work {
    # Put the backups from step 6 of the skill back. Leave it empty if the work changes nothing.
    throw 'FILL-IN: the way back'
}
function Start-Model {
    # Laptop: & '__HOME__\bin\switch-local-model.ps1' muse    Desktop: & '__HOME__\llm-control\ask-controls.ps1' start muse
    # If you start a program that runs on by itself, say so, and waiting ends when it does:  $script:Launched = Start-Process ... -PassThru
    throw 'FILL-IN: how the model is started'
}

$ErrorActionPreference = 'Stop'
$log = "$PSCommandPath.log"; $result = "$PSCommandPath.result.txt"; $script:Launched = $null
function Say([string]$text) { $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $text"; Add-Content -LiteralPath $log -Value $line -Encoding UTF8; Write-Host $line }
function Close([string]$text) {     # written under another name first, so that nobody reads half of it
    Say $text; Set-Content -LiteralPath "$result.part" -Value $text, "Every step: $log" -Encoding UTF8; Move-Item -LiteralPath "$result.part" $result -Force
}
function Invoke-Step([string]$name) {
    Say $name; $script:LastStep = $name
    # Not 2>&1: PowerShell 5.1 would take every line that a program writes to stderr for a failure.
    & $name 3>&1 6>&1 | ForEach-Object { if ("$_".Trim()) { Say "    $_" } }
}
function Get-Served { try { @((Invoke-RestMethod "$Url/v1/models" -TimeoutSec 5).data | ForEach-Object { $_.id }) } catch { @() } }
function Wait-Model {
    $end = (Get-Date).AddSeconds($ReadyWithin)
    while ((Get-Date) -lt $end) {
        # Its id, because any server says "ok", also the one that should be gone.
        if ((Get-Served) -contains $Model) {
            # The id alone can come from a list. An answer cannot.
            $body = @{ model = $Model; messages = @(@{ role = 'user'; content = 'Say hi.' }); max_tokens = 1 } | ConvertTo-Json -Depth 4
            try { $null = Invoke-RestMethod "$Url/v1/chat/completions" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 300; return } catch { Say "    listed, but no answer yet: $($_.Exception.Message)" }
        }
        if ($script:Launched -and $script:Launched.HasExited) { throw "what was started has ended with $($script:Launched.ExitCode), and $Model does not answer" }
        Start-Sleep -Seconds 3
    }
    throw "$Model did not answer within $ReadyWithin s. Served: $((Get-Served) -join ', ')"
}

$open = @('Stop-Model', 'Invoke-Work', 'Undo-Work', 'Start-Model' | Where-Object { (Get-Command $_).Definition -match "throw 'FILL-IN" })
if ($Model -like 'FILL-IN*') { $open += '$Model' }
if ($open) { Write-Host "Not filled in: $($open -join ', ')"; exit 2 }

# One at a time on the whole PC. Two of them stopped and measured the same model once.
$only = New-Object Threading.Mutex($false, 'Global\software-update-watchdog')
try { $mine = $only.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { Write-Host 'Another one is still at work. Look for its log, and wait for its result.'; if (-not $Check) { Close 'FAILED: another watchdog is still at work. Nothing was stopped.' }; exit 3 }
if ($Check) { Write-Host "Ready. Served now: $((Get-Served) -join ', ')"; $only.ReleaseMutex(); exit 0 }

if (Test-Path -LiteralPath $result) { Move-Item -LiteralPath $result "$result.before" -Force }
$failed = $null
Say "started as process $PID, waits $HeadStart s"
Start-Sleep -Seconds $HeadStart
try {
    try {
        Invoke-Step 'Stop-Model'
        Invoke-Step 'Invoke-Work'
    } catch { $failed = "$($script:LastStep): $($_.Exception.Message)"; Say "FAILED $failed" }
} finally {
    if ($failed) { try { Invoke-Step 'Undo-Work' } catch { $failed += "; Undo-Work: $($_.Exception.Message)" } }
    try { Invoke-Step 'Start-Model'; Wait-Model }
    catch {
        $why = "Start-Model: $($_.Exception.Message)"; Say "FAILED $why"
        if ($failed) { $failed += "; $why" } else {
            $failed = $why
            try { Invoke-Step 'Undo-Work'; $script:Launched = $null; Invoke-Step 'Start-Model'; Wait-Model; $failed += '; undone, and the model is back as it was' }
            catch { $failed += "; still down after undoing: $($_.Exception.Message)" }
        }
    }
    Close $(if ($failed) { "FAILED $failed" } else { "OK $Model answers" })
    $only.ReleaseMutex()
}
