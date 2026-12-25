# Plan after the December 2026 review

Source: the critical review of 2026-12-22 (performance, integration between Claude
components, overlooked functionality), made on master at `448cb72` (v0.4.1) with Claude
Code 2.1.354. This plan turns its findings into work, in the order it should be done.

## Baseline (measured on JJ's machine, 2026-12-22)

| What | Value |
|---|---|
| `state.json` | 2.0 MB: `cowork.turns` 1.13 MB (300 turns), `cowork.inbox` 0.33 MB, `cowork.artifacts` 0.12 MB (362), sessions 0.12 MB (29) |
| One save (stringify with indent, write, rename) | about 52 ms on the main thread |
| One state push to the window | about 212 KB for sessions and artifacts alone |
| `claude agents --json --all` | 1,594 ms per run, every 5 s |
| `claude attach` clients | 20 processes, 2,387 MB |
| Transcripts | 28 files, 666 MB; first scan of all 3.5 s, later scans 57 ms |
| All-workstreams artifact list (no scan) | 30–62 ms for 786 items |
| Unit tests | 67, run only by the release workflow |

Not measured: how many saves and pushes per minute the running app makes. Phase 0 measures it.

## Order and releases

| Phase | Release | Theme | Size |
|---|---|---|---|
| 0 | 0.4.2 | Measure, protect the data, CI | small |
| 1 | 0.4.2 | State file and state push | medium |
| 2 | 0.4.2 | Polling and background work | small–medium |
| 3 | 0.4.3 | Trust and scope of the Cowork bridge | medium |
| 4 | 0.4.3 | Version skew and updating Claude Code | medium |
| 5 | 0.5.0 | Attach on demand (needs a decision) | large |
| 6 | 0.5.0 | CoaWork steps 2 and 4, a session-side MCP server | large |
| 7 | 0.5.0 or later | Scheduled agents (existing note), outside sessions | large |

Phases 0–2 don't change behaviour and can ship together. Phase 3 changes what a linked
task may do, so it needs JJ's answers first (see Decisions). Phase 5 changes DESIGN.md §7.2.

---

## Phase 0: measure, protect the data, CI

**0.1 Counters.** Count saves, pushes, their bytes and their time, and which caller asked
(`statusLine`, a hook name, git, billing, cowork). Shown in a hidden diagnostics panel
(Ctrl+K → "Diagnostics") and written to `events.jsonl` once a minute.
- Files: `main/store.js`, `main/main.js` (`pushState`), `main/sessions.js` (`changed(reason)`).
- Done when: ten minutes of normal use gives saves/min, pushes/min and the top three callers.
  These numbers become the "before" of phases 1 and 2.

**0.2 Backups of the state.** Before the first save of each day, copy `state.json` to
`data/backups/state-YYYY-MM-DD.json`; keep 14. Also copy before any migration that changes
the shape (`version` bump). A state file that fails to parse is kept as
`state.json.corrupt-<time>` and the newest backup is offered, instead of starting empty
(`store.load` returns an empty state today and the next save overwrites the bad file).
- Files: `main/store.js`, `main/main.js` (a dialog at start).
- Tests: a corrupt file is kept and the backup is loaded; rotation keeps 14.

**0.3 CI on push and pull request.** A second workflow runs `npm ci` and `npm test` on
`windows-latest` for pushes to master and for pull requests. The release workflow keeps its own run.
- Files: `.github/workflows/test.yml`.

**0.4 `events.jsonl` rotation.** At start, a file over 5 MB becomes `events.1.jsonl` (one
generation kept). Appends become asynchronous (a write stream).
- Files: `main/store.js`.

---

## Phase 1: the state file and the state push

Goal: a save under 5 ms and under 300 KB; no save and no full push for a statusline tick.

**1.1 Cowork history out of `state.json`.** Turn text and responses, and inbox message
text, move to `data/cowork/turns.jsonl` and `data/cowork/inbox.jsonl` (append-only, one
record per line, compacted at start when over the keep limits). `state.cowork.turns` and
`.inbox` keep only what is not finished: turns that are not terminal, unread messages.
`polycli_read` of a finished turn reads the file (an index of id → offset in memory).
- Migration: at the first start, existing turns and inbox go to the files (after backup 0.2).
- Files: `main/cowork.js`, new `main/coworklog.js`, `main/store.js`.
- Tests: a finished turn is read back after a restart; idempotent `client_ref` still finds
  an old turn; migration keeps every turn; the inbox still gives each message once per link.

**1.2 Volatile values are not saved.** `s.context`, `planUsage`, `s.header` values that the
statusline repeats, `bgState`, `lastOutput`: a change to these alone does not call
`store.save`. `changed()` takes a flag: `changed({ persist: false })`.
- Files: `main/sessions.js`, `main/billing.js` (its 5 s tick saves while the timer runs:
  save once a minute instead, and on quit).

**1.3 Compact JSON, asynchronous write.** No indent; `fs.promises.writeFile` then rename,
one write in flight at a time, the last state wins; `flush()` on quit stays synchronous.
- Files: `main/store.js`. Tests: two saves in a row write the last one; quit flushes.

**1.4 Patches instead of full pushes.** Two channels: `state` (the full snapshot, as today,
for structural changes) and `patch` (`{ sessions: { id: { context, header, state… } },
planUsage }`). A statusline tick, a git line and a billing tick send a patch. The renderer
applies it and redraws only the pane header, the rail row and the usage meter it touches.
- Files: `main/main.js`, `main/sessions.js`, `preload.js`, `renderer/app.js`
  (`render()` split into `renderRail`, `renderPaneHead(id)`, `renderUsage`; the functions exist).
- The full snapshot drops what the window doesn't draw: `cowork.artifacts` (the Cowork
  dialog asks for its own list when it opens), session `documents` and `links` (the
  Artifacts view asks the main process already).
- Tests: a smoke check that typing in a pane during a busy session in another workstream
  does not rebuild the rail (a counter on `renderRail`).

**1.5 Guard.** The diagnostics of 0.1 show the result. Target on the same ten-minute
session: saves/min down by at least 90%, bytes pushed/min down by at least 90%.

---

## Phase 2: polling and background work

**2.1 Adaptive session poll.** Hooks report most transitions; the poll is the safety net.
- 5 s only while a lifecycle action is settling (launch, respawn, reopen: the existing
  `opAt` window) or a session is `starting`/`detached`.
- 20 s otherwise; 60 s when the window has been hidden or unfocused for five minutes and no
  session is busy.
- `pollSoon()` stays, so an action is still seen at once.
- Files: `main/sessions.js` (`schedulePoll`). Tests: the interval chosen for each case;
  a session that ends without a hook is still closed within 60 s (three polls rule kept).
- Ask upstream (not in our hands): a watch or stream mode for `claude agents --json`.

**2.2 Git refresh only where it shows.** Today every open session's folder is refreshed
when its line is 20 s old. Refresh the folders of the active workstream (and split panes)
at 20 s, the others at 120 s, and at once on a `Stop` or `PostToolUse` hook (already done by `gitSoon`).
- Files: `main/sessions.js` (`pollOnce`).

**2.3 Transcript scan cache on disk.** `Artifacts.scans` (offset, links, documents per
transcript) is saved to `data/artifact-scans.json` after a scan and loaded at start, keyed
by path and checked against the file size (smaller means rewritten: scan again).
- Files: `main/artifacts.js`. Tests: a second start reads only the new bytes.

**2.4 Palette search.** One index per search session: the prompt files and boards are read
when the palette opens with `?`, not on every keystroke; the artifact list is reused for
5 s (the cache `item()` already has).
- Files: `main/main.js` (`search`), `main/sessions.js` (`prompts`).

**2.5 Terminal output to hidden panes.** Batch `pty:data` per terminal in 8 ms frames, and
for a terminal with no pane mounted, don't send at all (the main process keeps the
scrollback and replays it on mount, as today).
- Files: `main/main.js`, `main/ptyclient.js`, `renderer/app.js` (tell main which terminals are mounted).
- Risk: a pane mounted mid-frame must not miss or repeat bytes: replay carries the total
  count (`pos`), and the renderer drops data below it. The `redraw` smoke covers this.

---

## Phases 0 to 2 as built (0.4.2, 2026-12-22)

Built on branch `perf-0.4.2`. Where the build differs from the text above:

- **1.1** The history is two whole files (`data/cowork-turns.json`, `data/cowork-inbox.json`),
  not JSON lines: turns change in place (state, response), and 1.1 MB written only when a
  turn changes is cheap. They are written 400 ms after a change, only if the content differs.
- **1.3** The writes are synchronous again. Asynchronous writes made the app hang at exit
  more often in the smoke runs (3 exits in 6 against 5 in 6 before), and with the history
  out a write takes about 5 ms.
- **1.4** One `patch` kind: the views of the sessions concerned and the plan usage. The
  window redraws the panes and the usage meter, not the rail, tabs or views. Other changes
  are still a full push; the full push no longer carries each session's documents and
  links, and of the Cowork history only what the workstreams on screen list.
- **2.3** An entry of the cache is trusted for the same file only (its creation time).
- **2.4** No index: the prompt history of a session is kept in memory until its file
  changes. The artifact lists were already in memory.
- **2.5** A terminal subscribes when it asks for its scrollback and unsubscribes when its
  pane is disposed; no byte counts were needed, because output before the subscription
  is in the scrollback and nothing of it is queued.

Measured on a copy of the real state (2026-12-22), before → after:

| | before | after |
|---|---|---|
| `state.json` | 2.0 MB | 0.33 MB |
| One save | 52 ms | about 5 ms |
| Saves for a status line, git or poll change | 1 each | 0 |
| Full push | 212 KB | 97 KB |
| Update for a status line change | 212 KB, whole window redrawn | 2.5 KB, panes redrawn |
| `claude agents` | every 5 s | every 20 s (5 s settling, 60 s hidden and idle) |

Corrections to the text above, from polywatch's review of this plan (2026-12-23):

- "Phases 0–2 don't change behaviour" was wrong: 0.2 adds a message at start, 1.4 trims
  what the window is sent, 2.5 stops sending output for terminals that are not mounted.
  No feature was removed, but they are changes a user can meet.
- 1.1 "keep limits": the limits are the ones that existed (the last 300 turns, 500
  messages or 30 days); the move keeps every record the old state held.
- 2.1 test "closed within 60 s": as built, the first poll that finds a session ended
  switches to 5 s, so the bound is one poll interval plus 10 s: 30 s with the window
  shown, 70 s when it is hidden and nothing runs.
- 2.1 and phase 5: the 5 s poll applies to a `starting` or `detached` session only while
  a client is attached to it. Sessions left detached on purpose (phase 5) do not count.

Not measured yet: the per-minute counters on a real ten-minute session (target 1.5). They
are in Ctrl+K → Diagnostics once 0.4.2 runs.

---

## Phase 3: trust and scope of the Cowork bridge

**3.1 Provenance on every relayed prompt.** The first line a session sees becomes
`[polycli t_… · from Cowork task "<title>" · approved by you in polycli | allowed by policy]`.
Text inside the prompt that claims an approval ("JJ approved…") is then distinguishable
from polycli's own statement, which only polycli can write.
- Files: `main/cowork.js` (`prefixFor`).

**3.2 Words that always ask: not built.** Decided 2026-12-22: a relayed prompt that says merge, push, tag or deploy follows the workstream's policy and auto mode like any other. The provenance line of 3.1 is what tells a session whether the user approved it.

**3.3 Link scope.** A link is approved for one workstream. Step 1 let it file artifacts
under any workstream and list all of them. Make it explicit: the link gets
`scope: 'workstream' | 'artifacts-all'`. Without `artifacts-all`, `workstream: "all"` and
another workstream's name are refused with a message that tells the task to ask the user.
The Cowork dialog shows the scope and a switch. The existing link `L93f638a0` is migrated to
`artifacts-all` (it is in use for the backfill); new links start at `workstream`.
- Files: `main/cowork.js`, `renderer/app.js` (Cowork dialog). Tests for both scopes.

**3.4 Delete an artifact.** Row action **Remove from the list** (registered artifacts
only; a session-made file is not deleted, its record is), multi-select with a count, and
a bridge tool `polycli_remove_artifacts` (ids; needs the same scope as adding). The cap
error stops telling the user to clean up with nothing to do it with.
- Files: `main/cowork.js`, `main/main.js`, `renderer/artifactsview.js`, `bridge/` (0.3.3).

---

## Phase 4: version skew and updating Claude Code

**4.1 The bridge says its version.** Every bridge call carries `bridgeVersion` (read from
its manifest). polycli compares it with the version packed in the app: older → a line in
the Cowork dialog and one notice in the bar, "The Cowork extension is 0.3.1; 0.3.3 is
ready: Install or update…". An unknown op answers "polycli is older than this extension:
update polycli", and an unknown tool answers the reverse.
- Files: `bridge/server/index.js`, `main/bridge.js`, `main/cowork.js`, `renderer/app.js`.
- `npm start` from source packs the extension when `bridge/` is newer than `out/*.mcpb`
  (the manual `bridge:pack` step cost three rounds in December).

**4.2 Claude Code version.** Top bar: the installed version (`claude --version`, read at
start and after an update) and, from a check every 6 h, whether a newer one exists.
**Update Claude Code** (button and Ctrl+K) runs `claude update` in a visible shell tab.
After it, each session whose header shows an older version gets "Restart to use <version>",
with **Restart all** (the restart-when-idle path exists).
- Files: `main/claude.js`, `main/sessions.js`, `renderer/app.js`, `renderer/palette.js`.
- Optional setting, off by default: update by itself when every session is idle.

---

## Phase 5: attach on demand (decided: the default)

Today every open session keeps a `claude attach` client (about 120 MB each) so the bridge
can paste at any time. Proposal:
- A session is attached while its pane is mounted, while a bridge turn is queued or
  running for it, and for 10 minutes after either.
- Otherwise it is `detached`: the header, state and git line keep working from hooks, the
  statusline and the poll; opening the pane or queueing a turn attaches (1–2 s).
- Decided 2026-12-22: this is the default. A Cowork request (a turn queued for the session) attaches it by itself; nobody has to open the pane first.
- A setting keeps today's behaviour ("Keep every session attached").

Costs: the first bridge turn to a cold session waits for the attach; the "quiet for 3 s"
readiness rule (§4) runs more often; `redraw` and `bridge` smokes must cover a cold start.
Changes DESIGN.md §7.2 ("The PTY stays attached in the background"). Expected saving on the
baseline: about 2 GB with 20 sessions of which 3–4 are in view.

---

## Phase 6: CoaWork steps 2 and 4, and a session-side MCP server

**6.1 `WORKSTREAM.md`** (step 2c): one context file per workstream folder, read and
appended through the bridge (`polycli_context_read`, `polycli_context_append`), only that
file, with a link in the workstream header. Decide whether sessions get it through
`--append-system-prompt` or an `@WORKSTREAM.md` line in the project's CLAUDE.md.

**6.2 Linked Cowork tasks beside the sessions** (step 2d): the task reports title, state
and last activity (`polycli_task_status`, called by the task; the bridge can't see Cowork);
the rail shows them under the sessions with the time of the last report.

**6.3 A polycli MCP server for sessions.** `claude --bg` accepts `--mcp-config`. Each
session gets a small stdio server with: post a message to the linked Cowork task (replaces
`node "$POLYCLI_POST"`), register an artifact with topics, read the workstream context,
list the sibling sessions. The shell command stays for sessions started before it.
- Risk: one more process per session (measure it; it must be far below an attach client).

**6.4 One artifact store.** Session-made items become records when first seen (not only
when given a topic), so the list is one store with one key and the merge on every read
goes away. Needs the scan cache of 2.3.

---

## Phase 7: later

- **Scheduled agents**: `docs/design/v0.5-scheduled-agents.md`, unchanged.
- **Sessions started outside polycli**, read-only: `claude agents --json` lists interactive
  sessions too. A "Not in polycli" group per folder, with **Adopt**. A stated non-goal in
  DESIGN.md §2: confirm before building.
- **Per-model priors for the review light** and weighting of findings found by two methods
  (from the over-editing paper).
- **Renderer unit tests**: the pure parts of `app.js` (tab plan, split plan, header lines)
  move to modules that `node --test` can load.

---

## Decisions (JJ, 2026-12-22)

1. **3.2 always-ask words: no.** Not built.
2. **3.3 link scope: yes.** New links are scoped to their workstream, with a switch for artifacts in all workstreams; the backfill link keeps the wide scope.
3. **Phase 5: attach on demand is the default**, and a Cowork request attaches the session.
4. **6.1 how sessions read `WORKSTREAM.md`: open.** Recommendation when phase 6 starts: an `@WORKSTREAM.md` import line in the project's CLAUDE.md, because it also works for sessions started outside polycli and survives a restart without new flags; polycli offers to add the line and never edits CLAUDE.md silently.
5. **Phase 7 outside sessions: open.** The non-goal stays until decided; nothing in phases 0–6 depends on it.
6. **Release cut: agreed.** 0.4.2 for phases 0–2, 0.4.3 for 3–4, 0.5.0 for 5–7.

## What this plan does not touch

Prompt delivery by paste (no cleaner route exists in Claude Code 2.1.354: there is no
`send` command), the hook set, the permission profiles, the board and tests views.
