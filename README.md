# OpenCode toolkit

[![CI](https://github.com/IdrisAppliedAIResearch/opencode-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/IdrisAppliedAIResearch/opencode-toolkit/actions/workflows/ci.yml)

Plugins, skills and instructions for [OpenCode](https://opencode.ai), made for local models on a Windows PC, also while nobody is watching.

| Part | What it does |
| --- | --- |
| **Removal approvals** | Nothing is deleted before you agree, one target at a time. Only the agent's own scratch folder is free. |
| **Browser tools** | A browser of its own for the agent, with a policy, your consent for anything that changes something, and a journal. |
| **Research tools** | Search, read and render public pages through one shared queue that respects `robots.txt` and blocked pages. |
| **Delegate** | Gives up to five tasks at once to workers on one local model, and puts the model back afterwards. |
| **Restart** | The agent has OpenCode, its model or DSH restarted, and goes on in the same session by itself. |
| **Compact** | `/compact`, and a filter that keeps old reasoning out of the summary. |
| **Skills** | Scheduled tasks, software updates, a test window with the whole GPU, changing the phone page. |
| **Instructions** | Commands that cannot hang, cleaning up, looking at a user interface before calling it done. |

The browser and the research engine also serve [our plugins for DSH](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/fork). They live here, and only here. [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls) is the page on the phone that starts OpenCode and runs its scheduled tasks.

## Folders

| Folder | Goes to | Contents |
| --- | --- | --- |
| `opencode` | `~/.config/opencode` | Plugins, a command, skills, instructions |
| `tools` | `~/llm-control` | The browser, the research engine, two small plugins |
| `examples` | | Settings for OpenCode that use them |

## Set it up

You need Windows, [Node.js](https://nodejs.org) 24, OpenCode 1.18, and Google Chrome.

1. Copy `settings.example.json` to `settings.json` and fill it in. `live` says where each part goes; leave one empty to skip it. `fill` has the values that stand as `__NAME__` in texts and scripts. Git ignores the file.
2. Install everything, and what the tools need:

   ```powershell
   npm run release             # says what would change
   npm run release -- apply    # copies it, and keeps what it replaces
   cd ~\llm-control\research; npm install
   cd ~\llm-control\browser-tools; npm install; npx playwright-core install chromium
   ```

3. Copy `tools\browser-policy.example.json` to `~\llm-control\browser-policy.json`, and the two examples in `tools\research` to `~\llm-control\research\guidance.txt` and `settings.json`. Change them there.
4. Take over what you want from [examples/opencode.json](examples/opencode.json) and restart OpenCode.

**Restart** needs the folder `app/restart` of [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls) as `~\llm-control\restart`; without it, the plugin offers no tool. Its script `service.ps1` stops and starts things through the page of desktop-controls. If you do not use that, [write your own](https://github.com/IdrisAppliedAIResearch/desktop-controls/blob/main/docs/guide.md#restarting-what-an-agent-runs-on): three verbs are enough. It works for the OpenCode server on port 4096, not for a session in the terminal.

**Delegate** is tied to one setup: it changes the settings of a local model server, restarts it through desktop-controls, and needs a gateway on port 8000 that answers `/handoff/begin`, `register` and `end`. Without them, leave `next27b-handoff.js` out. The skills for software updates and the GPU test window name the scripts that start and stop our models, which are not published. Put yours in.

## Work on it

```powershell
npm install --ignore-scripts
git config core.hooksPath .githooks   # once: check every commit for secrets and private details
npm test                              # everything, about 15 seconds
npm test -- browser --live            # also opens a page in a real browser
node --test tests/browser-live.mjs tests/browser-attacks.mjs   # every attack that has ever worked, about 3 minutes
```

The tests install everything into a made-up home folder first, so they test what you will run.

- One branch per change, small commits that say why, `main` always works. Tag what works: `git tag -a v1.1.0 -m "What is new"`.
- Only committed work can be released. `npm run release -- back` undoes the last release; for older ones: `git switch --detach v1.0.0`, then release.
- Nothing of one PC belongs in a file: use `homedir()` in code, and `__NAME__` with an entry in both settings files elsewhere.
- Put your own names, hosts and addresses in a file called `.private-words`, one per line. Commits that contain them are refused.

## Security

- **These are guards, not walls.** The removal check recognises the usual commands and looks at where a path really leads. An agent that can run any command can still find a way around it. Keep backups.
- **A yes that needs you:** with [owner-lock](https://github.com/IdrisAppliedAIResearch/owner-lock), a removal is only carried out after your Face ID or password.
- **They ask more and never less.** The plugins add three questions: before a removal, before a click that changes something, and when a worker needs permission. All your own rules stay, "deny" above all.
- **`REPLACE_ALL_PERMISSION_RULES`** in `settings.json` is `false`. With `true`, the removal plugin replaces all your rules, those of every agent too, with "allow", and only the three questions remain. Even OpenCode's read-only agents may then write. That is for agents that nobody watches and that may do everything else.
- **The browser policy** is read when OpenCode starts. In every mode it blocks private addresses and password fields. The browser has no way out of its own: everything goes through a small proxy that looks up each name itself, so that redirects, preloading and WebRTC cannot get past it either. Every session has an empty browser. Text from a page is marked as data, but a model can still be misled by it.
- **A search leaves your PC.** It goes to [Keenable](https://docs.keenable.ai/data-privacy) first, a company that lets agents search without an account and stores the queries. If it does not answer, [Mwmbl](https://github.com/mwmbl/mwmbl) is asked, an open source index, and then [Exa](https://exa.ai) if you allow it and give it a key. The order is yours: `search_order` in `settings.json`. Opening a page asks the site itself, under the name `LocalResearchTool`.

Please report a security problem privately, under *Security* → *Report a vulnerability*.

## License

**Dual licensed** by Idris Applied AI Research:

- [AGPL-3.0-or-later](LICENSE): free, for everyone. If others use your version, also over a network, they must be able to get its source.
- A [commercial license](COMMERCIAL-LICENSE.md), if you want to keep your changes private: write to [idrisappliedairesearch@gmail.com](mailto:idrisappliedairesearch@gmail.com).

Pull requests need a short [agreement](CONTRIBUTING.md#contributor-agreement), so that both licenses can cover them. It uses [Playwright](https://github.com/microsoft/playwright) (Apache-2.0), [linkedom](https://github.com/WebReflection/linkedom) (ISC) and [robots-parser](https://github.com/samclarke/robots-parser) (MIT) from npm, which keep their own licenses. This project has no connection with the makers of OpenCode.
