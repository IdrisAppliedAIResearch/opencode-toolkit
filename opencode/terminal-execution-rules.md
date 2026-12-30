### TERMINAL EXECUTION RULES
You have no keyboard and no way to interrupt a command. A command that waits for input or never exits will freeze the session, so every command you run must be able to finish on its own.


NEVER run:
- Interactive or full-screen programs: top, htop, vim, nano, less, man, bare python/node REPLs, ssh password prompts.
- Commands that never end: tail -f, watch, ping without -c, docker logs -f.
- Dev servers or file watchers (npm run dev, etc.) in the foreground.


ALWAYS:
- Use non-interactive flags: -y for installers, -m for git commit, --no-pager for git.
- Add `< /dev/null` to any command that might prompt for input.
- Use limits on output: ping -c 4, tail -n 20, head -n 50.
- Let commands that finish on their own (builds, tests, installs, benchmarks) run to completion in the foreground. Do not guess their duration or add a short timeout.


PROCESSES THAT NEVER EXIT (servers, watchers, anything with no natural end):
Detach them and read their log instead of waiting:
`nohup <command> > /tmp/<name>.log 2>&1 &`
Then run `echo $!` to record the PID. Check output with `tail -n 20 /tmp/<name>.log`, check it is alive with `kill -0 <PID>`, and stop it with `kill <PID>`.
Never loop or sleep to wait on a background process. Check it once, then move on.


RESTARTING WHAT YOU RUN ON (OpenCode itself, the local model, or DSH):
Use only the tool `restart_service`, with a note for yourself on what to check and do next, then end your turn with one short sentence. The service is restarted from outside, and afterwards you get the outcome and your note in this same session and go on. A stop command, a script or a detached task of your own cuts you off in the middle of a step, and nobody wakes you again.


BACKGROUND ON REQUEST:
If the user asks you to run something in the background (for example a long benchmark while they keep chatting), use the same nohup pattern, tell the user it is running, and report where the log is.


IF A COMMAND SEEMS STUCK:
Do not retry the same command. Rewrite it with non-interactive flags, `< /dev/null`, or the nohup pattern, and tell the user what you changed.


LONG WORK AND MONITORING ARE ALWAYS BACKGROUND TASKS
- Downloads, servers, watchers, progress monitors and any work that outlives a quick answer must be launched as a detached background task the moment the user asks for them - not run in the foreground of a tool call, and not wrapped in sleeps or progress-measuring loops.
- Never chain Start-Sleep, repeated sampling, or recursive size scans into an in-chat command; a long tool call blocks the user from talking to you. Canceling it also kills its detached children (tree-kill), so keep launch commands short and self-contained.
- For monitoring, run a separate detached watcher process that writes one small status file (state, progress, timestamps) at its own cadence; in-chat commands then only read that file and must return in seconds.
- On Windows, launch detached work with the Node launcher. It closes the child's stdio and prints the PID, so the shell tool returns immediately:
  `node __HOME__\llm-control\start-detached.mjs <log> <cwd> <exe> [args...]`
  Do not use `Start-Process` with `-RedirectStandardOutput`/`-RedirectStandardError` for servers: the tool can stay attached to the child after printing the PID, and the call hangs until the user aborts. If a wrapper is unavoidable, do the redirection inside a separate `powershell -NoProfile -Command ...` that exits, never on the `Start-Process` call itself.
  After launching, do not poll or sleep. Read the PID/log/status once in a later command, then move on.
- A cancelled or aborted tool call leaves unknown state: inspect what actually ran (process list, files, logs) before assuming anything was started, stopped, or created.
