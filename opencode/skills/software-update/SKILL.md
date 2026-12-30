---
name: software-update
description: Use when asked to check a new release of installed software, decide whether to upgrade, or carry out the upgrade.
---

# Software Update

The same skill is on the desktop and on the laptop. The AGENTS.md of each has to say in its
first line which of the two it is for; what differs is under "The desktop" and "The laptop" below.

## Workflow

1. **Triage the release.** `research_fetch` the exact release URL. Summarize only what
   affects this machine (GPU arch, OS, drivers, current config). Note version, publish date, and
   which release asset matches the hardware (e.g. CUDA 13 sm_120 zip for a card of that generation; the zip may
   be binaries-only — the working install may also need the tag's source tree for its
   Python/service layer). A new release can carry the old engine along unchanged: compare digests.

2. **Map the live install before touching anything.** Find the running processes' executable
   paths (`Get-CimInstance Win32_Process`), every config file that hardcodes the old version (grep
   the old version string across the control tree), and the start/stop/ownership scripts. Never
   assume the layout, also not from what the human calls the program — read it.

3. **Decide.** Recommend the upgrade when the changelog touches the config actually in use, or
   when it fixes a regression present in the running version. State uncertainty honestly.

4. **Baseline first if an A/B is requested**, on the live old version, before any change:
   `templates/bench-ab.py` beside this file, or the engine's own bench. One benchmark at a time, and nobody else on
   the server. A reading speed counts only if the prompt was really read (`prompt_n` close to its
   length, not 4). The file name carries model and version, so that no result replaces another.

5. **Stage side-by-side; never overwrite a running install.** Download to Temp
   (`templates/stage-verify.ps1` checks the SHA-256), build a new versioned runtime dir from the
   release + the old tree's machine-local artifacts: shared CUDA/runtime libs, generated data files
   (expert profiles, vocab), local assets — anything not inside the release zip. Write a
   provenance JSON in the new runtime with all hashes.

6. **Back up, then repoint.** Copy every config file that will change into
   `backups\<yyyymmdd>-pre-<name>-v<old>`. Edit all references to the new version, then grep again
   to prove zero old-version references remain in live files. Regenerate derived files (e.g.
   `llama-swap.yaml`) from their source rather than trusting manual edits. Pre-flight:
   syntax-check and import-test the new tree's modules while the old backend is still up.
   **A new engine keeps the old settings:** KV type, context, sampling, reasoning effort. Show old
   and new side by side before the human chooses, also what the new engine sets by itself (`auto`).

7. **Restart what you run on**, the model or DSH, never inside your own turn: the turn ends there.
   - Only a restart: the tool `restart_service`, with a note on what to check and do
     next. It ends your turn and brings you back.
   - Work that needs the service down, such as replacing its files or an A/B: copy
     `templates/restart-watchdog.ps1`, fill in its blocks, start it the way its header says, start a
     background job that waits for its result file, and end your turn. The job wakes you when the
     model is back. If DSH itself has to be down, no job can wake you: tell the human that you go on
     when they write.
   - Keep what the template does: one at a time, start again in `finally`, stop waiting when the
     launch has ended, compare the model id in `/v1/models` (a wrong model also says `/health` ok).
     No deletions in it. Do not poll in the same turn, and do not call it stuck before its own
     deadline: look at the clock with `Get-Date`.

8. **Compare honestly and write a receipt.** Create `<name>-update-<date>.json`: source URL, all
   SHA-256s, changed files, restart evidence (engine path, version log line, cold-start seconds),
   A/B numbers, limitations, rollback steps; bring it up to date when the human has decided. On
   streaming/paging MoE backends run-to-run cache-state variance often exceeds the version delta:
   compare the same arm's repeated runs, and both sessions' allocation log lines (expert cache
   slots, VRAM free), before crediting or blaming the version.

9. **Clean up in the same session, after the new version is proven live**: every model it serves has
   answered, and so have you, the agent, on the new engine. List superseded items
   with sizes. Before deleting an old runtime, verify zero references: live configs, boot
   scripts, scheduled-task DBs, running processes — and confirm the active runtime is
   self-contained (does not borrow libs from the old one). Policy: keep
   EXACTLY ONE prior fallback pair — the previous runtime plus the config backup that points at
   it — and delete everything older: earlier runtimes, orphaned config backups (one whose matching
   runtime is already gone), and the update's Temp staging downloads (hashes are preserved in
   provenance/receipts). Keep bench/receipt artifacts permanently; name your own scripts and logs
   that are left. State each deletion's exact
   target. Each deletion still goes through per-item approval.

## The desktop

- **Models** — `__HOME__\llm-control`: Basalt serves Muse, Qwen4 and Mistral. Each has
  `serve-basalt-<name>.py`, `basalt-<name>-profile.ps1` and `basalt-<name>.json`, and
  `context_preflight.py` names the runtime once more. Runtimes: `runtimes\<engine>-v<ver>\`.
  `serve-swap.ps1 -GenerateOnly -Preload muse` makes `llama-swap.yaml` from them; never edit that by
  hand. Way of a request: gateway :8000 → `handoff-router.py` → `llama-swap` → the server. Stop with
  `stop-model.ps1`, start only with `ask-controls.ps1 start <model>` or on the phone page.

**OpenCode itself:** after every update, the deletion guard must still be in `__HOME__\.config\opencode\plugins`. If the owner lock is installed (`%LOCALAPPDATA%\owner-lock`), also run `node install\guards.mjs apply` in the folder of its project and restart what it names; `node install\guards.mjs check` must then say "has it" for every part. **DSH,** if it is there too, is customised: a bare `npm install -g @deepseek-ai/dsh@<version>` silently deletes its plugins, the deletion guard among them. Its own `software-update` skill says how to do it.

## The laptop

- **Models** — llama-swap at `http://127.0.0.1:8000/v1`, one model at a time, started and stopped only
  with `__HOME__\bin\switch-local-model.ps1 muse | qwen4 | off`; after a change: off, then the
  model. `__HOME__\llm-control\llama-swap.yaml` starts each one as a Strata profile. A trial runs
  as `strata serve --profile <run config> --port 8099` with no other model loaded. `strata.cmd` is in
  `__HOME__\strata`, its engines, prepared files and launch settings in `%LOCALAPPDATA%\Strata`,
  the models in `__HOME__\local-models`. An NVIDIA card takes the CUDA packages, not HIP.
  A launch that says "already installed with these choices" reuses the old settings, whatever you
  changed: `strata models reset <model> --yes` makes it prepare them anew and keeps the files.
- **The desktop's names for models are not yours.** The ids stand in `llama-swap.yaml`, `phone-dsh.patch.yml`,
  `phone-opencode.json`, `chat-agent.patch.yml` and the desktop's `phone-metrics.py`. A new id has to
  reach all of them, and their source is on the desktop: tell its agent.
- **DSH and OpenCode here are copies of the desktop's.** Never update them here.
- Restart the laptop itself only with `restart_laptop`. `winget` here starts installers outside of
  you; your next `winget` call says how one ended.

## Rules

- No deletions without separate per-item approval (`approved_removal`); never bundle a removal into the upgrade.
- Never edit live configs before the backup step.
- Success is proven by: process path on new version + version line in engine log + healthy gateway + post-bench written — not by the download succeeding.
- Report noise and unverifiable claims as such; keep receipts and notes on disk.
