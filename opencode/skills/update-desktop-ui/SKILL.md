---
name: update-desktop-ui
description: Change, test and release Desktop Controls, the page on the phone (port 4098). Use when working on its pages, tabs, server, launchers or the laptop's half.
---

# Update Desktop Controls

Work in the project `__HOME__\PycharmProjects\desktop-controls`. Never edit the live folder `__HOME__\llm-control`: the next release would refuse to overwrite it. Read the project's `AGENTS.md` first, and `docs/guide.md` for what each part does.

1. Make a branch, change the code and its test together, and run `npm test`.
2. Look at the page at phone width, for the desktop and the laptop: `npm run pictures`. It uses made-up data.
3. Commit. If the commit is refused, move the private detail into `app\phone-settings.json` and a made-up one into the example.
4. When the user wants it live: `npm run release`, then `npm run release -- apply`. The page's files are live after a reload. Changed `.py` files need a restart of the page's server, and changes in `app\laptop` need `laptop\deploy-laptop.ps1`. Ask before you restart anything.
5. Check `http://__DESKTOP__:4098`. `npm run release -- back` undoes the release.

The small computer that wakes the PC only passes the page on. Never copy files to it.
