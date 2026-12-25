# polycli

Only what the code does not say. The design is in `docs/design/`, the history in `CHANGELOG.md`.

## Checking a change

- Unit tests: `cd app && npm test`. One file: `node --test src/main/__tests__/<name>.test.js`.
- A smoke test starts the real app and a real Claude session: `cd app && npm run smoke -- <mode>` (modes are the `run…` functions in `app/src/main/smoke.js`, for example `ui`, `patch`, `bridge`, `polywatch`). It takes one to three minutes; a timeout while the session starts is usually worth one retry.
- A smoke rewrites `app/resources/help/cowork-approval.png` and can leave `app/pw-smoke-*` behind. Restore the first with `git checkout --`, delete the second, before committing.
- "Tests pass" is not the check for a change to the window: run the smoke that covers it.

## Releasing

- The user runs polycli from the main checkout (`electron .` in `app/`). A fix reaches them only after a merge to master, a `git pull` there and a restart: say so when reporting a fix.
- Merge to master and push a tag only when the user says so. Never force-push.
- A release is a `v*` tag: `.github/workflows/release.yml` builds it. Before tagging, bump `app/package.json` and `app/package-lock.json` (two places) and add the `CHANGELOG.md` entry.

## Working in this repository

- Work in a worktree under `.claude/worktrees/`, never in the main checkout: other sessions and the running app use it.
- `docs/design/v0.4.md` is the user's document: do not edit it.
- To patch a file with a script, write the script to a file and run it. A shell heredoc turns `\n` inside a string into a real newline and breaks the JavaScript it writes.
- polycli never writes under `~/.claude` or `%APPDATA%\Claude` itself (`app/src/main/paths.js`). Keep it so.
- A polywatch finding is a claim to check against the code. Fix it if it holds, then record the verdict with polywatch's `outcome` command.
