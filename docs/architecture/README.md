# polycli architecture

A Windows desktop app that keeps many Claude Code sessions organised by workstream, shows each in a terminal pane, and lets Cowork tasks hand work to them under the user's control.

Analysed at [`1f7ec4a`](https://github.com/cognitive-fab/polycli/tree/1f7ec4ac1192865f2fc82325ce728530a417a034).

**Read from.** app/src/main (code); app/src/renderer and app/src/preload.js (code); bridge/server/index.js and bridge/manifest.json (code); app/resources/bin (code); docs/design/plan-after-review.md (document); docs/design/coawork-artifacts.md (document); Development sessions of December 2026 (conversation).

> Generated from the analysis by archlens. Edit the analysis, never this file.

## What this architecture answers

### The parts of polycli

**What are the parts of polycli and how do they talk to each other?**

polycli looks like a terminal with tabs, but the sessions in it are not its children: they belong to Claude Code and keep running without it. Most of the design follows from that one fact. This view shows the processes involved and the channels between them.

One main process holds all state. The window only draws what it is sent and asks for things by name. Claude sessions run under Claude Code's own background service: polycli starts them with the claude CLI, shows each through an attach client in a separate terminal process, and learns what they do from hooks that report to a named pipe.

[Open the diagram](overview.architecture.html). 7 components.

| Component | Responsibility |
|---|---|
| **Window** | Presents the state it is sent as a rail of workstreams, terminal panes and views. |
| **Preload bridge** | Exposes to the window the few functions it may use to talk to the main process. |
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |
| **State file** | Keeps polycli's state on disk, with a daily backup, and refuses to replace a file it could not read. |
| **Claude Code CLI** | Starts, lists, stops and respawns Claude's background sessions when polycli asks. |
| **Claude session** | Does the work: one Claude Code conversation that keeps running whether or not polycli shows it. |

**Deliberately not shown.** The terminals and the hooks, which the narrative introduces, are drawn in 'A keystroke and its echo' and 'How polycli knows what a session is doing'. The Cowork bridge, artifacts, the review light, the board, billing and the updater have views of their own.

#### The long read

Start at the window. It is a web page with no access to the machine: everything it can do goes through the preload bridge, which exposes a handful of functions. One of them, `call`, carries every request by name ('newSession', 'artifactList', …) to the app shell in the main process. In the other direction the shell sends the window its state, small patches, and terminal output.

The app shell is thin. It builds the other parts at start and routes requests to them. The part that matters most is the session manager, which owns the list of workstreams, sessions and shells and decides the status of each (starting, idle, working, needs you, closed). Whenever something changes it says so, and the shell forwards the change to the window. What must survive a restart goes to the state file.

A Claude session is started with `claude --bg`: Claude Code's background service runs it, and polycli gets back an id. To show the session, the manager asks the terminal client to run `claude attach <id>` in a pseudo-console. The pseudo-consoles live in a separate process, the terminal host, so reloading the window does not kill them; the terminal client keeps the last 256 KB of each terminal's output so a pane can be redrawn at any time.

How does polycli know what a session is doing? Each session is started with a settings file polycli wrote for it. That file tells Claude Code to run a small helper script at each hook (a prompt was submitted, a tool ran, the turn stopped) and for the status line. The helper sends one line to a named pipe, where the hook pipe hands it to the manager. Because a hook can be missed, the manager also asks `claude agents` from time to time and corrects what it shows.

Note what is absent: polycli has no channel into a session other than its terminal. Anything it wants a session to do, it types.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **attach client**: The program `claude attach <id>`, which shows a background session in a terminal and passes keystrokes to it. Closing it leaves the session running.
- **pseudo-console**: What Windows gives a program so that it believes it runs in a terminal. polycli creates one per pane and reads the program's screen output from it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **status line**: A command Claude Code runs often to draw its bottom line. polycli uses it to learn the model, how full the context is and the plan's usage.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **patch**: In polycli, a small update sent to the window carrying only the sessions whose own lines changed, in place of the whole state.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.

### A keystroke and its echo

**What happens when you type in a session's pane?**

A pane looks like a terminal running Claude, but four processes stand between the key you press and the session that reads it. Knowing the path explains why a reload of the window loses nothing, and why polycli can type into a session on someone else's behalf.

The key goes from the window through the main process to a separate terminal host, which owns the pseudo-console where an attach client runs; the attach client passes it to the session. The screen output comes back the same way, grouped into frames of 8 ms and only for the terminals the window is showing.

[Open the diagram](keystroke.sequence.html). 7 participants.

| Component | Responsibility |
|---|---|
| **Window** | Presents the state it is sent as a rail of workstreams, terminal panes and views. |
| **Preload bridge** | Exposes to the window the few functions it may use to talk to the main process. |
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |
| **Terminal client** | Speaks to the terminal host for the main process and keeps a bounded scrollback per terminal so a pane can be redrawn. |
| **Terminal host** | Owns every pseudo-console in a process of its own, so the terminals outlive a reload of the window. |
| **Claude session** | Does the work: one Claude Code conversation that keeps running whether or not polycli shows it. |

In order:

*Key*

1. **Window → Preload bridge**: write(terminal, key). An op name with plain arguments (ids, text), keystrokes for one terminal, a resize, or 'this terminal is no longer shown'. Never a file path chosen by the page.
2. **Preload bridge → App shell**: IPC: pty:write. Electron IPC. One invoke channel carries every op; three one-way channels carry keys, resizes and unsubscribes.
3. **App shell → Session manager**: write(terminal, key). The manager notes that someone is typing in this pane, which holds back a Cowork prompt for 5 s.
4. **Session manager → Terminal client**: write. The command line of a terminal (`claude attach <id>` or a shell), text to type, and sizes.
5. **Terminal client → Terminal host**: message: write. Messages to the utility process that owns the pseudo-consoles.
6. **Terminal host → Claude session**: key into the attach client. A `claude attach <id>` program in a pseudo-console: keystrokes in, Claude's screen out. Closing it does not end the session.

*Echo*

7. **Terminal host → Terminal client**: screen output. What the attach client drew. The terminal client appends it to the terminal's scrollback (256 KB kept).
8. **Terminal client → App shell**: output chunk. Each output chunk; the shell keeps it only if the window has that terminal mounted, and groups chunks into frames.
9. **App shell → Preload bridge**: one frame per 8 ms. Dropped here if the window has not mounted this terminal: it will get the scrollback when it does.
10. **Preload bridge → Window**: draw in the pane. The same state, patches and output, handed to the callbacks the page registered.

#### The long read

The pane in the window is an xterm.js terminal: it draws characters and reports keys, nothing more. When you press a key it calls `write` on the preload bridge, which sends it to the main process without waiting for an answer.

In the main process the session manager records that the pane was typed in (the Cowork bridge will not paste into a pane someone is typing in) and passes the key to the terminal client. The terminal client is only a mailbox: the pseudo-consoles live in the terminal host, a process of its own, so that reloading the window, or a crash of it, leaves every terminal running.

In the pseudo-console runs `claude attach <id>`, Claude Code's own program for showing a background session. It hands the key to the session. Closing this program detaches; it does not stop the session.

The echo comes back as raw terminal output. The terminal client keeps the last 256 KB per terminal, together with the screen modes in force, so that a pane mounted later can be drawn as it should look now. The app shell forwards output only for terminals the window has mounted, and groups it: a busy Claude pane writes hundreds of small chunks a second, and they reach the window as one message per terminal every 8 ms.

The same path, entered at the session manager, is how polycli types on its own account: a hand-off note, a compact command, a prompt relayed from Cowork.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **attach client**: The program `claude attach <id>`, which shows a background session in a terminal and passes keystrokes to it. Closing it leaves the session running.
- **pseudo-console**: What Windows gives a program so that it believes it runs in a terminal. polycli creates one per pane and reads the program's screen output from it.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **patch**: In polycli, a small update sent to the window carrying only the sessions whose own lines changed, in place of the whole state.
- **utility process**: A separate process Electron starts for work that should not live in the main process or the window. polycli uses one for the pseudo-consoles.

### How the Cowork bridge works

**How the CoWork bridge works?**

Cowork tasks run in Claude desktop, a different program from the Claude Code sessions polycli manages. The bridge lets a task hand a prompt to a session and read the answer. The hard part is not the plumbing: a Cowork task is another model acting on the user's behalf, and what it sends ends up typed into a terminal with the user's permissions.

A desktop extension gives Cowork tasks a set of polycli tools. Each tool call travels over a local named pipe to the running polycli, authenticated by a token file only this Windows user can read. polycli's Cowork engine then applies its own rules: the task must hold a link the user approved, and each prompt waits for approval unless the workstream allows it. An allowed prompt is typed into the session's pane with a line saying where it comes from, and the answer is taken from the session's Stop hook.

[Open the diagram](cowork-bridge.architecture.html). 6 components.

| Component | Responsibility |
|---|---|
| **Cowork task** | Works on something for the user in Claude desktop and may ask a polycli session to do part of it. |
| **Bridge extension** | Offers Cowork tasks the polycli tools and forwards each call to the running polycli over a local pipe. |
| **Bridge pipe** | Accepts one authenticated call per connection from the extension and hands it to the Cowork engine. |
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |

**Deliberately not shown.** The install token file the extension reads, the window where the user approves, the terminal path the typed prompt takes, the hook path the answer comes back on, and the history file. The three sequences that follow show the paths.

#### The long read

Read the picture from the left. A Cowork task sees eleven tools whose names start with `polycli_`. They are provided by the bridge extension, a small program with no dependencies that Claude desktop starts and talks to over standard input and output, the way it talks to any MCP server. One extension process serves every task, so it remembers nothing about any of them.

The extension does no work itself. For each call it reads the install token from a file in polycli's data folder, opens polycli's bridge pipe, writes one line of JSON holding the token, the operation and its arguments, and waits for one line back. If polycli is not running, the pipe does not exist and the task is told to ask the user to start it. The extension gives up after 38 seconds, because Cowork's own relay fails any call at 60.

On polycli's side the bridge pipe checks the token and nothing else. It proves one thing: the caller runs as the same Windows user. It then calls a single function of the Cowork engine, where every rule lives.

The first rule is the link. A task calls `polycli_link` with a title and gets a link token of its own; the link starts as pending, the taskbar flashes, and the window shows the request. The user approves it and chooses the workstream. From then on the task can only see and reach the sessions of that workstream. A pending link expires after ten minutes; the user can revoke a link at any time.

The second rule is about each prompt. `polycli_send` creates a turn. Unless the workstream's policy says prompts from Cowork are allowed, or the user switched on automatic acceptance, the turn waits for approval in the window, where the user can read and edit the text. A prompt that starts with a command character always waits, whatever the policy.

An approved turn is queued, not sent. Once a second the engine looks for a queued turn whose session is idle, attached, not already running a Cowork turn, and not being typed in. Then it asks the session manager to type it: first a fixed line, `[polycli t_…] Request relayed from a Cowork task…`, then the text as a paste, then Enter. The marker in that first line is how the engine recognises its own prompt when the session reports that a prompt was submitted.

While the session works, the engine notes which files it edits. When the session's Stop hook arrives, the last assistant message becomes the turn's response. The task either was still waiting on its `polycli_send` call (up to 35 seconds) or asks later with `polycli_read`; both return the same turn. The turns and their responses are kept in a file of their own, so they survive a restart.

Two more directions use the same pipe. A task can register artifacts it produced (`polycli_add_artifact`), which then appear in the workstream's Artifacts view. And a session can send a message back: it runs a small script, which reaches polycli through the hook pipe, and the linked task reads it with `polycli_inbox`.

What the bridge cannot do is as deliberate as what it can: a Cowork task cannot open, close or restart a session, cannot reach a workstream it is not linked to, and cannot make its text look like the user's.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **desktop extension**: A packaged MCP server that Claude desktop installs and runs. polycli's is called polycli-bridge and is installed from polycli's Cowork dialog.
- **MCP**: Model Context Protocol: the way a Claude app is given extra tools by a separate program it starts and talks to.
- **install token**: A random secret polycli writes once into its data folder. The extension must present it on every call, which shows it runs as the same Windows user.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **bracketed paste**: The terminal convention for 'this text was pasted, not typed', which makes a program take several lines as one input rather than submitting at each line end.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.

### Who may call the bridge

**What stops another program from sending prompts to my sessions through the bridge?**

The bridge pipe is a door into polycli that any program on the machine can find by name. What is typed into a session runs with the user's permissions, so the door needs a lock, and the lock needs to be honest about what it does and does not prove.

Every call must carry the install token, a random secret polycli writes once into its own data folder, which only programs running as the same Windows user can read. That proves who is calling at the level of the Windows account and nothing more; what a caller may then do is decided by the link and the approval rules, not by the token.

[Open the diagram](bridge-trust.architecture.html). 4 components.

| Component | Responsibility |
|---|---|
| **Bridge extension** | Offers Cowork tasks the polycli tools and forwards each call to the running polycli over a local pipe. |
| **Install token** | Proves a caller runs as the same Windows user as polycli. |
| **Bridge pipe** | Accepts one authenticated call per connection from the extension and hands it to the Cowork engine. |
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |

**Deliberately not shown.** The Cowork task on the far side of the extension, and the link and approval rules, which 'How the Cowork bridge works' describes.

#### The long read

On first start polycli creates `bridge.token` in its data folder: 32 random bytes, written as 64 hex characters. It keeps only a SHA-256 hash of it in memory.

The extension reads the file again on every call and puts the token in the request. The bridge pipe hashes what it received and compares the two hashes in constant time, so that the time the comparison takes says nothing about how much of a guess was right. A wrong or missing token gets one answer, 'polycli rejected the bridge token', and the attempt is noted in the event log.

Be clear about what this buys. A program running as another Windows user cannot read the file, so it cannot call. A program running as the same user can: the token does not tell the extension apart from anything else the user runs. That is why the token is only the first of three checks. A caller still needs a link the user approved, which ties it to one workstream, and each prompt still needs approval or a policy that allows it.

The pipe server itself does nothing else. It reads one line of at most 256 KB, checks the token, calls one function of the Cowork engine, writes one line back and closes. All the rules live in the engine, in one place.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **desktop extension**: A packaged MCP server that Claude desktop installs and runs. polycli's is called polycli-bridge and is installed from polycli's Cowork dialog.
- **MCP**: Model Context Protocol: the way a Claude app is given extra tools by a separate program it starts and talks to.
- **install token**: A random secret polycli writes once into its data folder. The extension must present it on every call, which shows it runs as the same Windows user.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.

### From Cowork: call and approval

**What happens when a Cowork task calls polycli_send?**

The architecture view shows who talks to whom. This one follows a single call, and shows the first place where a prompt waits: the user's approval.

The call goes extension, pipe, Cowork engine. The engine checks the link, creates a turn and, unless the workstream's policy allows the prompt, waits for the user to approve it in the window. The call returns after at most 35 seconds with the turn's id and its state at that moment; the prompt is delivered later, when the session is free.

[Open the diagram](cowork-send.sequence.html). 5 participants.

| Component | Responsibility |
|---|---|
| **Cowork task** | Works on something for the user in Claude desktop and may ask a polycli session to do part of it. |
| **Bridge extension** | Offers Cowork tasks the polycli tools and forwards each call to the running polycli over a local pipe. |
| **Bridge pipe** | Accepts one authenticated call per connection from the extension and hands it to the Cowork engine. |
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |

In order:

*Call*

1. **Cowork task → Bridge extension**: polycli_send(text, ref). A tool name (polycli_list, polycli_link, polycli_send, polycli_read, …) and its arguments, including the link token the task was given. One extension process serves every task, so it keeps nothing per caller.
2. **Bridge extension → Bridge pipe**: { token, op, args }. A named pipe, one connection per call: { token, op, args } in, { ok, result } or { ok: false, error } out. The extension gives up after 38 s because Cowork's relay fails a call at 60 s.
3. **Bridge pipe → Cowork engine**: handle('send'). The engine checks the link, finds the session by name or role, refuses control characters, and creates a turn in state 'awaiting-approval' or 'queued'.

*Approval*

4. **Cowork engine → App shell**: attention. 'A link or a prompt waits for you' (the taskbar flashes) and the Cowork part of the state: pending links, prompts awaiting approval, and for the workstreams on screen their recent prompts, messages and artifacts.
5. **App shell → Cowork engine**: decide: approve. The user clicked in the window. Skipped when the workstream's policy allows prompts or automatic acceptance is on.

*Return*

6. **Cowork engine ⇢ Bridge pipe**: turn and its state. After at most 35 s, whatever state the turn is in. The turn id is what the task keeps.
7. **Bridge pipe ⇢ Bridge extension**: { ok, result }
8. **Bridge extension ⇢ Cowork task**: result with turn_id

#### The long read

The first three steps are one call: the task calls the tool, the extension writes a line to the pipe, the pipe checks the install token and calls the engine.

The engine does its own checks. The link token must belong to an active link. The session is looked up by name or role among the sessions of the linked workstream only; two open sessions with the same name are an error that lists them. The text may not contain control characters, since an escape character could end the paste early. If a turn with the same client_ref already exists for this link, that turn is used and nothing new is created.

Then the question of approval. The turn starts as 'queued' if the workstream is set to allow prompts from Cowork or the user switched on automatic acceptance, and the text does not start with a command character. Otherwise it starts as 'awaiting-approval': the engine raises attention, the taskbar flashes if polycli is not in front, and the window shows the prompt with Approve and Reject. The user may edit the text before approving.

The engine holds the call open for up to 35 seconds in case the whole turn finishes in that time, which a short prompt to an idle session can. Otherwise it returns the turn as it stands. From then on the task uses polycli_read with the turn id. Delivery is the next view.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **desktop extension**: A packaged MCP server that Claude desktop installs and runs. polycli's is called polycli-bridge and is installed from polycli's Cowork dialog.
- **MCP**: Model Context Protocol: the way a Claude app is given extra tools by a separate program it starts and talks to.
- **install token**: A random secret polycli writes once into its data folder. The extension must present it on every call, which shows it runs as the same Windows user.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **client_ref**: An id the Cowork task chooses for a prompt. Sending again with the same one returns the same turn instead of delivering twice.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.

### From Cowork: into the session

**How does an approved prompt reach the session?**

There is no API for putting text into a running Claude Code session. polycli has one way in, the same one the user has: the terminal. This view shows how a prompt is typed, and how polycli makes sure it was really submitted.

Once a second the Cowork engine looks for a queued turn whose session is idle, attached and not being typed in. It has the session manager paste a fixed marker line and the text into the session's terminal and press Enter. The turn counts as running only when the session's own UserPromptSubmit hook comes back carrying the marker.

[Open the diagram](cowork-deliver.sequence.html). 7 participants.

| Component | Responsibility |
|---|---|
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |
| **Terminal client** | Speaks to the terminal host for the main process and keeps a bounded scrollback per terminal so a pane can be redrawn. |
| **Terminal host** | Owns every pseudo-console in a process of its own, so the terminals outlive a reload of the window. |
| **Claude session** | Does the work: one Claude Code conversation that keeps running whether or not polycli shows it. |
| **Hook helpers** | Carry what a session reports (a hook event, its status line, a message for Cowork) to polycli's pipe, and never block the session. |
| **Hook pipe** | Writes each session's settings file so Claude runs the helpers, and receives what the helpers send. |

In order:

*Typing*

1. **Cowork engine → Session manager**: pasteAndSubmit(marker line, text). Only when the session is idle, attached and nobody typed in it for 5 s; checked once a second.
2. **Session manager → Terminal client**: bracketed paste, then Enter. The command line of a terminal (`claude attach <id>` or a shell), text to type, and sizes.
3. **Terminal client → Terminal host**: write. Messages to the utility process that owns the pseudo-consoles.
4. **Terminal host → Claude session**: keys into the attach client. A `claude attach <id>` program in a pseudo-console: keystrokes in, Claude's screen out. Closing it does not end the session.

*Confirmation*

5. **Claude session → Hook helpers**: UserPromptSubmit. Claude Code runs `node hook.mjs <event> <slot> <pipe>` with the hook's JSON on stdin for nine events, `status.mjs` for the status line, and `post.mjs` when the session itself decides to message Cowork.
6. **Hook helpers → Hook pipe**: { event, slot, prompt }. { event, slot, input }: the hook name, polycli's own id for the session, and Claude's hook payload (prompt text, last assistant message, tool input, context use). Dropped if polycli is not running.
7. **Hook pipe → Session manager**: hook event. The parsed line. The manager finds the session by slot and updates its status, header and context meter.
8. **Session manager → Cowork engine**: prompt seen: turn running. The engine looks for its marker `[polycli t_…]` in the submitted text. If someone else's text was submitted instead, the turn fails rather than guess.

#### The long read

A queued turn waits for its session. The engine checks once a second, and records why it is waiting so the task can be told: the session is working, it is attached in another terminal, an earlier Cowork prompt is still running in it, or the user typed in its pane in the last five seconds.

When the session is free the engine asks the session manager to paste and submit two parts. The first is a line with fixed wording: `[polycli t_…] Request relayed from a Cowork task linked to this workstream (link L…, approved by me in polycli). Please handle it:`. Nothing in it comes from the task. The second part is the task's text. Each is written as a bracketed paste; the manager watches the terminal's output until the paste shows on screen (Claude draws a long paste as a placeholder, after a moment) and only then presses Enter, because an Enter sent too early submits the first part alone.

The keys travel the usual terminal path: terminal client, terminal host, attach client, session.

The engine does not trust that Enter worked. Claude Code fires the UserPromptSubmit hook with the submitted text; it comes back through the helper and the hook pipe to the session manager, which passes every hook to the engine first. The engine looks for the turn's marker in the text. Found: the turn is 'running'. If instead someone else's text was submitted while the prompt was being typed, the turn fails rather than guess what was sent.

If the paste never showed, the text may be sitting in the input box. The engine then holds that session's later prompts until something is submitted or the user types in the pane, and fails the turn after twenty seconds without a submit.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **attach client**: The program `claude attach <id>`, which shows a background session in a terminal and passes keystrokes to it. Closing it leaves the session running.
- **pseudo-console**: What Windows gives a program so that it believes it runs in a terminal. polycli creates one per pane and reads the program's screen output from it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **status line**: A command Claude Code runs often to draw its bottom line. polycli uses it to learn the model, how full the context is and the plan's usage.
- **slot**: polycli's own id for a session, put into the session's settings file so that every hook says which session it comes from, even before Claude has given the session an id.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **bracketed paste**: The terminal convention for 'this text was pasted, not typed', which makes a program take several lines as one input rather than submitting at each line end.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.
- **utility process**: A separate process Electron starts for work that should not live in the main process or the window. polycli uses one for the pseudo-consoles.

### From Cowork: the answer back

**How does the answer of a session get back to the Cowork task?**

A session may take seconds or an hour to answer, and a tool call from Cowork cannot stay open for more than a minute. So the answer is not the return value of the call that sent the prompt, except when it is quick.

The session's Stop hook carries its last message to polycli, where the Cowork engine stores it on the turn. The task gets it from whichever call is open at that moment: the original polycli_send if it is still waiting, otherwise a polycli_read with the turn id, which itself waits up to 35 seconds.

[Open the diagram](cowork-answer.sequence.html). 8 participants.

| Component | Responsibility |
|---|---|
| **Cowork task** | Works on something for the user in Claude desktop and may ask a polycli session to do part of it. |
| **Bridge extension** | Offers Cowork tasks the polycli tools and forwards each call to the running polycli over a local pipe. |
| **Bridge pipe** | Accepts one authenticated call per connection from the extension and hands it to the Cowork engine. |
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |
| **Hook pipe** | Writes each session's settings file so Claude runs the helpers, and receives what the helpers send. |
| **Hook helpers** | Carry what a session reports (a hook event, its status line, a message for Cowork) to polycli's pipe, and never block the session. |
| **Claude session** | Does the work: one Claude Code conversation that keeps running whether or not polycli shows it. |

In order:

*Waiting*

1. **Cowork task → Bridge extension**: polycli_read(turn_id, wait). A tool name (polycli_list, polycli_link, polycli_send, polycli_read, …) and its arguments, including the link token the task was given. One extension process serves every task, so it keeps nothing per caller.
2. **Bridge extension → Bridge pipe**: { token, op: read, args }. A named pipe, one connection per call: { token, op, args } in, { ok, result } or { ok: false, error } out. The extension gives up after 38 s because Cowork's relay fails a call at 60 s.
3. **Bridge pipe → Cowork engine**: handle('read'): holds the call. The engine returns as soon as the turn changes or ends, and after the wait at the latest.

*The turn ends*

4. **Claude session → Hook helpers**: Stop + last message. Claude Code runs `node hook.mjs <event> <slot> <pipe>` with the hook's JSON on stdin for nine events, `status.mjs` for the status line, and `post.mjs` when the session itself decides to message Cowork.
5. **Hook helpers → Hook pipe**: { event: Stop, … }. { event, slot, input }: the hook name, polycli's own id for the session, and Claude's hook payload (prompt text, last assistant message, tool input, context use). Dropped if polycli is not running.
6. **Hook pipe → Session manager**: hook event. The parsed line. The manager finds the session by slot and updates its status, header and context meter.
7. **Session manager → Cowork engine**: Stop: turn done, response kept. Every hook of every session, before the manager acts on it, and every status change. Cowork uses UserPromptSubmit to see its prompt arrive, Stop to take the answer, and CoworkPost for a message back.

*Answer*

8. **Cowork engine ⇢ Bridge pipe**: turn: state, response, files
9. **Bridge pipe ⇢ Bridge extension**: { ok, result }
10. **Bridge extension ⇢ Cowork task**: tool result

#### The long read

Pick the story up while the session is working on a relayed prompt. The task has the turn's id from its polycli_send call, which returned after 35 seconds with the turn still running. It now calls polycli_read. That call takes the same road as every other (extension, pipe, engine), and the engine holds it open until the turn changes or the wait runs out.

Meanwhile the session finishes. Claude Code runs the Stop hook, whose data includes the last assistant message. The helper sends it to the hook pipe, the session manager finds the session, and before doing anything else it passes the hook to the Cowork engine. The engine finds the turn that is running in that session, stores the message as its response (cut at 64 KB) with the list of files the session edited, and marks it done.

That wakes the held call, which returns the turn. If no call was open, nothing is lost: the turn stays in the engine's history, on disk, and the next polycli_read returns it.

Two things can go differently. If the Stop hook never comes (Escape fires none, and polycli may have been restarted), the engine sees the session go idle, waits for the pane to be quiet, and takes the last assistant text from the transcript, provided it was written after the turn began; the result then says the end was not observed directly. And if the session is closed while the turn runs, the turn fails with that reason rather than waiting for ever.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **status line**: A command Claude Code runs often to draw its bottom line. polycli uses it to learn the model, how full the context is and the plan's usage.
- **slot**: polycli's own id for a session, put into the session's settings file so that every hook says which session it comes from, even before Claude has given the session an id.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **desktop extension**: A packaged MCP server that Claude desktop installs and runs. polycli's is called polycli-bridge and is installed from polycli's Cowork dialog.
- **MCP**: Model Context Protocol: the way a Claude app is given extra tools by a separate program it starts and talks to.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **bracketed paste**: The terminal convention for 'this text was pasted, not typed', which makes a program take several lines as one input rather than submitting at each line end.
- **transcript**: The file in which Claude Code records every message and tool call of a session, one JSON object per line.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.

### How polycli knows what a session is doing

**How does polycli know whether a session is working, waiting for you, or finished?**

The colored dot next to a session is the main thing polycli adds to a terminal. Getting it right matters more than it looks: the Cowork bridge only delivers to an idle session, and a dot that stays 'working' after the work ended sends the user away from a session that needs them.

From two sources. Hooks tell it at once: each session runs a helper script on every prompt, tool use, notification and stop, and the helper reports to a named pipe. A poll of `claude agents` corrects what hooks missed, every 20 seconds or every 5 while something is settling. The window gets a small update for the sessions concerned, not the whole state.

[Open the diagram](session-status.architecture.html). 5 components.

| Component | Responsibility |
|---|---|
| **Claude session** | Does the work: one Claude Code conversation that keeps running whether or not polycli shows it. |
| **Hook helpers** | Carry what a session reports (a hook event, its status line, a message for Cowork) to polycli's pipe, and never block the session. |
| **Hook pipe** | Writes each session's settings file so Claude runs the helpers, and receives what the helpers send. |
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |
| **Claude Code CLI** | Starts, lists, stops and respawns Claude's background sessions when polycli asks. |

**Deliberately not shown.** The transcripts the manager reads for a session's last message, how the change reaches the window (the last paragraph; drawn in 'The parts of polycli'), the terminal path, workstream settings and the state file.

#### The long read

When polycli starts a session it writes a settings file for it and passes it to Claude Code. The file registers one command for each of nine hook events, and one for the status line. Every command is the same helper script with three arguments: the event's name, the slot (polycli's own id for the session, known before Claude gives the session an id), and the name of polycli's pipe.

Claude Code runs the helper with the hook's data on standard input. The helper forwards it as one line to the pipe and exits; it prints nothing, because a hook's output can end up in Claude's context, and it always exits with success, because a failing Stop hook would stop the session from stopping. If polycli is not running, the line is lost. That is the price of never blocking a session.

The hook pipe parses the line and gives it to the session manager, which finds the session by its slot. A submitted prompt makes it 'working'; a Stop makes it 'idle'; a notification that Claude needs permission makes it 'needs you'. The status line carries the model, the context used and the plan's usage, many times a minute.

Hooks do not cover everything. Pressing Escape interrupts a turn without a Stop; a session can end while polycli is closed; a session can be attached in another terminal. So the manager also runs `claude agents --json`, which lists every background session with Claude Code's own view of it, and reconciles: a session Claude says is gone is closed (after three polls in a row, since a restart briefly looks the same), and one that is 'working' here but waiting for input there becomes idle after two polls. The call costs about a second and a half of CPU, so it runs every 20 seconds, every 5 while a session is starting, stopping or was just interrupted, and every 60 when the window is hidden and nothing runs.

The last step is telling the window. A status change is structural: the rail, the tabs and the title all show it, so the whole state is sent. A status line update is not: it changes one session's header, so the manager names the session and the window gets a patch of a few kilobytes and redraws only the panes. Neither a status line nor a poll result is written to disk.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **status line**: A command Claude Code runs often to draw its bottom line. polycli uses it to learn the model, how full the context is and the plan's usage.
- **slot**: polycli's own id for a session, put into the session's settings file so that every hook says which session it comes from, even before Claude has given the session an id.
- **named pipe**: A local channel between programs on one Windows machine, addressed by name. polycli listens on two: one for hooks, one for the bridge.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **transcript**: The file in which Claude Code records every message and tool call of a session, one JSON object per line.
- **patch**: In polycli, a small update sent to the window carrying only the sessions whose own lines changed, in place of the whole state.

### Where state lives and how it is kept

**Where does polycli keep its state, and what is written when?**

polycli once wrote its whole state to disk and sent it whole to the window on every change, including several times a second per busy session. The current design is the result of taking that apart; knowing which change goes where explains most of the code in the store and in the update path.

The session manager holds the state in memory and is the only writer of the state file. Changes are sorted by what they need: saved soon, saved within a minute, or not saved at all; sent as the whole state, or as a patch for a few sessions. The history of the Cowork bridge is kept in files of its own, written only when it changes itself.

[Open the diagram](state-and-updates.architecture.html). 6 components.

| Component | Responsibility |
|---|---|
| **Session manager** | Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in. |
| **State file** | Keeps polycli's state on disk, with a daily backup, and refuses to replace a file it could not read. |
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |
| **Cowork history** | Keeps the prompts, their responses and the messages back, apart from the state file. |
| **Time and tokens** | Counts the time worked and the tokens used per workstream. |
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |

**Deliberately not shown.** The window and the preload bridge at the receiving end, workstream settings, and what lives in the project folders (board cards, test runs, the polywatch ledger) and in Claude's own folders.

#### The long read

Everything polycli remembers about workstreams, sessions, shells and settings is one object in the main process, loaded from `state.json` at start. The session manager owns it. Other parts (Cowork, billing) hold their data inside it and tell the manager when they changed something.

Every change goes through one function, `changed`, with two questions answered by the caller. Must it be kept? A new session or a renamed workstream is saved 150 ms later; a billing counter that ticks is saved within a minute; a status line, a git line or a poll result is not saved, because it is read again anyway. And who needs to redraw? If only some sessions' own lines changed, the caller names them.

Saving is one compact write to a temporary file followed by a rename, so the file on disk is always whole. Once a day, before the first save, the file is copied to a backups folder (14 are kept). At start, a file that does not parse is renamed aside and the newest backup is loaded; a file that cannot be opened at all is left alone and nothing is saved in that run.

The Cowork history used to be three quarters of the state file. The turns and the inbox are still in memory in the same place, but they are left out when the state is written, and go to two files of their own 400 ms after they change.

One kind of value never reaches the window or the disk in the clear: a workstream's environment variables are stored encrypted for the current Windows user and decrypted only to write a session's settings file or to start a shell.

Toward the window, the app shell listens for the manager's change events, at most one per 40 ms. Without session ids it builds the full state the window needs, which leaves out what the window never draws; with ids it sends only those sessions' views. The window replaces what it had and redraws either everything or just the panes.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **status line**: A command Claude Code runs often to draw its bottom line. polycli uses it to learn the model, how full the context is and the plan's usage.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **bracketed paste**: The terminal convention for 'this text was pasted, not typed', which makes a program take several lines as one input rather than submitting at each line end.
- **patch**: In polycli, a small update sent to the window carrying only the sessions whose own lines changed, in place of the whole state.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.
- **polywatch**: A Claude Code plugin that reviews each turn's changes and records confirmed findings in a ledger file in the project. polycli shows the open ones.

### Where the artifacts come from

**Where do the items in the Artifacts view come from?**

The Artifacts view shows things polycli did not make. It is built by reading other programs' records, which decides how fresh and how complete it can be.

From three places merged into one list: what Cowork tasks registered through the bridge, what sessions reported through hooks as they worked, and what a scan of their transcripts finds. The window names an item by id only; the main process looks it up again before opening anything.

[Open the diagram](what-it-reads.architecture.html). 4 components.

| Component | Responsibility |
|---|---|
| **Artifact list** | Builds one list per workstream of everything produced in it, whoever produced it. |
| **Cowork engine** | Decides what a Cowork task may do with the sessions of the workstream it is linked to. |
| **Claude transcripts** | Hold every message and tool call of each session, written by Claude Code. |
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |

**Deliberately not shown.** The window, the session manager (which records what hooks report on each session) and the bridge that brings Cowork's artifacts in.

#### The long read

The Artifacts view answers 'what was produced in this workstream?'. There is no single record of that, so the artifact list assembles one. Cowork tasks register what they made, with a title, a kind, a link or a path, and topics; that registry lives in polycli's state. Sessions are watched as they work: a hook after each file write or page publish adds the document or link to the session's record. And because a session may have worked before polycli was watching, the transcripts are scanned too, for the same two things.

Transcripts are large (hundreds of megabytes on a long-used machine), so only complete lines added since the last scan are read, and what each transcript held is remembered between starts. Items from the three sources are merged by link or by file, newest first.

Opening an item is where care is needed. The window never sends a path: it sends an item's id, and the main process looks the item up again in its own list. A link opens in the user's browser (an embedded pane cannot sign in to claude.ai); a file is shown through a protocol that serves only the item's folder.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **Cowork task**: A piece of work Claude does in the Claude desktop app, outside any terminal. It can use tools that extensions provide.
- **link**: The pairing of one Cowork task with one workstream, approved by the user. The task holds a token for it and can only reach that workstream's sessions.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **transcript**: The file in which Claude Code records every message and tool call of a session, one JSON object per line.
- **artifact**: Something produced for a workstream that is worth finding again: a published page, a document, a file. Listed in the Artifacts view with its topics.

### Where the review findings come from

**Where do the findings badge and the code-review light come from?**

Next to a session polycli may show a number (findings still open) and a light (is a code review advised?). Neither is polycli's own judgement of the code: both are read from what another tool wrote.

From the ledger the polywatch plugin writes in each project. polycli reads the lines added to it, counts the confirmed findings that have no verdict yet, and colors the light from that and from what the reviews did not cover. It never writes the ledger: a verdict is recorded by polywatch's own command.

[Open the diagram](review-findings.architecture.html). 3 components.

| Component | Responsibility |
|---|---|
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |
| **Review light** | Counts the review findings still open for each session and says whether a code review is advised. |
| **polywatch ledger** | Records each turn's review and each verdict, written by the polywatch plugin in the project's main checkout. |

**Deliberately not shown.** The polywatch plugin itself, which runs inside Claude Code sessions and is not part of this repository, and the window.

#### The long read

The review light works the same way on a different file. The polywatch plugin reviews a session's turns and appends each review, with its findings, to a ledger in the project's main checkout. polycli reads the appended lines, counts for each session the confirmed findings that have no verdict yet, and colors the light from that and from what the reviews did not cover. A finding stops counting when it gets a verdict, when its file changed after it was found, or after two weeks. When the user marks a finding real or false, polycli runs polywatch's own command; it never writes the ledger.

The ledger of a project lives in its main checkout, also when a session works in a git worktree, so polycli first finds the main repository of each session's folder. It keeps what it has read per repository and reads only what was appended since.

The light answers a narrower question than the badge. polywatch already reviews every turn, so the light does not react to the amount of code changed. It lights for what a per-turn review cannot settle: turns that were skipped or only half checked, the same risky file changed across several turns, and unreviewed work at the moment of a push. It also learns per project from what manual `/code-review` runs found beyond polywatch.

#### Terms used here

- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.
- **polywatch**: A Claude Code plugin that reviews each turn's changes and records confirmed findings in a ledger file in the project. polycli shows the open ones.

### Around the app shell

**What are the remaining parts, and what does each reach?**

Sessions and the bridge are the core. Around them sit four smaller parts that each do one job and mostly keep to themselves; they are here so that no module is left unnamed.

The board and the tests runner work in the project folder. Time and tokens counts into polycli's state. The updater talks to GitHub Releases. Workstream settings feed each session's settings file.

[Open the diagram](around-the-shell.architecture.html). 7 components.

| Component | Responsibility |
|---|---|
| **App shell** | Wires the parts together at start, answers every request of the window by name, and sends the window its state. |
| **Board** | Runs each card's chat as a headless Claude in the workstream folder. |
| **Tests runner** | Runs a project's test scripts and turns their output into numbers kept over time. |
| **Time and tokens** | Counts the time worked and the tokens used per workstream. |
| **Updater** | Finds, downloads and installs new releases of polycli. |
| **GitHub Releases** | Hosts the installers the release workflow builds for each version tag. |
| **Workstream settings** | Turns a workstream's choices (variables, plugins, permission profile) into what goes in its sessions' settings files. |

**Deliberately not shown.** The Claude CLI the board starts, the session manager that time, tokens and settings feed into, and the git and worktree helpers, pinned shells, the VS Code launcher and settings export, which are libraries the session manager and the app shell call.

#### The long read

Each of these parts is created once by the app shell and reached by the window through ops of its own.

The board gives a workstream cards in three columns. A card has a chat, and each message in it starts `claude -p`, a headless run of Claude in the workstream folder, with one conversation per card. This is the only place polycli runs Claude outside a session. Cards and what Claude writes for them are files in the project, so they can be committed.

The tests runner starts a project's own test and check scripts, reads the usual summaries from their output, and keeps a history so progress shows over time.

Time and tokens counts two things per workstream in hourly buckets: seconds the user worked in it (it is selected, polycli has the focus, the machine is not idle) and tokens its sessions used. The counters live in polycli's state and are saved within a minute rather than at each tick.

The updater asks GitHub Releases for a newer version at start and every six hours, downloads it in the background, and installs when the user says so or at quit. Releases are built by a workflow when a version tag is pushed.

Workstream settings are what makes two workstreams behave differently: environment variables (stored encrypted), which plugins and skills are on, and a permission profile. None of it is written into Claude's own configuration. The session manager asks for a workstream's settings when it starts a session, and they go into that session's settings file, next to the hooks.

#### Terms used here

- **workstream**: A project as polycli sees it: a folder, a color, and the sessions and shells that belong to it. The left rail lists them.
- **session**: One Claude Code conversation, started with `claude --bg` so that it runs under Claude Code's background service and keeps going when nothing shows it.
- **hook**: A command Claude Code runs at a fixed moment of a session (a prompt was submitted, a tool ran, the turn stopped), with the details on its standard input.
- **MCP**: Model Context Protocol: the way a Claude app is given extra tools by a separate program it starts and talks to.
- **turn**: One prompt sent by a Cowork task to a session, with its state (awaiting approval, queued, delivering, running, done, failed, rejected) and its response.

## Boundaries

A boundary is a claim about everything inside it.

### polycli main process

*process boundary.* Holds all of polycli's state. The window can start no program, open no pipe and read no file: it asks this process. The terminal host, the hook helpers and the bridge extension are separate small programs, each with one narrow job.

Contains: App shell, Session manager, Cowork engine, Bridge pipe, Hook pipe, Terminal client, Artifact list, Review light, Board, Time and tokens, Updater, Workstream settings, Tests runner.

Crossed by:

- **Preload bridge → App shell** over event. Electron IPC. One invoke channel carries every op; three one-way channels carry keys, resizes and unsubscribes.
- **Terminal client → Terminal host** over event. Messages to the utility process that owns the pseudo-consoles.
- **Hook helpers → Hook pipe** over event. { event, slot, input }: the hook name, polycli's own id for the session, and Claude's hook payload (prompt text, last assistant message, tool input, context use). Dropped if polycli is not running.
- **Bridge extension → Bridge pipe** over event. A named pipe, one connection per call: { token, op, args } in, { ok, result } or { ok: false, error } out. The extension gives up after 38 s because Cowork's relay fails a call at 60 s.

### Window (renderer)

*process boundary.* Has no access to Node or the file system: it reaches the main process only through the functions preload exposes, and names things by id, never by path.

Contains: Window, Preload bridge.

Crossed by:

- **App shell → Preload bridge** over event. The full state (about 100 KB) when something structural changed; a patch of a few sessions' views (about 2.5 KB) when only their own lines changed; terminal output, one message per terminal per 8 ms, only for terminals the window has mounted.

### Claude's own programs and files

*ownership boundary.* Belongs to Claude Code and Claude desktop: polycli runs these and reads their files, but writes nothing itself under ~/.claude or %APPDATA%\Claude. A change the user asks for in Settings, such as installing a plugin, is made by running Claude Code's own command.

Contains: Claude Code CLI, Claude session, Claude transcripts, Cowork task.

Crossed by:

- **Session manager → Claude Code CLI** over spawn. `claude --bg` with the session's settings file, model and folder; `claude agents --json` every 20 s (5 s while something settles, 60 s when the window is hidden and nothing runs); stop, respawn, rm.
- **Terminal host → Claude session** over stdio. A `claude attach <id>` program in a pseudo-console: keystrokes in, Claude's screen out. Closing it does not end the session.
- **Session manager → Claude transcripts** over file. The tail of a transcript: the last assistant message, the model, the effort. Read only.
- **Artifact list → Claude transcripts** over file. Only the lines added since the last scan: published claude.ai pages and documents the session wrote. What each transcript held is remembered between starts.
- **Board → Claude Code CLI** over spawn. A headless run per card message, in the workstream folder, with edits accepted and a fixed tool list.

### Callers polycli does not trust

*trust boundary.* Anything arriving from here is checked before it acts: the install token on every call; a link the user approved before a call can send to a session or read an answer; approval or a workstream policy for every prompt. Listing the workstreams and asking for a link need the token only; the request for a link waits for the user.

Contains: Cowork task, Bridge extension.

## Components

### Window

**Window**: Presents the state it is sent as a rail of workstreams, terminal panes and views.

- Source: `app/src/renderer/app.js`, `app/src/renderer/views.js`, `app/src/renderer/artifactsview.js`

**Preload bridge**: Exposes to the window the few functions it may use to talk to the main process.

- Source: `app/src/preload.js`

### Claude Code CLI

**Claude Code CLI**: Starts, lists, stops and respawns Claude's background sessions when polycli asks.

- Source: `app/src/main/claude.js:44`, `app/src/main/claude.js:64`
- Third-party: only how polycli calls it is in this repository.

### Sessions

**Claude session**: Does the work: one Claude Code conversation that keeps running whether or not polycli shows it.

- Source: `app/src/main/sessions.js:442`, `app/src/main/sessions.js:492`

### Helpers

**Hook helpers**: Carry what a session reports (a hook event, its status line, a message for Cowork) to polycli's pipe, and never block the session.

- Source: `app/resources/bin/hook.mjs`, `app/resources/bin/status.mjs`, `app/resources/bin/post.mjs`

### Unplaced

**App shell**: Wires the parts together at start, answers every request of the window by name, and sends the window its state.

- Source: `app/src/main/main.js:130`, `app/src/main/main.js:506`, `app/src/main/ptyfeed.js`

**Session manager**: Starts, tracks, stops every Claude session, shell, workstream; it is the one place that says what state each is in.

- Source: `app/src/main/sessions.js:177`, `app/src/main/sessions.js:891`, `app/src/main/sessions.js:1179`

**State file**: Keeps polycli's state on disk, with a daily backup, and refuses to replace a file it could not read.

- Source: `app/src/main/store.js`

**Terminal client**: Speaks to the terminal host for the main process and keeps a bounded scrollback per terminal so a pane can be redrawn.

- Source: `app/src/main/ptyclient.js:107`

**Terminal host**: Owns every pseudo-console in a process of its own, so the terminals outlive a reload of the window.

- Source: `app/src/main/ptyhost.js`

**Hook pipe**: Writes each session's settings file so Claude runs the helpers, and receives what the helpers send.

- Source: `app/src/main/hooks.js`

**Claude transcripts**: Hold every message and tool call of each session, written by Claude Code.

- Source: `app/src/main/jsonl.js`

**Cowork task**: Works on something for the user in Claude desktop and may ask a polycli session to do part of it.

**Bridge extension**: Offers Cowork tasks the polycli tools and forwards each call to the running polycli over a local pipe.

- Source: `bridge/server/index.js`, `bridge/manifest.json`

**Install token**: Proves a caller runs as the same Windows user as polycli.

- Source: `app/src/main/bridge.js:22`

**Bridge pipe**: Accepts one authenticated call per connection from the extension and hands it to the Cowork engine.

- Source: `app/src/main/bridge.js:32`

**Cowork engine**: Decides what a Cowork task may do with the sessions of the workstream it is linked to.

- Source: `app/src/main/cowork.js:179`, `app/src/main/cowork.js:260`, `app/src/main/cowork.js:539`, `app/src/main/cowork.js:593`

**Cowork history**: Keeps the prompts, their responses and the messages back, apart from the state file.

- Source: `app/src/main/coworklog.js`

**Artifact list**: Builds one list per workstream of everything produced in it, whoever produced it.

- Source: `app/src/main/artifacts.js`, `app/src/main/artifactsearch.js`, `app/src/main/topics.js`

**Review light**: Counts the review findings still open for each session and says whether a code review is advised.

- Source: `app/src/main/polywatch.js`, `app/src/main/reviewlight.js`

**polywatch ledger**: Records each turn's review and each verdict, written by the polywatch plugin in the project's main checkout.

- Source: `app/src/main/polywatch.js:59`

**Board**: Runs each card's chat as a headless Claude in the workstream folder.

- Source: `app/src/main/board.js`

**Tests runner**: Runs a project's test scripts and turns their output into numbers kept over time.

- Source: `app/src/main/tests.js`

**Time and tokens**: Counts the time worked and the tokens used per workstream.

- Source: `app/src/main/billing.js`

**Updater**: Finds, downloads and installs new releases of polycli.

- Source: `app/src/main/updater.js`

**GitHub Releases**: Hosts the installers the release workflow builds for each version tag.

- Source: `.github/workflows/release.yml`

**Workstream settings**: Turns a workstream's choices (variables, plugins, permission profile) into what goes in its sessions' settings files.

- Source: `app/src/main/profiles.js`, `app/src/main/claudeconfig.js`, `app/src/main/secrets.js`

## What moves between them

| From | To | Mechanism | What crosses |
|---|---|---|---|
| Window | Preload bridge | in-process call | An op name with plain arguments (ids, text), keystrokes for one terminal, a resize, or 'this terminal is no longer shown'. Never a file path chosen by the page. |
| Preload bridge | App shell | event | Electron IPC. One invoke channel carries every op; three one-way channels carry keys, resizes and unsubscribes. *(crosses polycli main process)* |
| App shell | Preload bridge | event | The full state (about 100 KB) when something structural changed; a patch of a few sessions' views (about 2.5 KB) when only their own lines changed; terminal output, one message per terminal per 8 ms, only for terminals the window has mounted. *(crosses Window (renderer))* |
| Preload bridge | Window | in-process call | The same state, patches and output, handed to the callbacks the page registered. |
| App shell | Session manager | in-process call | What the user asked: new session, close, restart, select a workstream, write to a terminal. |
| Session manager | App shell | event | A 'changed' event, at most one per 40 ms, carrying either nothing (send the whole state) or the ids of the sessions whose own lines changed. |
| Session manager | State file | file | The whole state as compact JSON, written 150 ms after a change that must be kept (60 s for a ticking counter). Status lines, git lines and poll results are not saved at all. |
| Session manager | Claude Code CLI | spawn | `claude --bg` with the session's settings file, model and folder; `claude agents --json` every 20 s (5 s while something settles, 60 s when the window is hidden and nothing runs); stop, respawn, rm. *(crosses Claude's own programs and files)* |
| Claude Code CLI | Claude session | spawn | Claude Code's own business: its background service keeps the session alive. polycli only knows the session id it gets back. |
| Session manager | Terminal client | in-process call | The command line of a terminal (`claude attach <id>` or a shell), text to type, and sizes. |
| Terminal client | Terminal host | event | Messages to the utility process that owns the pseudo-consoles. *(crosses polycli main process)* |
| Terminal host | Terminal client | event | Raw terminal output per terminal id, and the exit code when a terminal's program ends. |
| Terminal client | App shell | event | Each output chunk; the shell keeps it only if the window has that terminal mounted, and groups chunks into frames. |
| Terminal host | Claude session | stdio | A `claude attach <id>` program in a pseudo-console: keystrokes in, Claude's screen out. Closing it does not end the session. *(crosses Claude's own programs and files)* |
| Claude session | Hook helpers | spawn | Claude Code runs `node hook.mjs <event> <slot> <pipe>` with the hook's JSON on stdin for nine events, `status.mjs` for the status line, and `post.mjs` when the session itself decides to message Cowork. |
| Hook helpers | Hook pipe | event | { event, slot, input }: the hook name, polycli's own id for the session, and Claude's hook payload (prompt text, last assistant message, tool input, context use). Dropped if polycli is not running. *(crosses polycli main process)* |
| Hook pipe | Session manager | event | The parsed line. The manager finds the session by slot and updates its status, header and context meter. |
| Session manager | Hook pipe | in-process call | The slot, the workstream's decrypted variables and its plugin and permission choices, written to a file the session is started with. |
| Workstream settings | Session manager | in-process call | A workstream's environment (decrypted only here), enabled plugins, skill overrides and permission rules. |
| Session manager | Claude transcripts | file | The tail of a transcript: the last assistant message, the model, the effort. Read only. *(crosses Claude's own programs and files)* |
| Cowork task | Bridge extension | stdio | A tool name (polycli_list, polycli_link, polycli_send, polycli_read, …) and its arguments, including the link token the task was given. One extension process serves every task, so it keeps nothing per caller. |
| Bridge extension | Install token | file | 64 hex characters from %APPDATA%\polycli\bridge.token, read again on every call. |
| Bridge extension | Bridge pipe | event | A named pipe, one connection per call: { token, op, args } in, { ok, result } or { ok: false, error } out. The extension gives up after 38 s because Cowork's relay fails a call at 60 s. *(crosses polycli main process)* |
| Bridge pipe | Cowork engine | in-process call | The op and its arguments, only after the token matched. The result or the error text goes back as the answer. |
| Cowork engine | App shell | event | 'A link or a prompt waits for you' (the taskbar flashes) and the Cowork part of the state: pending links, prompts awaiting approval, and for the workstreams on screen their recent prompts, messages and artifacts. |
| App shell | Cowork engine | in-process call | Approve or reject a link (with the workstream chosen) or a prompt (possibly edited), revoke a link, mute requests, switch automatic acceptance. |
| Cowork engine | Session manager | in-process call | Two parts typed into the session's pane as the user would: a fixed first line naming the turn and the link, then the task's text as a bracketed paste, then Enter. Only when the session is idle, attached, and nobody has typed in it for 5 s. |
| Session manager | Cowork engine | event | Every hook of every session, before the manager acts on it, and every status change. Cowork uses UserPromptSubmit to see its prompt arrive, Stop to take the answer, and CoworkPost for a message back. |
| Cowork engine | Cowork history | file | The last 300 prompts with their responses (64 KB each at most) and the last 300 messages back (7 days), written 400 ms after a change and only if the content differs. |
| App shell | Artifact list | in-process call | A workstream id or 'all', a search string, an item id. Items come back with a route: a link opens in the user's browser, a file in the app's own preview. |
| Artifact list | Cowork engine | in-process call | What Cowork tasks registered (title, kind, link or path, topics). |
| Artifact list | Claude transcripts | file | Only the lines added since the last scan: published claude.ai pages and documents the session wrote. What each transcript held is remembered between starts. *(crosses Claude's own programs and files)* |
| App shell | Review light | in-process call | Counts and colors for the window; the findings when their panel opens; a verdict, which polywatch's own command writes. |
| Review light | polywatch ledger | file | Appended lines only. A finding counts as open until it has a verdict, its file changed after it was found, or two weeks passed. |
| App shell | Board | in-process call | Card edits and chat messages by workstream id; the board streams the answer back as events. Cards live in the project folder (.polycli/board.json), so they can be committed. |
| Board | Claude Code CLI | spawn | A headless run per card message, in the workstream folder, with edits accepted and a fixed tool list. *(crosses Claude's own programs and files)* |
| Time and tokens | Session manager | in-process call | Seconds and tokens per hour and workstream, saved within a minute rather than at once. |
| App shell | Updater | in-process call | The update status for the window (available, downloaded), and the user's word to install now. |
| Updater | GitHub Releases | https | The latest release's version and installer, at start and every six hours. |
| App shell | Tests runner | in-process call | Which package.json script to run for a workstream; pass and fail counts and failing test names come back as events and are kept in .polycli/test-runs.json. |
| App shell | Time and tokens | in-process call | Whether polycli is the focused window and how long the machine has been idle, which decide if a second counts as worked. |
| App shell | Workstream settings | in-process call | For the Settings dialog: the plugins, skills and MCP servers Claude Code would give a session in this folder, the permission profiles, and installs through `claude plugin install`. |

## Doctrines, guarantees and trade-offs

### Doctrines

- **Hooks are the fast source of a session's status; the poll of `claude agents` is the backstop** hooks arrive at once but can be missed (polycli closed, Escape fires no Stop), and the poll costs about 1.6 s of CPU each time, so it runs rarely unless something is settling
- **A change that only touches a session's own line is neither saved nor sent as a full state** before 0.4.2 every status line update rewrote a 2 MB file and redrew the whole window

### Guarantees

- **Closing polycli, or a pane, never ends a Claude session** a session is a `claude --bg` background session owned by Claude Code; polycli only runs `claude attach` clients in pseudo-consoles and reattaches at start
- **A Cowork prompt passes three checks before a session sees it: the install token, a link the user approved, and approval of the prompt itself or the workstream's policy** the token only proves the caller runs as this Windows user; the link ties one task to one workstream; the last check is about this text
- **A relayed prompt that starts with /, !, # or @ always waits for the user, whatever the policy** those characters switch Claude's input mode (command, shell, memory, file), so the text would not be read as a request
- **Every relayed prompt starts with a fixed line saying it comes from a Cowork task, with nothing in it the task chose** the session, and anyone reading the transcript later, must be able to tell a relayed request from the user's own words; the task's title could itself carry instructions
- **Sending again with the same client_ref never delivers a prompt twice** a call can time out at the relay while polycli is still working; the task retries or reads later, and gets the same turn
- **A state file that cannot be read is never replaced** corrupt: it is renamed and the newest backup loaded; locked: nothing is saved in that run

### Constraints

- **polycli never writes Claude's files itself** a session's hooks, variables and permissions go in a settings file of polycli's own, passed with --settings, so starting a session changes nothing of the user's Claude configuration; the one change polycli can cause, installing a plugin or updating the plugin directory from Settings, is made by Claude Code's own `claude plugin` command
- **The window reaches files, processes and pipes only through the app shell**
- **A call from outside reaches sessions only through the Cowork engine** the pipe server does nothing but check the token and call one function; all rules about links, approval and delivery are in one place
- **The window names an artifact or a file by id; the main process looks the path up again** a page shown in the app must not be able to make polycli open or serve a file that is not listed

### Trade-offs

- **A prompt is delivered by typing into the session's terminal, not through an API** the claude CLI has no command to send text to a running background session; the cost is that delivery depends on the pane (attached, idle, nobody typing) and is confirmed only when the UserPromptSubmit hook shows the turn's marker

### Risks

- **A turn that ends without a Stop hook is answered from the transcript, and marked as such** Escape and a restart of polycli fire no Stop; the answer is then the last assistant text written after the turn began, which may be partial

