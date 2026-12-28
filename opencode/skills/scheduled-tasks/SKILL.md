---
name: scheduled-tasks
description: Create, inspect, update, pause, resume, or run scheduled local agent tasks shown in Desktop Controls. Use whenever the user asks to schedule, repeat, run later, or automate an OpenCode assignment.
---

Use the desktop scheduler, not Windows Task Scheduler or a sleeping model process.

CLI: `python __HOME_SLASH__/llm-control/scheduled-tasks.py`

1. Run `list` first. Prefer updating the intended existing task over creating duplicates.
2. Resolve a self-contained prompt, an existing absolute local working directory, and a schedule from the user's request. Default time zone is __TIME_ZONE__. Ask only when the time or assignment is materially ambiguous.
3. Pass JSON to the CLI on stdin using `--file -`; do not leave task-definition JSON files in the working directory. The JSON contains `title`, `prompt`, `directory`, `model` (next or 27b, default next), `schedule`, and a newly generated UUID `request_id`. Keep this same UUID when retrying an uncertain create response.
4. Run `create --file -` or `update --file -` (update also needs `id`). Only report a task as scheduled after the CLI confirms its saved ID and next_due. Convert next_due to the requested local time when reporting it.

Schedules:
- One time: `{"type":"once","at":"2027-01-05T09:00:00+00:00"}` (must be future; explicit UTC offset).
- Daily: `{"type":"daily","time":"09:00","timezone":"__TIME_ZONE__"}`.
- Weekly: `{"type":"weekly","time":"09:00","days":[0,1,2,3,4],"timezone":"__TIME_ZONE__"}` (Monday=0, Sunday=6).
- Fixed interval: `{"type":"interval","minutes":60}` (minimum 5 minutes, measured from creation/last due check).

Other commands: `pause <id>`, `resume <id>`, `run-now <id> --request-id <UUID>`. Pause cancels queued occurrences but never interrupts a running session. A completed one-time task can run-now or be updated to a future time. `list` includes saved task definitions and the latest 100 run records, session IDs, results, and errors.

The scheduler runs while the PC is awake and signed in. After sleep/offline time it coalesces missed occurrences to one run per task. Runs are sequential; existing chats and worker batches take priority before a job begins. If a model is already loaded, the run uses that model and leaves it running. The requested model is the cold-start preference. If the scheduler starts the model, it stops it afterward only when ownership and idle state are confirmed and no other chat used it. OpenCode stays on for viewing results.

Each task owns one persistent OpenCode build session in its saved directory. Every scheduled run and user reply continues that same chat with its history, normal model context limits, automatic compaction, permissions, and normal tools. The first run or first user reply creates the session. Changing the folder afterward requires creating a new task. Do not promise approval-free execution: requests needing approval appear directly inside the task conversation in Desktop Controls → Tasks, where the user can approve or deny. Do not grant blanket permissions, embed secrets in prompts, schedule model-control commands, or start recursive schedules. When asking the scheduler to write artifacts, include the output folder and desired filename in the saved prompt.

Desktop Controls: http://__DESKTOP__:4098 → Tasks. The phone browser can be closed; it does not run the clock. Each task card opens its saved conversation directly in Desktop Controls, including model output, tool activity, a reply composer, Stop, questions, and approval controls. Interrupted runs are never automatically replayed because they may already have changed files.

Desktop Controls also supports full task management directly in Tasks: Add task opens the form, and each card’s menu has Edit and Delete. Edit preserves the saved conversation and does not reset an unchanged schedule. Delete removes task/run records and the owned OpenCode conversation and child chats; generated files stay in their working folder. Active runs must finish or be stopped before editing or deletion. Failed chat cleanup remains visibly paused and can be retried.
