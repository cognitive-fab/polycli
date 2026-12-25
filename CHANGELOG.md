# Changelog

## 0.4.5 — 2026-12-26
- **Run a command Claude asks you to run.** When a session's reply gives you a command (`git -C … pull --ff-only`, a block of shell lines), it appears under the session's header with a ▶ button. A click runs it in a shell in the session's folder and shows the output and the exit code; **Send to the session** types the result back to Claude. No more copy and paste into a terminal. See Help: "Commands Claude asks you to run".

## 0.4.4 — 2026-12-25
- **"Needs you" goes away once you have answered.** After a permission prompt was answered the session stayed on "Needs you" (pill, rail and the attention bar) until the whole turn ended, because Claude Code fires no hook for the answer. polycli now asks Claude Code shortly after you type in such a session, and puts it back on "Working" when Claude says twice that it works again.
- **Findings badges and subagent worktrees.** A finding on a file in another worktree of the repository (a subagent's, for example) was looked for in the session's own folder only, never found, and so counted for good. It is now looked for where the review saw it; a file that is gone from there no longer counts either.
- The "Needs you" tag of the attention bar has white text in the light theme.

## 0.4.3 — 2026-12-24
- **Findings badges reset when the file is fixed.** A polywatch finding stopped counting only when you marked it Real or False alarm, or when polywatch itself saw a later turn of the same session change the file. A fix polywatch did not review (after a `/code-review`, by hand, in another session) left the badge as it was. Now a finding whose file changed on disk since it was found no longer counts; it stays in the list, marked "file changed since", until you rate it.
- The amber findings badge has white text in the light theme.
- A state file that exists but cannot be opened at start (held by another program) is no longer replaced: polycli says so and saves nothing until it is started again.

## 0.4.2 — 2026-12-22
- **Lighter on the machine.** polycli wrote its whole state file (2 MB on a long-used install) and redrew the whole window on every status-line update of every session. Now: the status line, the git line and the check on Claude Code's sessions no longer save anything; they send the window a small update for the sessions concerned, and only the panes are redrawn. The state file is written compact, and the history of the Cowork bridge (prompts, responses, messages) moved out of it to `data/cowork-turns.json` and `data/cowork-inbox.json` (done once at the first start, after a copy of the old state is kept in `data/backups`).
- **Fewer questions to Claude Code**: `claude agents` is asked every 20 seconds instead of every 5 (every 5 while a session starts, stops or was interrupted; every 60 when the window is hidden and nothing runs). The git line of workstreams that are not on screen is refreshed every 2 minutes.
- **Terminal output** is sent to the window in frames of 8 ms, and only for the terminals the window shows.
- **Artifacts**: what the transcripts held is remembered between starts, so the first list reads only what was added. The palette search no longer reads every session's prompt history on each keystroke.
- **Your data is protected**: a copy of the state is kept once a day in `data/backups` (14 days). A state file that cannot be read is no longer replaced by an empty one: it is kept as `state.json.corrupt-…`, the newest backup is loaded, and a message says so. `events.jsonl` starts again past 5 MB.
- **Diagnostics** (Ctrl+K): saves, updates sent to the window, terminal output and questions to Claude Code, per minute, and what asked for them.
- Unit tests run on GitHub at every push to master and every pull request.

## 0.4.1 — 2026-12-16
- **Bridge extension 0.3.2**: after updating, use **Install or update the extension…** in the Cowork dialog and restart Claude desktop to get the new artifact tools.
- **CoaWork: topics and search for artifacts.** The Artifacts view shows this workstream or all of them, with a search (`topic:`, `kind:`, `ws:`, `since:`), topic chips, saved searches, **Topics** and **Move…** on each row and **Manage topics…** (rename, merge, delete). The Cowork bridge (extension 0.3.2) sets topics (`topics` on `polycli_add_artifact(s)`), searches them (`polycli_list_artifacts` `topic` / `search`) and lists them (`polycli_list_topics`). Also from CoaWork step 1: a Cowork task's session name goes to the open session when a closed one has the same name; `polycli_list_artifacts` and `polycli_add_artifacts` register and dedupe artifacts in bulk. Design: `docs/design/coawork-artifacts.md`.
- **Justify the diff**: from the code-review light's dialog or Ctrl+K, Claude says why each change in its diff is needed and lists those it can't justify (unrequested changes, debugging leftovers, unneeded guards), changing nothing. Adapted from the pre-submit diff audit in Goel et al., *How Much Do Coding Agents Over-Edit, and Why?* (arXiv 2611.34875).
- The code-review light, in a project without polywatch, counts changed lines of code only: tests, docs, lockfiles and generated files no longer turn it orange.
- **Browse plugins**: ⚙ Settings → Plugins and skills → **Browse plugins…** searches the official plugin directory (and the marketplaces you added) and installs a plugin, by default for this workstream only (off in Claude, On here).
- **Repeated messages in a Claude pane fixed**: after switching away from a workstream and back, a long-running session's pane could draw Claude's screen into the scrollback over and over (the same lines repeated, leftovers after a resize), and the wheel scrolled those copies instead of Claude's transcript. The pane is rebuilt from the last 256 KB of output, which no longer held Claude's switch to its full-screen mode; polycli now keeps those modes and replays them first.

## 0.4.0 — 2026-11-26
- **Plugins and skills per workstream**: ⚙ Settings → Plugins and skills switches plugins on or off for a workstream (with the tokens each adds to every request) and sets each of your own and the project's skills to on, name only, only when typed, or off; copy one of your skills into the project.
- **MCP servers and permission profiles per workstream**: ⚙ Settings → MCP and permissions switches MCP servers off, picks a permission profile (Standard, No publishing, Careful, Live systems; editable in ⚙ → Edit profiles…) and adds the workstream's own deny, ask and allow rules and permission mode. The project's saved "always allow" rules are listed, and those holding a password or key, or allowing a whole tool, can be removed.
- **Context meter and hand-off**: each session header shows how full the context is, and the top bar your plan's 5-hour and weekly usage. Near full: **Compact**, or **Hand off** to a new session from a note Claude writes and you can edit.
- **polywatch in polycli**: confirmed findings with no outcome show as badges on sessions and workstreams, with **Real** / **False alarm**; and a **code-review light** per session asks for a `/code-review` only where polywatch can't cover the code (gaps in its checks, interactions across turns or parallel sessions, open defects, fragile areas), red only at push time, learning per project from what reviews find.
- **Worktrees view**: every worktree of the repository, merged (in git or by its GitHub PR), changed or in use, with **Remove** and **Clean up merged**; a branch is deleted only when its work is merged.
- **Command palette**: Ctrl+K / Ctrl+Shift+P to jump anywhere or run a command, `?` to search prompts, artifacts and cards; global hotkey Win+Alt+C.
- **Auto-update** from GitHub Releases (Restart now, or Update when I quit), built by a GitHub Actions workflow on a version tag; and **Export / Import** of settings to set up another PC.
- Workstream settings are now in tabs (General, Environment, Plugins and skills, MCP and permissions). A changed setting shows a notice above each session, with **Restart all**; a session Claude is working in restarts when it is done.
- Artifacts: a Markdown artifact's images next to it now load; a transcript line still being written is no longer skipped for good; overlapping list loads can't show an older list.
- **Artifacts view**: per workstream, the claude.ai artifacts its sessions published, the documents they wrote and what its Cowork tasks reported, in one list that updates as they report. Click one to open it inside polycli: web pages in a built-in viewer (sign in to claude.ai there once), local HTML, images and Markdown beside the list.
- **Windows installer**: `npm run dist` builds `polycli-Setup-‹version›.exe` (for you only by default, no administrator rights; Start menu and desktop shortcuts, updates in place, keeps your data on uninstall) and a zip to run without installing. A check after each build confirms the icon, the version and that the packaged app runs (window, hooks, help, bridge extension, a shell).
- **polycli has its own icon** (window, taskbar, installer, shortcuts).
- At startup, polycli says if **Claude Code or Node.js is missing** from PATH, instead of sessions that silently never report their state.
- **Cowork requests open as a dialog** (one at a time; **Later** leaves them in the bottom bar), and an **auto mode** (⚙ settings, or the box in the dialog) accepts them without asking: links to a workstream the task names, and prompts (those starting with a command character still ask).
- **No more "Assertion failed … conpty.cc" crash**: node-pty 1.1.0 kept its terminal list without a lock, so terminals ending at the same moment (after a reboot, or several closing together) could trip an assertion that froze every terminal. polycli now uses node-pty 1.2.0-beta.18, which guards it.
- **After a reboot**, sessions whose background process ended are started again (same conversation) instead of being reattached in a loop.

## 0.3.0 — 2026-11-10

### Workstream views
- **Main / Board / Architecture / Docs / Tests** above the tabs switch what the selected workstream shows.
- **Board**: a Kanban board (Ready, Doing, Done). Each card has its own chat with headless Claude, which can talk the task through and write a functional spec, a tech spec or a literature search into `docs/cards/<card>/`; the documents open in Docs. Cards live in `.polycli/` in the project.
- **Architecture**: the archlens diagrams in `docs/architecture/` (or `architecture/`) as tiles, opened in a viewer, with the architecture document.
- **Docs**: `docs/` as tiles with folders; Markdown preview and editing (Ctrl+S, asks before overwriting a file changed on disk); HTML and images in the viewer.
- **Tests**: runs the project's `test*`, `check*`, `verify*`, `smoke*` and `ci` scripts (also in `app/` or `packages/*`) and shows tests, passed, failed, skipped, failing names, live progress and a history.

### Center
- **One, two or four panes** (▢ ◫ ⊞): each pane shows its own workstream and tabs; the same workstream in two panes shows two of its sessions or shells.
- **Notifications at the bottom**: a bar lists the sessions that need you or ask a question (with **Show**), and Cowork link requests and prompts to approve.
- **✋** replaces the status dot of a workstream, session or tab while a session waits on your answers.

### Shells
- **WSL and SSH shells**: **+ Shell** asks for PowerShell, a WSL distribution, or SSH (host, user, key, port; hosts from `~/.ssh/config` are suggested, and a pasted `ssh -t -i … user@host` command is understood). `~` in the folder means the remote home.
- **Pinned shells**: a command run whenever polycli starts (and on ▶ Run), optionally after another shell is ready: a text in its output, a port that answers, or its command finished.
- **+ Mistral** opens Mistral Vibe (`vibe`) in a tab.

### Claude sessions
- New sessions start with **Remote Control** on, so they can be continued from claude.ai/code or the Claude mobile app (a remembered box in the New session dialog; off for API-key, gateway and cloud-provider setups).
- **Selecting past the edge** of a Claude pane scrolls the transcript and keeps growing the selection; Ctrl+C copies all of it. The wheel clears a selection.
- **Prompt list**: blocks Claude Code writes into the conversation as XML (a `<task-notification>` when a background task ends, and the like) show by name with their status and gist, and the hover card shows their fields, with long ones as Markdown.
- **Time and tokens** per workstream: this week's Claude time and output tokens (resets Monday 07:00), and for billable workstreams your own time, with monthly history and CSV.

### Cowork bridge (extension 0.3.0)
- **`polycli_inbox`**: a CLI session sends a message to the linked Cowork or Claude Design task with `node "$POLYCLI_POST" "…"`; the task reads it with the new tool.
- A relayed prompt is no longer submitted before its text has landed (it could reach Claude as its header line alone).

### Fixes
- Sessions launched while polycli inherited `FORCE_COLOR` looked failed while they ran; the output is now read without color codes, and such sessions are adopted on start.

## 0.2.0 — 2026-11-06
- Prompt list beside each Claude session; start polycli at sign-in.
- Paste images and files into a pane as paths.
- Archive workstreams; Cowork prompts interrupted at a permission prompt are settled.
- The Cowork bridge; in-app help with screenshots.
- Git line with Commit / Push / Deploy in the session header; light mode.
- A session followed into a git worktree; workstream environment variables and the Keys view.
