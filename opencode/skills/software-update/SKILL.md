---
name: software-update
description: Use when asked to check a new release of installed software, decide whether to upgrade, or carry out the upgrade.
---

# Software Update

## Workflow

1. **Triage the release.** `research_fetch` the exact release URL. Summarize only what affects this machine (GPU arch, OS, drivers, current config). Note version, publish date, and which release asset matches the hardware (e.g. CUDA 13 sm_120 zip for a card of that generation; the zip may be binaries-only — the working install may also need the tag's source tree for its Python/service layer).

2. **Map the live install before touching anything.** Find the running processes' executable paths (`Get-CimInstance Win32_Process`), every config file that hardcodes the old version (grep the old version string across the control tree), and the start/stop/ownership scripts. Never assume the layout — read it.

3. **Decide.** Recommend the upgrade when the changelog touches the config actually in use, or when it fixes a regression present in the running version. State uncertainty honestly.

4. **Baseline first if an A/B is requested.** Write a deterministic bench script: fixed prompts (seeded generator), temperature 0, same inputs for both arms, warmup call, >=2 reps, results as JSON files, and engine-measured timings (response `timings` or engine-log lines) not just client wall time. Run it against the live old version before any change.

5. **Stage side-by-side; never overwrite a running install.** Download to Temp, record SHA-256 of archive and binaries, build a new versioned runtime dir from the release + the old tree's machine-local artifacts: shared CUDA/runtime libs, generated data files (expert profiles, vocab), local assets (e.g. `warm-4096.png`) — anything not inside the release zip. Write a provenance JSON in the new runtime with all hashes.

6. **Back up, then repoint.** Copy every config file that will change into `backups\<yyyymmdd>-pre-<name>-v<old>`. Edit all references to the new version, then grep again to prove zero old-version references remain in live files. Regenerate derived files (e.g. `llama-swap.yaml`) from their source rather than trusting manual edits. Pre-flight: syntax-check and import-test the new tree's modules while the old backend is still up.

7. **Restart via a detached watchdog when the agent itself runs on this backend.** Start a hidden PowerShell script that: stops the model via the stack's own stop script, clears orphans (log their PIDs/cmdlines first), starts the new version, health-polls the gateway with a deadline, verifies the running process path and version log line match the new version, runs the post-benchmark to a file, and appends every step to a restart log. The main session then polls that log file; a brief outage of the agent's own inference is expected and agreed with the user.

8. **Compare honestly and write a receipt.** Create `strata-update-<date>.json`: source URL, all SHA-256s, changed files, restart evidence (engine path, version log line, cold-start seconds), A/B numbers, limitations, rollback steps. Interpret deltas carefully: on streaming/paging MoE backends run-to-run cache-state variance often exceeds the version delta (compare same-arms' repeated runs before crediting the upgrade); check both sessions' allocation log lines (expert cache slots, VRAM free) match before blaming/crediting the version; output-bit differences can come from resident/streamed expert mix, not the release.

9. **Clean up in the same session, after the new version is proven live.** List superseded items with sizes. Before deleting an old runtime, verify zero references: live configs, boot scripts, scheduled-task DBs, running processes — and confirm the active runtime is self-contained (does not borrow libs from the old one). Policy: keep EXACTLY ONE prior fallback pair — the previous runtime plus the config backup that points at it — and delete everything older: earlier runtimes, orphaned config backups (one whose matching runtime is already gone), and the update's Temp staging downloads (hashes are preserved in provenance/receipts). Keep bench/receipt artifacts permanently. Each deletion still goes through per-item approval.

## This machine's stack

`__HOME__\llm-control`: `runtimes\<name>-v<ver>\`; launch config `strata-next.json`; profiles `model-profiles.ps1` / `strata-profile.ps1` / `ninfer-profile.ps1`; gateway :8000 → `handoff-router.py` → `llama-swap` → `serve-strata.py` → `strata.exe` (flash-next only; 27B is NInfer). Start/stop via `start-model.ps1` / `stop-model.ps1` / `restart-model.ps1` (ownership in `state\model-owner.json`). Engine log `logs\strata-next.engine.log` is append-only — read the LAST session block. Health: `GET :8000/upstream/<model>/health`.

**OpenCode itself:** after every update, the deletion guard must still be in `__HOME__\.config\opencode\plugins`. If the owner lock is installed (`%LOCALAPPDATA%\owner-lock`), also run `node install\guards.mjs apply` in the folder of its project and restart what it names; `node install\guards.mjs check` must then say "has it" for every part. **DSH,** if it is there too, is customised: a bare `npm install -g @deepseek-ai/dsh@<version>` silently deletes its plugins, the deletion guard among them. Its own `software-update` skill says how to do it.

## Rules

- No deletions without separate per-item approval (`approved_removal`); never bundle a removal into the upgrade.
- Never edit live configs before the backup step.
- Success is proven by: process path on new version + version line in engine log + healthy gateway + post-bench written — not by the download succeeding.
- Report noise and unverifiable claims as such; keep receipts and notes on disk.
