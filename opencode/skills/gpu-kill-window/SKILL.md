---
name: gpu-kill-window
description: Run an exclusive-GPU (or exclusive-resource) "kill window": stop the agent's own model backend, run a self-contained test battery against a model/runtime that cannot coexist on the GPU, then GUARANTEED-restore the backend, with a detached watchdog backstop and a detached self-waker that resumes the agent's session when the work finishes. Use when a test needs the GPU to itself, when the agent must unload itself to test a model, or when long background work must complete and resume the agent without a user ping. Triggers: kill window, model swap, unload the backend to test, exclusive GPU test, guaranteed restore the backend, self-wake the session, load a model that shares the GPU, run a long GPU battery and report when done.
---

# GPU kill window

Goal: test a model/runtime that **cannot share the GPU with the agent's own backend** (the model
the agent runs on) — so the agent must *unload itself*, run the test, and *guarantee* it comes
back — while **resuming itself** to report the result without the user having to ping.

The architecture is five pieces (templates in `templates/`). Four are generic and reusable
as-is; three function bodies inside them are environment-specific. It has been run repeatedly
today and is stable.

## When to use (all three, else reach for something simpler)

1. **Exclusive resource.** The thing under test needs the GPU to itself — a model that shares
   the GPU with the agent's backend (dsv41 vs 27b here). If they can coexist, just run the battery
   normally; no kill window needed.
2. **Longer than the turn.** The work outlives the current agent turn (a full model load +
   multi-minute battery + restore).
3. **Must resume.** The agent needs to come back and report the result autonomously (no user ping).
   If it doesn't need to resume, use a scheduled task or just leave it running.

If only (1) holds and the user will check later, a plain detached run + a status file is enough.
The full five-piece window is for (1)+(2)+(3).

## The five pieces

1. **Battery** (`templates/battery.py`) — a self-contained, non-interactive, self-exiting program
   that does the actual test. It is the *test harness* and the source of truth.
2. **Orchestrator** (`templates/orchestrator.ps1`) — the kill-window driver, run detached.
   `try { stop backend → run battery } finally { GUARANTEED restore }`.
3. **Watchdog** (`templates/watchdog.ps1`) — a detached hard safety net: sleeps past any healthy
   run, then force-restores the backend if it isn't back.
4. **Waker** (`templates/waker.ps1`) — a detached autonomous resume: when the window is done and
   the backend answers, it re-awakens the agent's session with a "read the results and report" message.
5. **Launcher** (`templates/launch.ps1`) — what the agent runs *inline*: launches the three
   detached children (watchdog, waker, orchestrator) and records their PIDs as the LAUNCHED heartbeat.

## The invariants (do not break these)

- **Restore is in `finally`.** Battery success, failure, or timeout must *never* skip the restore.
  This is the core guarantee. The watchdog is the backstop for when even this line dies.
- **Restore via the canonical path.** Use the same restore script the normal stack uses
  (e.g. `serve-swap.ps1 -Preload 27b -RegisterOwner`). Never invent an ad-hoc launcher, and
  never stop/start backend processes by hand — the pattern is stop→test→restore-through-script.
- **Results-before-print.** The battery writes its results JSON *before* its final print, so a
  crash still leaves a record. The waker/agent read that file, not stdout.
- **Status file is the shared heartbeat.** All components read/write the same status JSON; it is
  the single source of truth for "what state is the window in."
- **Everything that outlives the turn is detached.** Orchestrator, watchdog, waker all launch via
  `Start-Process -WindowStyle Hidden -PassThru`, so a canceled tool call (tree-kill) kills only
  the launcher, not the children.
- **Watchdog timer > any healthy run.** Set it past battery + restore + waker window (e.g. 6 h).
  It only fires as a backstop; if the window already finished it just confirms and exits.
- **Flush delay before the kill.** Give the starting agent turn ~90 s to flush to the opencode DB
  before the backend dies, or the in-flight conversation is lost.
- **One status file per window.** Never reuse a status file across windows. A prior window's
  watchdog that watches its own (now stale, `RESTORED`) status file is harmless — it confirms and
  self-exits. Don't conflate them.

## The three environment-specific blocks

Everything is generic except these, which the agent fills per environment (from the running
stack's scripts):
- `Stop-Backend` — stop the agent's own model backend (+ its router/launcher), then wait for its
  port to free.
- `Clean-TestProcesses` — kill the model-under-test process + any stray battery python, so the GPU
  is free before the backend reloads.
- `Restore-Backend` — invoke the canonical restore script and poll the restored port.

The llm-control environment's answers: stop = `stop-model.ps1` (+ kill the handoff-router + wait
port 8000 free); clean = kill the test model's process name + the battery's python pattern +
`ninfer-serve`/`llama-swap`; restore = `serve-swap.ps1 -Preload 27b -RegisterOwner` (poll :8001).

## Workflow

1. **Build the battery** (see "What a good battery checks"). Confirm it is self-exiting and
   writes results-first. Dry-run any pure host-side parts (prompt builders, config writes) *now*,
   while the backend is up.
2. **Instantiate the three templates** (copy from `templates/`, fill the CONFIG blocks + the three
   env blocks) into `logs/` with a per-window name. Set the watchdog timer past the expected run.
3. **Find the agent's session id** for the waker (`$sessionId`) — from the opencode server / your
   session context. If unknown, leave it empty: the waker degrades to writing a receipt for a
   human/scheduled task (no auto-resume).
4. **Launch** with `templates/launch.ps1` (fill its CONFIG). Record the PIDs.
5. **Tell the user:** window launched, ETA, where results land, live PIDs — then stop or continue
   with non-overlapping work. End the turn's message with the live-process + cleanup line.
6. **On resume (waker message):** read `status.json` + `results.json`, verify the backend is up
   (`/health` + port), then report. If `RESTORE_FAILED`, run the canonical restore by hand before
   reporting and say so.

## What a good battery checks (the "tested" part)

For a model-load scenario, cover all of these so the report is trustworthy:
- **Load probe** — the model/pack actually loads (rc=0, the engine's describe/health line).
- **Correctness smoke** — a known Q→A (e.g. "capital of France" → *Paris*) at the target config,
  so the load is not just "up" but *right*.
- **The metric that matters** — tok/s (prefill + decode), VRAM peak, and the per-token latency
  ledger (p50/max) so a *mid-generation* cliff shows as p50-vs-max divergence, not just an average.
- **OOM / silent-cliff detection** — nonzero rc and an OOM/error regex for hard failures; a
  control vs. near-limit pair (e.g. 64k vs 768k) for the *silent* case where rc=0 but tok/s drops
  off a cliff. On this card that is the realistic failure mode: it slows, it does not error.
- **Isolating runs** — pair the edge run with a same-length no-vision (or no-flag) run so you can
  attribute the cliff to the right variable (context length vs. images vs. sampling).

## Reporting the result

Answer the questions the user actually cares about, from the numbers — not from hope:
- Did it load? (per run, rc + the load line)
- Did it OOM, or silently slow down? (rc + OOM line + tok/s vs. control)
- VRAM peaks per run, and where the speed cliff is (which context/config).
- Practical takeaway: the usable working window and its cost.

State measurement caveats honestly (short cold decodes, cache-warming effects, whether the tuned
sampling/config was actually applied).

## Gotchas from the field

- **Exotic glyphs crash cp1252 `print`.** DeepSeek's fullwidth bars broke a run until the battery
  reconfigured stdout/stderr to UTF-8 and `line()` fell back to ASCII. It is baked into the
  template; keep it.
- **Detached `Start-Process` can return a null exit code.** The orchestrator records
  `n/a (out log is the record)`; the battery's out-log + results JSON are the ground truth.
- **The battery's decode may be short** (EOS early). A 7-token decode is a cold sample; the
  per-token store/latency stats are the mechanism, the average tok/s can mislead. Note it.
- **Don't trust `rc=0` alone.** That is exactly how a silent slowdown hides. Always cross-check
  tok/s against a control and the latency ledger.
- **Keep the tuned config in the test.** If a prior battery found a tuned config (e.g. a
  `--ssd-cache` / `--vram-experts` combo, or the model card's sampling), run the edge test *with*
  it, or the cliff you measure is for the wrong config.

## Cleanup (mandatory)

- The window's own scratch (ids/prompt files, DSI payloads, out/err logs, the status + receipt
  JSONs) is scratch — remove it via `approved_removal` (shell) or question-tool approval when the
  task is done, unless the user has said to keep it. Never leave a stale battery "to be safe."
- The waker/watchdog/orchestrator PIDs: confirm the waker + orchestrator exited normally; the
  watchdog self-exits on its own timer (marks `WATCHDOG_CONFIRMED` or `WATCHDOG_RESTORED`).
- The restored backend is a live process, not scratch — leave it and report it (PID + port).
- End the final message with the one-line cleanup status: what was deleted, what was kept and why,
  and any live processes.
