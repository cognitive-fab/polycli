'use strict';
// Workstreams, Claude sessions and shells: their lifecycle, their status, and the
// terminals that show them.
//
// A Claude session is a `claude --bg` background session. polycli shows it through a
// pty running `claude attach <bgId>`; closing that pty never ends the session.
// Status comes from hook events (fast) reconciled against `claude agents --json`
// (slow, but authoritative on whether the session exists and is stopped).
const crypto = require('crypto');
const { Pins } = require('./pins');
const kinds = require('./shellkinds');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const claude = require('./claude');
const store = require('./store');
const { writeSettings } = require('./hooks');
const { cleanEnv } = require('./env');
const secrets = require('./secrets');
const gitinfo = require('./git');
const { paths, checkedDir, tildify } = require('./paths');
const { DEFAULT_PROFILES, cleanPermissions, cleanProfile, sessionPermissions } = require('./profiles');

const MODELS = ['', 'opus', 'sonnet', 'haiku'];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
// Never offers bypassPermissions: polycli does not launch sessions that skip prompts.
const NO_REMOTE_VARS = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))$/i;
const PERMISSION_MODES =['', 'default', 'acceptEdits', 'plan'];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ENV_MAX = 50;
// The note comes back as the answer itself, not as a file Claude writes: no tool, so no
// permission prompt, and nothing for the session to decide about where to write it.
const HANDOFF_START = '<<<HANDOFF', HANDOFF_END = 'HANDOFF>>>';
const HANDOFF_PROMPT = `Write a hand-off note for a new Claude session that will continue this work. Cover: the goal; what is done; the decisions made and why; what is in progress; the next steps; the files, commands and branches that matter; and anything you were told to avoid or to be careful with. Write it for a reader who has none of this conversation. Reply with the note only, in Markdown, between a line ${HANDOFF_START} and a line ${HANDOFF_END}. Don't use any tool, and don't continue the work.`;
const JUSTIFY_PROMPT = 'Audit the diff of the work you did here before it goes further. Look at it with git diff (the uncommitted changes, and the commits on this branch that are not pushed yet). For each hunk, give its file and lines and one line on why it is required for what I asked. Then list separately the hunks you cannot justify that way: changes I did not ask for, leftovers from debugging, guards or checks nothing needs, and code that changes behavior beyond the request. Do not change, revert or commit anything: report only, and I will decide what goes.';
const SKILL_LEVELS = ['off', 'name-only', 'user-invocable-only'];
const PLUGIN_ID = /^[\w.@+-]{1,120}$/;
const SKILL_NAME = /^[\w.:+-]{1,120}$/;
// Plugin switches: { 'name@marketplace': true | false }; an absent plugin follows Claude.
function cleanPluginSwitches(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('plugins must be an object');
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (!PLUGIN_ID.test(k)) throw new Error(`"${String(k).slice(0, 60)}" is not a plugin id`);
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}
// Skill switches: { name: 'off' | 'name-only' | 'user-invocable-only' }; absent = on.
function cleanSkillSwitches(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('skills must be an object');
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (!SKILL_NAME.test(k)) throw new Error(`"${String(k).slice(0, 60)}" is not a skill name`);
    if (SKILL_LEVELS.includes(v)) out[k] = v;
  }
  return out;
}
const DOC_EXT = /\.(md|html?|pdf|docx?|pptx?|xlsx?|csv|txt)$/i;
// How often `claude agents` is asked (docs/design/plan-after-review.md 2.1): the call costs
// about 1.6 s of CPU, and hooks already report most changes. Often only while something
// is settling; rarely when the window is hidden and nothing runs.
const POLL_SETTLING_MS = 5000;
const POLL_MS = 20000;
const POLL_HIDDEN_MS = 60000;
// Background refresh of the git line (2.2): the workstreams on screen, and rarely the others.
const GIT_STALE_MS = 15000;
const GIT_STALE_OTHER_MS = 120000;
const PR_STALE_MS = 60000;    // gh pr view is slower; refreshed less often
const PROMPT_MAX = 8000;              // characters kept per prompt
const PROMPT_KEEP = 200;              // prompts kept per session
const PROMPT_FILE_MAX = 1 << 20;      // the file is cut back to PROMPT_KEEP lines past this size
const promptFile = id => path.join(paths.prompts, `${id}.jsonl`);
const dirKey = d => path.resolve(d).toLowerCase();
// `claude agents --json`: a session whose process runs has a `pid` and a `status`
// (idle / busy). `state` is the task state shown in agent view: blocked (waiting for
// input), working, done (the task is finished; the process may still run, e.g. after
// a turn that completed the work), stopped. So `done` alone does not mean ended.
// A freshly launched session has no pid yet for a few seconds (more under load) and
// reads `blocked`. Ended = no entry, or no pid together with `stopped` / `done`.
// After a reboot the background processes are gone and Claude lists those sessions with
// status "failed" (no pid, no state): ended too.
const running = e => !!e && (e.pid != null || !(['stopped', 'done', 'failed'].includes(e.state) || e.status === 'failed'));
const waiting = e => e.status === 'idle' || e.state === 'blocked';
// Pane writes that are not the user typing: focus and SGR mouse reports, the keys that
// only scroll Claude's transcript (Page Up/Down, Ctrl+Home/End; the prompt list uses
// them), and the terminal's replies to queries (DA, DSR, DECRQM, OSC, DCS).
const NOT_TYPING = /^(?:\x1b\[[IO]|\x1b\[[56]~|\x1b\[1;5[FH]|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[?>]?[\d;]*[cRn]|\x1b\[\??[\d;]*\$y|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

// Other coding CLIs hosted as a shell tab. The key (MISTRAL_API_KEY) comes from the
// workstream's environment variables or the Windows environment, like any shell's.
const AGENTS = { mistral: { label: 'mistral', command: 'vibe' } };

const newId = () => crypto.randomUUID();
const now = () => Date.now();
const clip = (s, n) => (typeof s === 'string' ? (s.length > n ? s.slice(0, n - 1) + '…' : s) : null);
// Terminal output as plain text: no escape sequences, whitespace collapsed.
const screenText = s => s.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]/g, ' ').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\s+/g, ' ');

function cleanLabel(s, what) {
  if (typeof s !== 'string') throw new Error(`${what} is required`);
  const t = s.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!t) throw new Error(`${what} is required`);
  if (t.length > 60) throw new Error(`${what} is too long (60 characters max)`);
  return t;
}

// claude-opus-5-5 → Opus 5.5 (used until the statusLine reports a display name).
function modelDisplay(id) {
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/.exec(id || '');
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : id || null;
}

function git(cwd, args) {
  return new Promise(resolve => execFile('git', ['-C', cwd, ...args], { env: cleanEnv(), windowsHide: true, timeout: 5000, encoding: 'utf8' },
    (err, out) => resolve(err ? null : out.trim())));
}

// Last assistant entry of a transcript, reading only its tail.
function transcriptTail(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const l of lines) {
      if (!l.includes('"assistant"')) continue;
      try { const j = JSON.parse(l); if (j.type === 'assistant') return j; } catch {}
    }
  } catch {}
  return null;
}

class Manager extends EventEmitter {
  constructor(pty) {
    super();
    this.pty = pty;
    this.state = store.load();
    this.reasons = {};                // why changed() was called, counted (diagnostics)
    if (!Array.isArray(this.state.profiles) || !this.state.profiles.length) this.state.profiles = DEFAULT_PROFILES.map(cleanProfile);
    this.plan = claude.planName();
    this.expectExit = new Set();      // terminal ids we are closing on purpose
    this.reattachLog = new Map();     // session id → recent reattach timestamps
    this.blockedPolls = new Map();    // session id → consecutive "blocked" polls while busy
    this.workingPolls = new Map();    // session id → consecutive "working" polls while it says needs-you
    this.endedPolls = new Map();      // session id → consecutive stopped/done/missing polls
    this.windowShown = () => true;    // set by main.js: the window is visible and not minimized
    this.lastPollAt = 0;
    this.promptCache = new Map();     // session id → { sig, list } (see prompts)
    this.pollCount = 0;
    this.reviving = new Set();        // session ids reopenAll has yet to reattach or restart
    this.ops = new Map();             // session id → in-flight lifecycle operation
    this.lastOutput = new Map();      // terminal id → time of last output
    this.lastInput = new Map();       // terminal id → time the user last typed in the pane
    this.gitByDir = new Map();        // folder → { info, repo, pr, deploy, at, prAt, busy }; not saved
    this.gitTimers = new Map();       // folder → debounce timer
    this.nudges = new Map();          // terminal id → resize timers of its latest attach
    pty.on('data', (id, data) => {
      this.lastOutput.set(id, now());
      if (id.startsWith('h:')) this.pins.onData(id.slice(2), data);
    });
    this.pins = new Pins(this);
    this.shellRuns = new Set();       // shell ids with a ▶ Run in progress
    pty.on('exit', (id, code) => this.onTermExit(id, code));
    pty.on('error', (id, message) => this.onTermExit(id, -1, message));
  }

  // ---------- state ----------
  // `persist`: false for what the next start reads again anyway (the status line, the git
  // line, what `claude agents` says); 'lazy' for what can wait a minute (a running timer).
  // `reason` is counted for the diagnostics (main.js).
  // `sessions`: the change is only in what these sessions show (their header, context
  // meter, git line): the window gets a small update for them instead of the whole state.
  changed({ persist = true, reason = 'other', sessions = null } = {}) {
    this.reasons[reason] = (this.reasons[reason] || 0) + 1;
    if (persist) store.save(this.state, { lazy: persist === 'lazy' });
    if (sessions && this.dirty !== 'all') { this.dirty = this.dirty || new Set(); for (const id of sessions) this.dirty.add(id); }
    else this.dirty = 'all';
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const dirty = this.dirty;
      this.dirty = null;
      this.emit('changed', dirty === 'all' || !dirty ? null : [...dirty]);
    }, 40);
  }
  // One session as the window sees it. What the window never draws stays here: the
  // documents and links a session made (the Artifacts view asks for its own list).
  sessionView(s) {
    const here = s.liveCwd || s.cwd;
    const g = this.gitByDir.get(dirKey(here));
    const w = this.state.workstreams.find(x => x.id === s.workstreamId);
    const git = g && g.info ? { ...g.info, files: undefined, repo: g.repo, pr: g.pr } : null;
    const deploy = w?.deploy ? { command: w.deploy, cwdShort: tildify(here) } : g?.deploy ? { command: g.deploy.command, cwdShort: tildify(g.deploy.cwd), detected: true } : null;
    return { ...s, documents: undefined, links: undefined, git, deploy, termLive: this.pty.isLive(`s:${s.id}`), trustLive: this.pty.isLive(`t:${s.id}`), cwdShort: tildify(here), startedShort: tildify(s.cwd),
      worktree: (/[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/.exec(here) || [])[1] || null };
  }
  // The small update for `ids` (see changed).
  patch(ids) {
    return { sessions: this.state.sessions.filter(s => ids.includes(s.id)).map(s => this.sessionView(s)), planUsage: this.planUsage || null };
  }
  snapshot() {
    return {
      workstreams: this.state.workstreams.map(w => ({ ...w, env: (w.env || []).map(e => ({ name: e.name })), uses: w.uses || [], envRev: w.envRev || 0, cfgRev: w.cfgRev || 0, folderShort: tildify(w.folder) })),
      sessions: this.state.sessions.map(s => this.sessionView(s)),
      shells: this.state.shells.map(h => ({ ...h, termLive: this.pty.isLive(`h:${h.id}`), cwdShort: tildify(h.cwd) })),
      ui: this.state.ui,
      plan: this.plan,
      planUsage: this.planUsage || null,
      profiles: this.state.profiles,
    };
  }
  ws(id) {
    const w = this.state.workstreams.find(x => x.id === id);
    if (!w) throw new Error('unknown workstream');
    return w;
  }
  session(id) {
    const s = this.state.sessions.find(x => x.id === id);
    if (!s) throw new Error('unknown session');
    return s;
  }
  shell(id) {
    const h = this.state.shells.find(x => x.id === id);
    if (!h) throw new Error('unknown shell');
    return h;
  }
  set(s, patch) {
    const before = s.state;
    Object.assign(s, patch);
    // Not cleared on idle: Claude reports a session waiting on a question as blocked, and
    // the poll then settles it as idle while the question is still on screen. The hooks
    // clear it (answer, Stop, next prompt); a session that is gone clears it here.
    // A reattach (detached, starting) keeps it: the question is still on screen. Launch
    // and restart start a new process and clear it themselves.
    if (['closed', 'failed'].includes(patch.state)) s.asking = null;
    if (patch.state && patch.state !== before) {
      s.stateSince = now();
      store.event('state', { session: s.id, from: before, to: patch.state });
      this.emit('session-state', s, before, patch.state);
      if (patch.state === 'needs-you') this.emit('attention', s);
      // A Restart asked for while Claude was working (restartWorkstreamSessions).
      if (patch.state === 'idle' && s.restartWhenIdle && !s.asking) {
        delete s.restartWhenIdle;
        setImmediate(() => this.restartSession(s.id).catch(e => this.set(s, { error: clip(String(e.message || e), 300) })));
      }
    }
    this.changed();
  }

  // ---------- workstreams ----------
  createWorkstream({ name, folder, color }) {
    const w = { id: newId(), name: cleanLabel(name, 'Name'), folder: checkedDir(folder), color: /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#7c8cf8', createdAt: now() };
    this.state.workstreams.push(w);
    this.state.ui.activeWorkstream = w.id;
    this.changed();
    return w;
  }
  // Archive: close the workstream's sessions (conversations are kept) and shells, and
  // hide it from the rail. Restore brings it back; its sessions reopen from Closed.
  async archiveWorkstream({ id }) {
    const w = this.ws(id);
    const working = this.state.sessions.find(s => s.workstreamId === id && ['busy', 'needs-you'].includes(s.state));
    if (working) throw new Error(`Claude is working in ${working.name}; wait until it is idle.`);
    for (const s of this.state.sessions.filter(x => x.workstreamId === id && (x.open || this.pty.isLive(`t:${x.id}`)))) await this.closeSession(s.id);
    for (const h of this.state.shells.filter(x => x.workstreamId === id)) await this.closeShell(h.id);
    w.archived = now();
    if (this.state.ui.activeWorkstream === id) this.state.ui.activeWorkstream = this.state.workstreams.find(x => !x.archived)?.id || null;
    store.event('workstream-archive', { workstream: id });
    this.changed();
  }
  restoreWorkstream({ id }) {
    const w = this.ws(id);
    delete w.archived;
    this.state.ui.activeWorkstream = id;
    store.event('workstream-restore', { workstream: id });
    this.changed();
  }
  // Archived workstreams start nothing until they are restored.
  liveWs(id) {
    const w = this.ws(id);
    if (w.archived) throw new Error(`${w.name} is archived; restore it first.`);
    return w;
  }
  renameWorkstream({ id, name }) {
    const w = this.ws(id);
    w.name = cleanLabel(name, 'Name');
    this.changed();
  }
  // Workstream settings. env: [{ name, value? }]; a missing value keeps the stored one.
  // uses: names of global variables this workstream relies on (bookkeeping only).
  updateWorkstream({ id, name, color, env, uses, deploy, coworkSend, plugins, skills, mcpOff, profile, perm }) {
    const w = this.ws(id);
    // Claude configuration (docs/design/v0.4.md §1, §2). Only overrides are stored; a
    // change marks the workstream's sessions as needing a Restart (cfgRev).
    // Compared as what the session's settings file would get, so saving the dialog without
    // a change (or with only a rename) doesn't ask every session for a Restart.
    const cfgBefore = JSON.stringify(this.sessionConfig(w));
    if (plugins !== undefined) w.plugins = cleanPluginSwitches(plugins);
    if (skills !== undefined) w.skills = cleanSkillSwitches(skills);
    if (mcpOff !== undefined) {
      if (!Array.isArray(mcpOff)) throw new Error('mcpOff must be a list');
      w.mcpOff = [...new Set(mcpOff.map(s => String(s ?? '').trim()).filter(s => s && s.length <= 120))].slice(0, 100);
    }
    if (profile !== undefined) {
      if (profile && !this.state.profiles.some(p => p.id === profile)) throw new Error('unknown permission profile');
      w.profile = profile || 'standard';
    }
    if (perm !== undefined) w.perm = cleanPermissions(perm || {});
    if (JSON.stringify(this.sessionConfig(w)) !== cfgBefore) w.cfgRev = (w.cfgRev || 0) + 1;
    // Cowork bridge policy for prompts: ask (default) or allow.
    if (coworkSend !== undefined) w.coworkSend = coworkSend === 'allow' ? 'allow' : 'ask';
    if (deploy !== undefined) {
      const d = String(deploy ?? '').trim();
      if (d.length > 500 || /[\r\n\0]/.test(d)) throw new Error('The deploy command must be one line');
      w.deploy = d || null;
    }
    if (name !== undefined) w.name = cleanLabel(name, 'Name');
    if (color !== undefined && /^#[0-9a-f]{6}$/i.test(color)) w.color = color;
    if (env !== undefined) {
      if (!Array.isArray(env) || env.length > ENV_MAX) throw new Error(`At most ${ENV_MAX} variables`);
      const old = new Map((w.env || []).map(e => [e.name.toUpperCase(), e]));
      const seen = new Set();
      const next = [];
      for (const e of env) {
        const n = String(e?.name ?? '').trim();
        if (!ENV_NAME.test(n)) throw new Error(`"${clip(n, 40)}" is not a valid variable name`);
        if (seen.has(n.toUpperCase())) throw new Error(`${n} is listed twice`);
        seen.add(n.toUpperCase());
        if (typeof e.value === 'string') {
          if (e.value.length > 8192 || e.value.includes('\0')) throw new Error(`The value of ${n} is too long or invalid`);
          next.push({ name: n, enc: secrets.encrypt(e.value) });
        } else if (old.has(n.toUpperCase())) {
          next.push({ name: n, enc: old.get(n.toUpperCase()).enc });
        } else {
          throw new Error(`${n} needs a value`);
        }
      }
      const before = JSON.stringify(w.env || []);
      w.env = next;
      if (JSON.stringify(next) !== before) w.envRev = (w.envRev || 0) + 1;
    }
    if (uses !== undefined) {
      if (!Array.isArray(uses)) throw new Error('uses must be a list');
      w.uses = [...new Set(uses.map(u => String(u)).filter(u => ENV_NAME.test(u)))].slice(0, 200);
    }
    this.changed();
  }
  // The workstream's variables, decrypted, for a settings file or a shell.
  envFor(w) {
    const out = {};
    for (const e of w.env || []) out[e.name] = secrets.decrypt(e.enc);
    return out;
  }
  // Writes the session's settings file with the current workstream environment and
  // records which revision the session will run with.
  writeSessionSettings(s) {
    const w = this.ws(s.workstreamId);
    s.envRev = w.envRev || 0;
    s.cfgRev = w.cfgRev || 0;
    return writeSettings(s.id, this.envFor(w), this.sessionConfig(w));
  }
  // What a workstream sets in Claude for its sessions: plugins and skills switched on or
  // off, and the permissions of its profile, its own rules and its MCP servers that are off.
  sessionConfig(w) {
    const nonEmpty = o => (o && Object.keys(o).length ? o : null);
    return { enabledPlugins: nonEmpty(w.plugins), skillOverrides: nonEmpty(w.skills), permissions: sessionPermissions(w, this.state.profiles) };
  }

  // Permission profiles, shared by all workstreams. A change reaches the sessions of every
  // workstream that uses a changed profile on their next Restart.
  setProfiles(list) {
    if (!Array.isArray(list) || !list.length || list.length > 30) throw new Error('Between 1 and 30 profiles');
    const next = list.map(cleanProfile);
    const ids = new Set();
    for (const p of next) { if (ids.has(p.id)) throw new Error(`Two profiles are named ${p.name}`); ids.add(p.id); }
    if (!ids.has('standard')) throw new Error('The Standard profile can be changed but not removed');
    // A workstream needs a Restart only if what its sessions get actually changed.
    const before = new Map(this.state.workstreams.map(w => [w.id, JSON.stringify(sessionPermissions(w, this.state.profiles))]));
    this.state.profiles = next;
    for (const w of this.state.workstreams) {
      if (!ids.has(w.profile || 'standard')) w.profile = 'standard';
      if (before.get(w.id) !== JSON.stringify(sessionPermissions(w, next))) w.cfgRev = (w.cfgRev || 0) + 1;
    }
    this.changed();
  }

  // Restart the open sessions of a workstream whose settings are behind its current
  // configuration or environment. A session Claude is working in restarts as soon as it is
  // idle, so no answer is cut off.
  restartWorkstreamSessions(workstreamId) {
    const w = this.ws(workstreamId);
    const stale = this.state.sessions.filter(s => s.workstreamId === w.id && s.open && s.state !== 'closed'
      && ((s.envRev || 0) !== (w.envRev || 0) || (s.cfgRev || 0) !== (w.cfgRev || 0)));
    let now = 0, later = 0;
    for (const s of stale) {
      if (['busy', 'needs-you'].includes(s.state) || s.asking) { s.restartWhenIdle = true; later++; continue; }
      now++;
      this.restartSession(s.id).catch(e => this.set(s, { error: clip(String(e.message || e), 300) }));
    }
    this.changed();
    return { now, later };
  }

  setActive(id) {
    if (id) this.ws(id);
    this.state.ui.activeWorkstream = id;
    this.changed();
    // Its git lines were refreshed rarely while it was not on screen.
    for (const s of this.state.sessions) {
      if (s.workstreamId !== id || !s.open || s.state === 'closed') continue;
      const g = this.gitByDir.get(dirKey(s.liveCwd || s.cwd));
      if (!g || now() - g.at > GIT_STALE_MS) this.refreshGit(s.liveCwd || s.cwd);
    }
  }
  setUi(patch) {
    for (const k of ['activeTab', 'collapsed']) if (k in patch) this.state.ui[k] = patch[k];
    if ('theme' in patch && ['system', 'light', 'dark'].includes(patch.theme)) this.state.ui.theme = patch.theme;
    if ('view' in patch && ['main', 'board', 'architecture', 'docs', 'tests', 'artifacts', 'worktrees'].includes(patch.view)) this.state.ui.view = patch.view;
    if ('remoteDefault' in patch) this.state.ui.remoteDefault = !!patch.remoteDefault;
    // Split view: 1, 2 or 4 panes, each showing a workstream and one of its tabs.
    if (patch.split && typeof patch.split === 'object') {
      const p = patch.split;
      const id = v => (typeof v === 'string' && v.length < 80 ? v : null);
      const layout = [1, 2, 4].includes(p.layout) ? p.layout : 1;
      this.state.ui.split = {
        layout,
        focus: Number.isInteger(p.focus) && p.focus >= 0 && p.focus < layout ? p.focus : 0,
        slots: Array.from({ length: 4 }, (_, i) => ({ ws: id(p.slots?.[i]?.ws), tab: id(p.slots?.[i]?.tab) })),
      };
    }
    if ('promptsHidden' in patch) this.state.ui.promptsHidden = !!patch.promptsHidden;
    this.changed();
  }

  // ---------- Claude sessions ----------
  // remote: start with Remote Control on (claude.ai/code and the mobile app). Defaults
  // to the last choice in the New session dialog, on until changed; off in smoke runs.
  async newSession({ workstreamId, role, cwd, model = '', effort = '', permissionMode = '', remote }) {
    if (remote === undefined) remote = !process.env.POLYCLI_SMOKE && this.state.ui.remoteDefault !== false;
    const w = this.liveWs(workstreamId);
    // Remote Control needs a claude.ai login: not with an API key, a gateway or a cloud provider.
    if ((w.env || []).some(e => NO_REMOTE_VARS.test(e.name)) || globalNoRemote()) remote = false;
    if (!MODELS.includes(model)) throw new Error('unknown model');
    if (!EFFORTS.includes(effort)) throw new Error('unknown effort');
    if (!PERMISSION_MODES.includes(permissionMode)) throw new Error('unknown permission mode');
    const s = {
      id: newId(), workstreamId: w.id, role: cleanLabel(role, 'Role'), cwd: checkedDir(cwd || w.folder),
      model, effort, permissionMode, remote: !!remote, bgId: null, sessionId: null, transcriptPath: null,
      state: 'starting', stateSince: now(), attention: null, lastPrompt: null, lastMessage: null, error: null,
      header: { version: null, model: null, effort: effort || null, branch: null }, documents: [],
      open: true, createdAt: now(),
    };
    s.name = `${w.name} · ${s.role}`;
    this.state.sessions.push(s);
    this.state.ui.activeTab = `s:${s.id}`;
    this.changed();
    store.event('session-new', { session: s.id, cwd: s.cwd });
    git(s.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).then(b => { s.header.branch = b; this.changed(); });
    // The launch takes a few seconds and reports into the record (failed + error), so
    // the caller gets the session as soon as its settings are valid.
    this.launch(s).catch(e => this.set(s, { state: 'failed', error: clip(String(e.message || e), 400) }));
    return s;
  }

  async launch(s) {
    if (!claude.isTrusted(s.cwd)) return this.startTrust(s);
    this.set(s, { state: 'starting', error: null, asking: null });
    const settingsFile = this.writeSessionSettings(s);
    const r = await claude.launchBg({ cwd: s.cwd, name: s.name, settingsFile, model: s.model, effort: s.effort, permissionMode: s.permissionMode, remote: !!s.remote });
    if (r.untrusted) return this.startTrust(s);
    if (!r.ok) return this.set(s, { state: 'failed', error: clip(r.out.trim(), 400) || 'claude --bg failed' });
    this.set(s, { bgId: r.bgId });
    store.event('session-launched', { session: s.id, bgId: r.bgId });
    if (s.open) this.attach(s);
  }

  // Untrusted folder: the user answers Claude's own trust prompt in an interactive
  // `claude` pane; polycli never accepts trust on the user's behalf.
  startTrust(s) {
    this.set(s, { state: 'untrusted', error: null });
    const id = `t:${s.id}`;
    if (this.pty.isLive(id)) return;
    this.pty.spawn(id, claude.exe(), [], { cwd: s.cwd, env: cleanEnv(), cols: 120, rows: 32 });
    this.state.ui.activeTab = id;
    this.changed();
  }

  attach(s) {
    const id = `s:${s.id}`;
    if (!s.bgId || this.pty.isLive(id)) return;
    this.pty.spawn(id, claude.exe(), ['attach', s.bgId], { cwd: s.cwd, env: cleanEnv(), cols: s.cols || 120, rows: s.rows || 32 });
    s.elsewhere = false;
    // The pane's size reaches the pty right after the spawn, sometimes before `claude
    // attach` listens for resizes; it then draws for 120x32 in a bigger pane, garbled.
    // Resize again once it runs (one row off and back, so it redraws).
    // A new attach drops the timers of an earlier one on the same terminal.
    for (const timer of this.nudges.get(id) || []) clearTimeout(timer);
    const timers = [];
    this.nudges.set(id, timers);
    for (const ms of [1500, 4000]) {
      timers.push(setTimeout(() => {
        if (!this.pty.isLive(id) || !s.cols || !s.rows) return;
        this.pty.resize(id, s.cols, Math.max(2, s.rows - 1));
        timers.push(setTimeout(() => { if (this.pty.isLive(id)) this.pty.resize(id, s.cols, s.rows); }, 150));
      }, ms));
    }
    if (['closed', 'detached', 'failed'].includes(s.state)) this.set(s, { state: 'starting' });
    // Attaching to a session that is already running doesn't always produce a
    // statusLine, so settle "starting" from the next polls (see pollOnce).
    this.schedulePoll(2500);
    this.changed();
  }

  detachTerm(id) {
    if (!this.pty.isLive(id)) return Promise.resolve();
    this.expectExit.add(id);
    return new Promise(resolve => {
      const done = () => { clearTimeout(t); this.pty.off('exit', onExit); resolve(); };
      const onExit = x => { if (x === id) done(); };
      const t = setTimeout(done, 4000);
      this.pty.on('exit', onExit);
      this.pty.kill(id);
    });
  }

  // One lifecycle operation per session at a time.
  async op(s, fn) {
    if (this.ops.get(s.id)) throw new Error('busy with another action, try again in a moment');
    this.ops.set(s.id, true);
    s.opAt = now();
    try { return await fn(); } finally { this.ops.delete(s.id); s.opAt = now(); this.changed(); }
  }

  // Justify the diff: the session lists why each hunk of its work is needed and which it
  // can't justify, changing nothing. Report-only adaptation of the "pre-submit diff audit"
  // in Goel et al., "How Much Do Coding Agents Over-Edit, and Why?" (arXiv 2611.34875):
  // such an audit is right two times in three but finds about a third of unneeded code,
  // and letting it delete broke 1.8% of patches, so the user decides.
  justifyDiff(id) {
    const s = this.session(id);
    if (s.state !== 'idle') throw new Error('Wait until Claude is idle in this session');
    return this.submitPrompt(id, JUSTIFY_PROMPT);
  }

  // ---------- context: compact and hand off (docs/design/v0.4.md §4) ----------
  compactSession(id) {
    const s = this.session(id);
    if (s.state !== 'idle') throw new Error('Wait until Claude is idle in this session');
    return this.submitPrompt(id, '/compact');
  }

  // The session writes a hand-off note for a new session as its answer; polycli saves it
  // to the folder's .polycli/handoff. Resolves with the note once the session has
  // stopped (the user reads and may edit it before startHandoff).
  async handOff(id) {
    const s = this.session(id);
    if (s.state !== 'idle' || !this.pty.isLive(`s:${s.id}`)) throw new Error('Wait until Claude is idle in this session');
    if (s.handingOff) throw new Error('A hand-off note is already being written');
    s.handingOff = { since: now() };
    this.changed();
    try {
      const t0 = now();
      await this.submitPrompt(s.id, HANDOFF_PROMPT);
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      let text = null;
      while (now() - t0 < 15 * 60000 && text === null) {
        await sleep(1000);
        if (['closed', 'failed'].includes(s.state)) break;
        if (s.state !== 'idle' || (s.stateSince || 0) <= t0) continue;
        const last = s.transcriptPath && transcriptTail(s.transcriptPath);
        const answer = (last?.message?.content || []).map(c => (c.type === 'text' ? c.text : '')).join('\n');
        const m = new RegExp(`${HANDOFF_START}\\s*\\n([\\s\\S]*?)\\n\\s*${HANDOFF_END}`).exec(answer);
        text = m ? m[1].trim() : answer.trim() || null;
      }
      if (!text) throw new Error('The session did not answer with a hand-off note');
      const dir = path.join(s.liveCwd || s.cwd, '.polycli', 'handoff');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
      const file = path.join(dir, `${s.role.replace(/[^\w-]+/g, '-').slice(0, 40) || 'session'}-${stamp}.md`);
      fs.writeFileSync(file, `# Hand-off from ${s.name}\n\n${text}\n`);
      return { path: file, text: fs.readFileSync(file, 'utf8') };
    } finally {
      s.handingOff = null;
      this.changed();
    }
  }

  // A new session in the same folder, model, effort and mode continues from the note
  // (edited text saved first); the old one is closed, its conversation kept.
  async startHandoff({ id, path: file, text }) {
    const s = this.session(id);
    const dir = path.join(s.liveCwd || s.cwd, '.polycli', 'handoff');
    const full = path.resolve(String(file || ''));
    if (path.dirname(full).toLowerCase() !== path.resolve(dir).toLowerCase() || !fs.existsSync(full)) throw new Error('Not this session\'s hand-off note');
    if (typeof text === 'string') {
      if (text.length > 200000) throw new Error('The note is too long');
      fs.writeFileSync(full, text);
    }
    const m = /^(.*?)(?:\s+(\d+))?$/.exec(s.role);
    const taken = new Set(this.state.sessions.filter(x => x.workstreamId === s.workstreamId).map(x => x.role));
    let n = m[2] ? +m[2] + 1 : 2, role;
    do { role = `${m[1]} ${n++}`.slice(0, 60); } while (taken.has(role));
    const next = await this.newSession({ workstreamId: s.workstreamId, role, cwd: s.liveCwd || s.cwd, model: s.model || '', effort: s.effort || '', permissionMode: s.permissionMode || '', remote: !!s.remote });
    next.handoffFrom = { id: s.id, name: s.name, note: full };
    this.changed();
    (async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const t0 = now();
      while (now() - t0 < 120000 && !(next.state === 'idle' && this.pty.isLive(`s:${next.id}`))) await sleep(500);
      if (next.state !== 'idle') return this.set(next, { error: 'The new session did not start; the hand-off note is at ' + full });
      // The note goes in the prompt itself (no file to read, so no permission prompt), after
      // a typed line that says what it is: Claude treats a long paste as data otherwise.
      const note = fs.readFileSync(full, 'utf8');
      await this.pasteAndSubmit(next, [`Continue the work described in the hand-off note below, written for you by the previous session on this work ("${s.name}"; saved at ${full.replace(/\\/g, '/')}). Start by saying in two lines what you understand the next step to be.`, note]);
      await this.closeSession(s.id);
    })().catch(e => this.set(next, { error: clip(String(e.message || e), 300) }));
    return next.id;
  }

  closeSession(id) {
    const s = this.session(id);
    return this.op(s, async () => {
      s.open = false;
      if (s.bgId) {
        const r = await claude.stop(s.bgId);
        if (!r.ok && !/not found|no such|already/i.test(r.out)) this.set(s, { error: clip(r.out.trim(), 300) });
      }
      await this.detachTerm(`s:${s.id}`);
      await this.detachTerm(`t:${s.id}`);
      this.set(s, { state: s.bgId ? 'closed' : 'failed', attention: null });
      store.event('session-close', { session: s.id });
    });
  }

  reopenSession(id) {
    const s = this.session(id);
    this.liveWs(s.workstreamId);
    return this.op(s, async () => {
      s.open = true;
      this.state.ui.activeWorkstream = s.workstreamId;
      this.state.ui.activeTab = `s:${s.id}`;
      if (!s.bgId) return this.launch(s);
      this.writeSessionSettings(s);   // a stopped session restarts from it on attach
      this.attach(s);     // attach also restarts a stopped session
      store.event('session-reopen', { session: s.id });
    });
  }

  restartSession(id) {
    const s = this.session(id);
    this.liveWs(s.workstreamId);
    return this.op(s, async () => {
      if (!s.bgId) return this.launch(s);
      s.open = true;
      this.set(s, { state: 'starting', attention: null, asking: null, error: null });
      await this.detachTerm(`s:${s.id}`);
      this.writeSessionSettings(s);   // respawn re-reads it: picks up environment changes
      const r = await claude.respawn(s.bgId);
      if (!r.ok) this.set(s, { error: clip(r.out.trim(), 300) });
      this.attach(s);
      store.event('session-restart', { session: s.id });
    });
  }

  deleteSession(id) {
    const s = this.session(id);
    return this.op(s, async () => {
      if (s.bgId) { await claude.stop(s.bgId); await claude.remove(s.bgId); }
      await this.detachTerm(`s:${s.id}`);
      await this.detachTerm(`t:${s.id}`);
      this.state.sessions = this.state.sessions.filter(x => x.id !== s.id);
      try { fs.rmSync(path.join(paths.run, `${s.id}.settings.json`), { force: true }); } catch {}
      try { fs.rmSync(promptFile(s.id), { force: true }); } catch {}
      store.event('session-delete', { session: s.id });
    });
  }

  // ---------- shells ----------
  // `run` is a command for this first start only (Deploy). The stored args stay a plain
  // shell, so restarting polycli never runs it again.
  // kind: pwsh (default), wsl (a distribution) or ssh (a host); see shellkinds.js.
  newShell({ workstreamId, cwd, run, name, agent, kind, distro, host, dir, key, port, user }) {
    const w = this.liveWs(workstreamId);
    const k = agent ? kinds.checkKind({}) : kinds.checkKind({ kind, distro, host, dir, key, port, user });
    const label = name ? cleanLabel(name, 'Name') : agent ? AGENTS[agent].label : k.kind === 'wsl' ? k.distro.toLowerCase() : k.kind === 'ssh' ? k.host : 'pwsh';
    const h = { id: newId(), workstreamId: w.id, name: label, agent: agent || null, ...k, cwd: checkedDir(cwd || w.folder), command: kinds.launch(k, null).file, args: ['-NoLogo'], open: true, state: 'running', createdAt: now() };
    this.state.shells.push(h);
    this.state.ui.activeTab = `h:${h.id}`;
    this.startShell(h, run);
    return h;
  }
  // `pinned`: run is the pinned command, followed by the end marker pins.js waits for.
  startShell(h, run, pinned = false) {
    // A pinned shell runs its command, after the shell it waits for is ready (pins.js).
    if (!run && h.pin?.command) {
      run = this.pins.commandFor(h);
      if (!run) return this.changed();   // waiting, or the shell it waits for is gone
      pinned = true;
    }
    this.pins.started(h);
    h.state = 'running';
    h.waitNote = null;
    const w = this.state.workstreams.find(x => x.id === h.workstreamId);
    h.envRev = w?.envRev || 0;
    let extra = {};
    try { if (w) extra = this.envFor(w); } catch (e) { h.envRev = -1; console.error('shell environment unavailable', e.message); }
    // An agent shell (Mistral Vibe) starts its CLI again on restart and when polycli
    // reopens; the shell stays behind it when the CLI exits.
    run = run || (h.agent && AGENTS[h.agent]?.command);
    const { file, args } = kinds.launch(h, run, pinned);
    this.pty.spawn(`h:${h.id}`, file, args, { cwd: h.cwd, env: cleanEnv(extra), cols: h.cols || 120, rows: h.rows || 32 });
    this.changed();
  }
  restartShell(id) {
    const h = this.shell(id);
    h.open = true;
    if (!this.pty.isLive(`h:${h.id}`) && h.state !== 'waiting') this.startShell(h);
  }
  // Pin (or unpin, with an empty command) and, if asked, run it now.
  async pinShell({ id, command, after, when, text, port, run }) {
    const h = this.shell(id);
    this.pins.setPin(h, { command, after, when, text, port });
    if (run && h.pin) return this.runShell(id);
    // A shell that was waiting (or gave up) has no terminal: start it under its new
    // settings, so an unpinned or changed shell is never left on "Waiting…".
    if (['waiting', 'failed'].includes(h.state) && !this.pty.isLive(`h:${h.id}`)) {
      this.pins.unwait(h);
      this.startShell(h);
    }
  }
  // Run a pinned shell's command again: a fresh shell, waiting first if it depends on another.
  async runShell(id) {
    const h = this.shell(id);
    if (!h.pin?.command) throw new Error('This shell has no pinned command');
    if (this.shellRuns.has(h.id)) return;   // a double click: one run at a time
    this.shellRuns.add(h.id);
    try {
      this.pins.unwait(h);
      await this.detachTerm(`h:${h.id}`);
      h.open = true;
      this.startShell(h);
    } finally {
      this.shellRuns.delete(h.id);
    }
  }
  async closeShell(id) {
    const h = this.shell(id);
    this.pins.unwait(h);
    await this.detachTerm(`h:${h.id}`);
    this.state.shells = this.state.shells.filter(x => x.id !== h.id);
    this.changed();
  }

  // Types a prompt into an attached session the way a person would: bracketed paste,
  // a short gap, then Enter. If Claude doesn't report the prompt (UserPromptSubmit)
  // within a few seconds, Enter is sent once more: right after an attach or respawn
  // the input box can swallow the first one.
  async submitPrompt(id, text) {
    return this.pasteAndSubmit(this.session(id), [text]);
  }
  // Pastes each part (bracketed paste) and then presses Enter. Claude shows a long or
  // multi-line paste as "[Pasted text #n +k lines]" (after up to ~6 s), so either that
  // or the part's first line on screen counts as shown. Only the first part is retried,
  // when nothing showed: right after an attach the TUI drops input.
  async pasteAndSubmit(s, parts) {
    for (const text of parts) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('empty prompt');
      if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw new Error('prompt contains control characters');
    }
    const term = `s:${s.id}`;
    if (!this.pty.isLive(term)) throw new Error('session is not attached');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const before = s.promptSeq || 0;
    const plain = str => str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\s+/g, '');
    // Claude numbers its paste placeholders (#1, #2…). A placeholder already on screen
    // (an earlier part, redrawn) must not count as this part having arrived: Claude takes
    // a long paste in asynchronously, and an Enter sent before it lands submits only the
    // earlier parts (a relayed prompt reached Claude as its header line alone).
    // Only placeholders drawn since this prompt began count (numbering may restart per input).
    const lastPaste = str => Math.max(0, ...[...str.matchAll(/\[Pastedtext#(\d+)/g)].map(m => +m[1]));
    let promptStart = null;
    for (let i = 0; i < parts.length; i++) {
      const text = parts[i];
      // Claude may draw spaces as cursor moves (CSI n C), so compare without whitespace.
      const probe = text.trim().split('\n')[0].replace(/\s+/g, '').slice(0, 16);
      let shown = false;
      for (let attempt = 0; attempt < (i === 0 ? 3 : 1); attempt++) {
        const t0 = now();
        while (now() - (this.lastOutput.get(term) || 0) < 1000 && now() - t0 < 10000) await sleep(100);
        const mark = this.pty.pos(term);
        if (promptStart === null) promptStart = mark;
        const seen = lastPaste(plain(this.pty.since(term, promptStart)));
        this.pty.write(term, `\x1b[200~${text}\x1b[201~`);
        const t1 = now();
        // Pasting again too early would double the text.
        while (!shown && now() - t1 < 8000) {
          await sleep(100);
          const fresh = plain(this.pty.since(term, mark - (i === 0 ? 64 : 0)));
          shown = fresh.includes(probe) || lastPaste(fresh) > seen;
        }
        if (shown) break;
      }
      // A part that never showed: don't submit the others without it (a relayed body
      // without its header line would not be recognised as the relayed turn). A single
      // part is still submitted: its first line may be drawn in a way the probe misses.
      if (!shown && parts.length > 1) return false;
    }
    await sleep(300);
    for (let attempt = 0; attempt < 2; attempt++) {
      this.pty.write(term, '\r');
      const t0 = now();
      while (now() - t0 < 4000) {
        if ((s.promptSeq || 0) > before) return true;
        await sleep(100);
      }
    }
    return false;
  }

  write(termId, data) {
    if (typeof data !== 'string' || data.length >= 1e6) return;
    // Typed text from the pane: the bridge doesn't paste into a prompt someone is
    // typing or pasting (keys, arrows, bracketed paste). Focus and mouse reports and
    // terminal replies (DA, DSR, mode and OSC replies) don't count.
    if (!NOT_TYPING.test(data)) this.lastInput.set(termId, now());
    this.pty.write(termId, data);
    // Escape or Ctrl+C in a busy session interrupts the turn, and no hook says so: only
    // the poll finds the session waiting again.
    if ((data === '\x1b' || data === '\x03') && termId.startsWith('s:') && this.state.sessions.find(x => x.id === termId.slice(2))?.state === 'busy') this.pollIn(1500);
    // Keys in a session that waits for the user are most likely the answer (a permission
    // granted or refused), and no hook says it was given: the poll finds Claude working again.
    else if (termId.startsWith('s:') && !NOT_TYPING.test(data) && this.state.sessions.find(x => x.id === termId.slice(2))?.state === 'needs-you') this.pollIn(1500);
  }
  resize(termId, cols, rows) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 1000 || rows > 500) return;
    const [kind, id] = termId.split(':');
    const rec = kind === 'h' ? this.state.shells.find(x => x.id === id) : this.state.sessions.find(x => x.id === id);
    if (rec) { rec.cols = cols; rec.rows = rows; }
    this.pty.resize(termId, cols, rows);
  }

  onTermExit(termId, code, message) {
    if (this.disposed) return;   // app shutdown: sessions keep running, state is saved as is
    const [kind, id] = termId.split(':');
    const expected = this.expectExit.delete(termId);
    if (kind === 'h') {
      const h = this.state.shells.find(x => x.id === id);
      if (h) { h.state = 'exited'; h.exitCode = code; this.changed(); }
      return;
    }
    const s = this.state.sessions.find(x => x.id === id);
    if (!s) return;
    if (kind === 't') {
      // Closed or deleted by polycli (or mid-action): don't launch anything.
      if (expected || this.ops.get(s.id) || !s.open) return this.changed();
      // Trust pane closed by the user: launch if they accepted the prompt.
      if (claude.isTrusted(s.cwd)) this.launch(s);
      else this.set(s, { state: 'untrusted', error: 'The folder is not trusted yet. Open the trust prompt again and accept it, then type /exit.' });
      return;
    }
    if (expected || this.ops.get(s.id)) return this.changed();
    if (message) s.error = clip(message, 300);
    // `claude attach` in another terminal takes the session over and this client
    // prints "Session opened in another window". Let it go; "Take back" reattaches.
    if (/Session opened in another window/.test(screenText(this.pty.scrollback(termId).slice(-4000)))) {
      this.set(s, { elsewhere: true });
      store.event('session-elsewhere', { session: s.id });
      return;
    }
    // The attach client went away on its own: reattach if the session still runs.
    this.set(s, { state: 'detached' });
    this.checkAndReattach(s);
  }

  async checkAndReattach(s) {
    const list = await claude.agents();
    // A failed `claude agents` call (null) says nothing about the session: only close
    // it when the list came back without it. Otherwise try to reattach; if the session
    // really ended, the next polls close it.
    const entry = list && list.find(a => a.id === s.bgId);
    if (list && !running(entry)) return this.set(s, { state: 'closed', open: false });
    const recent = (this.reattachLog.get(s.id) || []).filter(t => now() - t < 60000);
    if (!s.open || recent.length >= 3) return;   // stays "detached" with a Reattach button
    recent.push(now());
    this.reattachLog.set(s.id, recent);
    setTimeout(() => { if (s.open && !this.pty.isLive(`s:${s.id}`)) this.attach(s); }, 1000);
  }

  // ---------- hook events ----------
  onHook({ event, slot, input }) {
    const s = this.state.sessions.find(x => x.id === slot);
    if (!s) return;
    input = input && typeof input === 'object' ? input : {};
    const known = `${s.sessionId}|${s.transcriptPath}`;
    if (input.session_id && !s.sessionId) s.sessionId = input.session_id;
    if (input.transcript_path) s.transcriptPath = input.transcript_path;
    // Saved even if this hook saves nothing else (a status line).
    if (`${s.sessionId}|${s.transcriptPath}` !== known) store.save(this.state, { lazy: true });
    // Before the state changes below: the bridge settles its turn on Stop first.
    this.emit('session-hook', s, event, input);
    switch (event) {
      case 'statusLine': {
        Object.assign(s.header, {
          version: input.version || s.header.version,
          model: input.model?.display_name || s.header.model,
        });
        // How full the context is (null before the first answer and right after /compact),
        // and the plan's usage windows, which are the same for every session.
        const cw = input.context_window;
        if (cw && typeof cw === 'object') {
          const pct = Number.isFinite(cw.used_percentage) ? cw.used_percentage : null;
          s.context = { pct, size: Number.isFinite(cw.context_window_size) ? cw.context_window_size : null, at: now() };
        }
        const rl = input.rate_limits;
        if (rl && typeof rl === 'object') {
          const win = w => (w && Number.isFinite(w.used_percentage) ? { pct: w.used_percentage, resetsAt: Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null } : null);
          this.planUsage = { fiveHour: win(rl.five_hour), sevenDay: win(rl.seven_day), at: now() };
        }
        if (s.state === 'starting' || s.state === 'detached') return this.set(s, { state: 'idle' });
        return this.changed({ persist: false, reason: 'statusLine', sessions: [s.id] });
      }
      // /compact, typed or automatic: the meter waits for the next status line.
      case 'PreCompact':
        s.compacting = { since: now(), trigger: input.trigger || null };
        return this.changed();
      case 'PostCompact':
        s.compacting = null;
        if (s.context) s.context.pct = null;
        return this.changed();
      case 'SessionStart':
        // /clear empties the transcript on screen: earlier prompts can't be scrolled to.
        if (input.source === 'clear') this.recordPrompt(s, { mark: 'clear' });
        if (!['busy', 'needs-you', 'closed'].includes(s.state)) this.set(s, { state: 'idle' });
        return this.changed();
      case 'UserPromptSubmit':
        this.blockedPolls.delete(s.id);
        s.promptSeq = (s.promptSeq || 0) + 1;
        if (typeof input.prompt === 'string' && input.prompt.trim()) { this.recordPrompt(s, { text: input.prompt }); this.emit('prompt', s, input.prompt); }
        return this.set(s, { state: 'busy', attention: null, asking: null, commands: null, lastPrompt: clip(input.prompt, 300) });
      case 'Stop':
        this.gitSoon(s);
        this.readTranscriptHeader(s);
        // Commands the reply asks the user to run get a run button (commands.js).
        return this.set(s, { state: 'idle', attention: null, asking: null, lastMessage: clip(input.last_assistant_message, 600), commands: require('./commands').extract(input.last_assistant_message) });
      case 'PreToolUse':
        // The AskUserQuestion tool puts questions on screen and waits for the answers.
        if (input.tool_name !== 'AskUserQuestion') return;
        s.asking = { since: now(), question: clip(input.tool_input?.questions?.[0]?.question, 200) };
        return this.changed();
      case 'Notification': {
        s.lastNotification = input;
        const msg = clip(input.message, 300) || 'Claude needs your attention';
        if (input.notification_type === 'idle_prompt' || /waiting for your input/i.test(msg)) return this.set(s, { state: 'idle' });
        return this.set(s, { state: 'needs-you', attention: { message: msg, since: now() } });
      }
      case 'SessionEnd':
        this.pollSoon();
        return;
      case 'PostToolUse': {
        if (input.tool_name === 'AskUserQuestion') { s.asking = null; return this.changed(); }   // answered
        this.gitSoon(s);
        // A page the session published with Claude Code's Artifact tool: its claude.ai
        // link (the Artifacts view lists it). Listing artifacts returns links too; only a
        // publish answers with a url of its own.
        const pub = require('./artifacts').publishedArtifact(input.tool_name, input.tool_response);
        if (pub) {
          s.links = (s.links || []).filter(l => l.url !== pub.url);
          s.links.unshift({ ...pub, at: now() });
          s.links.length = Math.min(s.links.length, 50);
          return this.changed();
        }
        const f = input.tool_input?.file_path;
        if (input.tool_name !== 'Artifact' && f && DOC_EXT.test(f) && !s.documents.some(d => d.path === f)) {
          s.documents.unshift({ path: f, tool: input.tool_name, at: now() });
          s.documents.length = Math.min(s.documents.length, 50);
          this.changed();
        }
        return;
      }
    }
  }

  // A session can move, e.g. into a git worktree (EnterWorktree). `cwd` stays the folder
  // it was started in; `liveCwd` is where `claude agents` says it is now. The header,
  // the branch and VS Code follow liveCwd.
  followCwd(s, dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return;
    const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const next = same(dir, s.cwd) ? null : dir;
    if (next === (s.liveCwd || null) || (next && s.liveCwd && same(next, s.liveCwd))) return;
    if (next && !fs.existsSync(next)) return;
    s.liveCwd = next;
    this.gitSoon(s, 0);
    store.event('session-cwd', { session: s.id, cwd: next || s.cwd });
    git(next || s.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).then(b => { s.header.branch = b; this.changed(); });
    this.changed();
  }

  // ---------- git ----------
  gitSoon(s, ms = 1500) {
    const dir = s.liveCwd || s.cwd;
    const k = dirKey(dir);
    clearTimeout(this.gitTimers.get(k));
    this.gitTimers.set(k, setTimeout(() => { this.gitTimers.delete(k); this.refreshGit(dir); }, ms));
  }
  // One refresh per folder at a time; sessions sharing a folder share the result.
  // A refresh asked for while one runs is queued (at most one, merged), so a caller
  // that awaits it, like Commit and Push, always gets a read made after its change.
  refreshGit(dir, { pr = false } = {}) {
    if (this.disposed) return Promise.resolve();
    const k = dirKey(dir);
    let g = this.gitByDir.get(k);
    if (!g) this.gitByDir.set(k, g = { at: 0, prAt: 0 });
    if (g.queued) { g.queued.pr = g.queued.pr || pr; return g.queued.promise; }
    const q = { pr };
    g.queued = q;
    q.promise = (g.running || Promise.resolve()).catch(() => {}).then(() => {
      g.queued = null;
      return (g.running = this.readGit(dir, g, q.pr));
    }).finally(() => { if (!g.queued) g.running = null; });
    return q.promise;
  }
  async readGit(dir, g, pr) {
    if (this.disposed) return;
    const before = JSON.stringify([g.info, g.repo, g.pr, g.deploy]);
    g.info = await gitinfo.status(dir);
    if (g.info) {
      if (g.repo === undefined || now() - g.at > 5 * 60000) {
        g.repo = (await gitinfo.github(dir)).repo || null;
        g.deploy = await gitinfo.detectDeploy(dir);
      }
      if (!g.repo || !g.info.branch) g.pr = null;   // origin changed or removed, or detached
      else if (pr || now() - g.prAt > PR_STALE_MS) {
        g.pr = await gitinfo.pullRequest(dir);
        g.prAt = now();
      }
    } else {
      g.repo = undefined; g.pr = null; g.deploy = null;   // re-read all if it becomes a repo
    }
    g.at = now();
    // Every session in this folder shows the line.
    if (JSON.stringify([g.info, g.repo, g.pr, g.deploy]) !== before) this.changed({ persist: false, reason: 'git', sessions: this.state.sessions.filter(x => dirKey(x.liveCwd || x.cwd) === dirKey(dir)).map(x => x.id) });
  }

  // Commit and Push act on the folder the session is in. Not while Claude is working
  // or waiting on a prompt: files may be half edited.
  gitTarget(id) {
    const s = this.session(id);
    if (['busy', 'needs-you'].includes(s.state)) throw new Error('Claude is working in this session; wait until it is idle.');
    return { s, dir: s.liveCwd || s.cwd };
  }
  async gitFiles(id) {
    const s = this.session(id);
    const st = await gitinfo.status(s.liveCwd || s.cwd);
    if (!st) throw new Error('Not a git repository');
    const root = await gitinfo.topLevel(s.liveCwd || s.cwd);
    return { ...st, rootShort: root ? tildify(root) : null };
  }
  async commitSession({ id, message, all = true }) {
    const { s, dir } = this.gitTarget(id);
    const out = await gitinfo.commit(dir, message, { all: !!all });
    store.event('git-commit', { session: s.id, dir });
    await this.refreshGit(dir, { pr: true });
    return out;
  }
  async pushSession({ id }) {
    const { s, dir } = this.gitTarget(id);
    const out = await gitinfo.push(dir);
    store.event('git-push', { session: s.id, dir });
    await this.refreshGit(dir, { pr: true });
    return out;
  }
  // Runs the deploy command in a new shell tab of the workstream, visible to the user.
  deploySession({ id }) {
    const s = this.session(id);
    const w = this.ws(s.workstreamId);
    const here = s.liveCwd || s.cwd;
    const g = this.gitByDir.get(dirKey(here));
    const target = w.deploy ? { command: w.deploy, cwd: here } : g?.deploy ? { command: g.deploy.command, cwd: g.deploy.cwd } : null;
    if (!target) throw new Error('No deploy command: set one in the workstream settings');
    store.event('deploy', { session: s.id, command: target.command, cwd: target.cwd });
    return this.newShell({ workstreamId: w.id, cwd: target.cwd, run: target.command, name: 'deploy' }).id;
  }

  // ---------- prompt history ----------
  // The prompts sent to a session (from UserPromptSubmit, so typed, pasted or relayed
  // from Cowork), for the list at the right of its pane. Kept in their own file rather than in
  // state.json, which is rewritten on every change; the record only carries historySeq.
  recordPrompt(s, entry) {
    const f = promptFile(s.id);
    const line = { at: now(), ...entry };
    if (line.text) {
      line.text = clip(line.text, PROMPT_MAX);
      if (line.text.startsWith('[polycli ')) line.cowork = true;
    }
    try {
      fs.appendFileSync(f, JSON.stringify(line) + '\n');
      if (fs.statSync(f).size > PROMPT_FILE_MAX) {
        // Down to half the limit too, so long prompts don't make every append rewrite it.
        const keep = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-PROMPT_KEEP);
        let size = keep.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
        while (keep.length > 1 && size > PROMPT_FILE_MAX / 2) size -= Buffer.byteLength(keep.shift()) + 1;
        fs.writeFileSync(f, keep.join('\n') + '\n');
      }
    } catch (e) { console.error('prompt history', e.message); }
    // The renderer fetches the list again when this changes.
    s.historySeq = (s.historySeq || 0) + 1;
    this.changed();
  }
  prompts(id) {
    const s = this.session(id);
    // Read again only when the file changed: the palette search asks for every session's
    // prompts on each keystroke.
    const st = fs.statSync(promptFile(s.id), { throwIfNoEntry: false });
    if (!st) return [];
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = this.promptCache.get(s.id);
    if (hit && hit.sig === sig) return hit.list.slice();
    let lines = [];
    try { lines = fs.readFileSync(promptFile(s.id), 'utf8').split('\n').filter(Boolean); } catch {}
    const out = [];
    for (const l of lines.slice(-PROMPT_KEEP)) { try { out.push(JSON.parse(l)); } catch {} }
    this.promptCache.set(s.id, { sig, list: out });
    return out.slice();
  }

  readTranscriptHeader(s) {
    if (!s.transcriptPath) return;
    const a = transcriptTail(s.transcriptPath);
    if (!a) return;
    if (a.perTurnEffort) s.header.effort = a.perTurnEffort;
    if (!s.header.model && a.message?.model) s.header.model = modelDisplay(a.message.model);
    if (!s.header.version && a.version) s.header.version = a.version;
  }

  // ---------- reconciliation ----------
  startPolling() { this.schedulePoll(1500); }
  schedulePoll(ms) {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(async () => {
      try { await this.poll(); } finally {
        // Asked for while this one ran: its answer may be older than what was asked about.
        const again = this.pollAgain;
        this.pollAgain = false;
        this.schedulePoll(again ? 500 : this.pollDelay());
      }
    }, ms);
    this.pollTimer.unref?.();
  }
  // A poll in `ms`. While one runs, it is made right after it instead (the running one
  // would cancel the timer, and its answer may predate the reason for asking).
  pollIn(ms) { if (this.polling) this.pollAgain = true; else this.schedulePoll(ms); }
  pollSoon() { this.pollIn(300); }
  // The window came back: what it shows may be up to a minute old.
  pollIfStale() { if (now() - this.lastPollAt > POLL_SETTLING_MS) this.pollSoon(); }
  pollDelay() {
    const mine = this.state.sessions.filter(s => s.bgId && s.state !== 'closed');
    // Counts of sessions that were closed or deleted meanwhile would keep the poll fast for good.
    for (const map of [this.endedPolls, this.blockedPolls, this.workingPolls]) for (const id of [...map.keys()]) if (!mine.some(s => s.id === id)) map.delete(id);
    const settling = this.ops.size || this.reviving.size || this.endedPolls.size || this.blockedPolls.size || this.workingPolls.size
      || mine.some(s => ['starting', 'detached'].includes(s.state) && this.pty.isLive(`s:${s.id}`) || now() - (s.opAt || 0) < 20000);
    if (settling) return POLL_SETTLING_MS;
    if (!this.windowShown() && !mine.some(s => s.state === 'busy')) return POLL_HIDDEN_MS;
    return POLL_MS;
  }
  // The workstreams on screen: the active one and those in the split panes.
  shownWorkstreams() { return this.windowShown() ? this.screenWorkstreams() : new Set(); }
  screenWorkstreams() {
    const ui = this.state.ui;
    const shown = new Set([ui.activeWorkstream]);
    if (ui.split?.layout > 1) for (const slot of ui.split.slots.slice(0, ui.split.layout)) if (slot.ws) shown.add(slot.ws);
    return shown;
  }
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try { await this.pollOnce(); } finally { this.polling = false; }
  }
  async pollOnce() {
    const mine = this.state.sessions.filter(s => s.bgId && s.state !== 'closed');
    if (!mine.length) return;
    const list = await claude.agents();
    this.lastPollAt = now();
    this.pollCount++;
    if (!list) return;
    const shown = this.shownWorkstreams();
    const sig = () => mine.map(s => `${s.id}:${s.bgState}`).join('|');
    const before = sig();
    for (const s of mine) {
      if (this.ops.get(s.id) || this.reviving.has(s.id)) continue;   // reopenAll handles it
      const entry = list.find(a => a.id === s.bgId);
      s.bgState = entry ? [entry.status, entry.state].filter(Boolean).join(' / ') : 'missing';
      if (!running(entry)) {
        // During a respawn or reopen Claude briefly reports the old process as done.
        // While a client is attached, or within 20 s of a lifecycle action, only three
        // such polls in a row close the session.
        if (this.pty.isLive(`s:${s.id}`) || now() - (s.opAt || 0) < 20000) {
          const n = (this.endedPolls.get(s.id) || 0) + 1;
          this.endedPolls.set(s.id, n);
          if (n < 3) continue;
        }
        this.endedPolls.delete(s.id);
        await this.detachTerm(`s:${s.id}`);
        this.set(s, { state: 'closed', open: false, attention: null });
        continue;
      }
      this.endedPolls.delete(s.id);
      if (entry.cwd) this.followCwd(s, entry.cwd);
      if (s.open) {
        const g = this.gitByDir.get(dirKey(s.liveCwd || s.cwd));
        if (!g || now() - g.at > (shown.has(s.workstreamId) ? GIT_STALE_MS : GIT_STALE_OTHER_MS)) this.refreshGit(s.liveCwd || s.cwd);
      }
      // Attached and ready: Claude says it waits for input, or the attach client drew
      // its screen and has been quiet for 3 s.
      if (['starting', 'detached'].includes(s.state) && this.pty.isLive(`s:${s.id}`)) {
        const quiet = now() - (this.lastOutput.get(`s:${s.id}`) || now()) > 3000;
        if (waiting(entry) || quiet) { this.set(s, { state: 'idle' }); continue; }
      }
      // A turn that ended without a Stop hook (Ctrl+C, crash) would stay "busy";
      // two consecutive "blocked" polls (waiting for input) settle it as idle.
      if (s.state === 'busy' && entry.state === 'blocked') {
        const n = (this.blockedPolls.get(s.id) || 0) + 1;
        this.blockedPolls.set(s.id, n);
        if (n >= 2) { this.blockedPolls.delete(s.id); this.set(s, { state: 'idle' }); }
      } else {
        this.blockedPolls.delete(s.id);
      }
      // The other way round: a permission prompt that was answered fires no hook, so
      // "needs you" would stay until the turn ends. Claude reports a prompt on screen as
      // blocked; two polls in a row that say it is working mean the prompt is gone.
      if (s.state === 'needs-you' && !s.asking && entry.state === 'working') {
        const n = (this.workingPolls.get(s.id) || 0) + 1;
        this.workingPolls.set(s.id, n);
        if (n >= 2) { this.workingPolls.delete(s.id); this.set(s, { state: 'busy', attention: null }); }
      } else {
        this.workingPolls.delete(s.id);
      }
    }
    // State changes went through set(); only what Claude says of each session is left.
    if (sig() !== before) this.changed({ persist: false, reason: 'poll', sessions: mine.map(s => s.id) });
  }

  // ---------- startup ----------
  // Reattach sessions that were open when polycli last ran; restart shells.
  // The sessions open when polycli last ran: reattach the ones still running, and start
  // again (claude respawn: same conversation) the ones that ended while polycli was away,
  // which is all of them after Windows restarts. Attaching to an ended session fails.
  async reopenAll(list) {
    // Until each is handled, the poll leaves them alone (it would close an ended one).
    for (const s of list) this.reviving.add(s.id);
    try { await this.reopenEach(list); } finally { for (const s of list) this.reviving.delete(s.id); }
  }
  async reopenEach(list) {
    if (!list.length) return;
    // `claude agents` can fail right after Windows starts: try a few times before
    // falling back to plain attaches (which can't tell an ended session apart).
    let agents = null;
    for (let i = 0; i < 3 && !agents && !this.disposed; i++) {
      if (i) await new Promise(r => setTimeout(r, 3000));
      if (this.disposed) return;
      agents = await claude.agents();
    }
    for (const s of list) {
      if (this.disposed) return;   // polycli is quitting: start nothing more
      this.reviving.delete(s.id);
      const entry = agents && agents.find(a => a.id === s.bgId);
      // You restarted, reopened or closed it yourself meanwhile: that action wins.
      if (this.ops.get(s.id) || !s.open) continue;
      if (agents && entry && !running(entry)) {
        store.event('session-revive', { session: s.id, was: entry.status || entry.state || 'ended' });
        try { await this.restartSession(s.id); } catch (e) { this.set(s, { state: 'failed', error: clip(String(e.message || e), 300) }); }
      } else if (agents && !entry) {
        // Nothing to reattach or restart: it goes to Closed with the reason (the poll
        // would close it anyway, without one).
        this.set(s, { state: 'closed', open: false, error: 'Claude no longer has this session; delete it, or start a new one' });
      } else {
        this.attach(s);
      }
    }
  }

  restore() {
    const reopen = [];
    for (const s of this.state.sessions) {
      // A launch whose answer could not be read (colored output) left a running
      // background session behind with its id in the error text: adopt it.
      // (Its hooks may have moved the record on from "failed" to idle meanwhile.)
      const orphan = !s.bgId && s.error ? claude.bgIdFrom(s.error) : null;
      if (orphan) Object.assign(s, { bgId: orphan, error: null, state: 'detached' });
      if (s.state === 'untrusted' || s.state === 'starting' && !s.bgId) { s.state = 'failed'; s.error = s.error || 'polycli closed before the session started'; }
      // busy / needs-you survive a restart as is: after a reattach Claude reports a
      // permission prompt as "blocked" just like an idle prompt, so they can't be
      // re-derived. A stale busy settles via the busy + blocked rule in pollOnce.
      if (s.open && s.bgId && s.state !== 'closed' && !s.elsewhere) {
        if (!['busy', 'needs-you'].includes(s.state)) s.state = 'detached';
        reopen.push(s);
      }
    }
    this.reopenAll(reopen);
    for (const h of this.state.shells) if (h.open) this.startShell(h);
    this.changed();
  }

  dispose() {
    this.disposed = true;
    this.pins.dispose();
    for (const t of this.gitTimers.values()) clearTimeout(t);
    clearTimeout(this.pollTimer);
    store.flush();
  }
}

// A Windows-level API key, gateway or cloud provider reaches every session as well.
const globalNoRemote = () => Object.keys(process.env).some(k => NO_REMOTE_VARS.test(k));

module.exports = { Manager, modelDisplay, transcriptTail, globalNoRemote };
