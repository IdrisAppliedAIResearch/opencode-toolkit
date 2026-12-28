# For agents working in this repository

Plugins for OpenCode and the tools they share with DeepSeek Harness. Read `README.md` first.

- **The agents that use this are running.** Never edit an installed copy. `npm run release` shows the difference. Release, restart and push only when the user asks.
- **Nothing of one PC in a file.** In code use `homedir()` or `import.meta.dirname`. In settings, scripts and texts use `__NAME__` and add the name to `settings.example.json` with a made-up value, and to `settings.json`.
- **Made-up data only** in tests and commit messages. The commit check refuses private details and secrets. Never skip it with `--no-verify`.
- A guard must fail closed: when it cannot tell, it refuses. Every change to removals, consent or the browser policy needs a test that tries to get around it.
- A plugin file may only have a default export. Anything else stops OpenCode from loading it.
- `tools` is used by two harnesses. After a change, raise the version in `fork/tools.json` of the project dsh-idris and run its tests.
- Texts for the model cost context in every session. Keep them short.
- Work on a branch and commit every finished step with a message that says why. Run `npm test` first. Tag versions that work.
