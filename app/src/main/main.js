'use strict';
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, Notification, Menu, clipboard, shell, protocol, powerMonitor, session } = require('electron');
const { Artifacts, installArtifactProtocol, routeOpen } = require('./artifacts');
const artifactSearch = require('./artifactsearch');
const { paths, ensureDirs } = require('./paths');
const { installHelpers, HookServer } = require('./hooks');
const { PtyClient } = require('./ptyclient');
const { Manager } = require('./sessions');
const { Cowork } = require('./cowork');
const { BridgeServer, bridgePipeName } = require('./bridge');
const vscode = require('./vscode');
const files = require('./projectfiles');
const { Billing } = require('./billing');
const { Board } = require('./board');
const { Tests } = require('./tests');
const { Commands } = require('./commands');
const store = require('./store');

// Diagrams and images from a workstream's architecture/ and docs/ folders (projectfiles.js).
// polycli-art://: files of the Artifacts view (artifacts.js).
protocol.registerSchemesAsPrivileged([
  { scheme: 'polycli-view', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'polycli-art', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
// Pages opened from the Artifacts view (claude.ai artifacts, links Cowork reported) show
// in a <webview> with its own session, so a claude.ai login there persists and stays
// apart from polycli's window.
const WEB_PARTITION = 'persist:polycli-web';

app.setAppUserModelId('polycli');
if (process.env.POLYCLI_HOME) app.setPath('userData', path.join(process.env.POLYCLI_HOME, 'electron'));
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;
let manager = null;
let cowork = null;
let billing = null;
let board = null;
let tests = null;
let commands = null;
let artifacts = null;
let polywatch = null;
let updater = null;
let pendingImport = null;   // the export file chosen in importPreview, until importApply

function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 800, minHeight: 500,
    backgroundColor: '#14161c', title: 'polycli', autoHideMenuBar: true,
    icon: path.join(__dirname, '..', '..', 'resources', 'icon', 'polycli.ico'),
    show: !process.env.POLYCLI_SMOKE_HIDDEN,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: true },
  });
  // The only <webview> polycli makes is the Artifacts viewer: https pages in WEB_PARTITION,
  // with no preload and no Node, sandboxed. Anything else is refused.
  win.webContents.on('will-attach-webview', (e, prefs, params) => {
    delete prefs.preload;
    Object.assign(prefs, { nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, partition: WEB_PARTITION });
    if (params.partition !== WEB_PARTITION || !/^https:\/\//i.test(params.src || '')) e.preventDefault();
  });
  win.webContents.on('did-attach-webview', (_e, guest) => {
    // Links that open a new window load in the same viewer; only https pages.
    guest.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//i.test(url)) guest.loadURL(url);
      return { action: 'deny' };
    });
    guest.on('will-navigate', (e, url) => { if (!/^https:\/\//i.test(url)) e.preventDefault(); });
    guest.on('will-redirect', (e, url) => { if (!/^https:\/\//i.test(url)) e.preventDefault(); });
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // A link in a diagram (a source line on GitHub) opens in the browser; nothing opens in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const u = require('./git').safeGithubUrl(url);
    if (u) shell.openExternal(u);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
}

const { PtyFeed } = require('./ptyfeed');
let ptyFeed = null;
function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function snapshot() {
  const snap = manager.snapshot();
  if (billing) snap.workstreams = snap.workstreams.map(w => ({ ...w, billable: billing.isBillable(w.id) }));
  // Changes when a Cowork task or a session reports an artifact: the Artifacts view
  // reloads its list then.
  const arts = cowork ? cowork.c.artifacts : [];
  const sig = str => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
  snap.workstreams = snap.workstreams.map(w => {
    const mine = arts.filter(a => a.workstreamId === w.id);
    const found = [...mine, ...manager.state.sessions.filter(s => s.workstreamId === w.id).flatMap(s => [...(s.links || []), ...(s.documents || [])])];
    // Topics are part of it: giving an artifact a topic reloads the list too.
    return { ...w, artifactsRev: `${found.length}:${Math.max(0, ...found.map(x => x.at || 0))}:${sig(mine.map(a => `${a.id}${(a.topics || []).join(',')}`).join('|'))}` };
  });
  const allRev = snap.workstreams.map(w => w.artifactsRev).join(';');
  return { ...snap, artifactsRev: sig(allRev), update: updater ? updater.status : null, review: polywatch ? polywatch.view() : null, cowork: cowork ? cowork.snapshot(manager.screenWorkstreams()) : null, billing: billing ? billing.summary() : null, noRemoteGlobal: require('./sessions').globalNoRemote() };
}

// Diagnostics (docs/design/plan-after-review.md 0.1): how often the state is saved and
// pushed, how long it takes, and who asked. Ctrl+K → Diagnostics; a line a minute in
// events.jsonl while anything happens.
const diag = { since: Date.now(), pushes: 0, pushMs: 0, pushBytes: 0, patches: 0, patchBytes: 0 };
function diagnostics() {
  const st = store.stats;
  const min = Math.max(1 / 60, (Date.now() - diag.since) / 60000);
  const per = n => Math.round(n / min * 10) / 10;
  return {
    minutes: Math.round(min * 10) / 10,
    saves: st.saves, savesPerMin: per(st.saves), saveMsAvg: st.saves ? Math.round(st.saveMs / st.saves * 10) / 10 : 0, stateBytes: st.lastBytes,
    pushes: diag.pushes, pushesPerMin: per(diag.pushes), pushMsAvg: diag.pushes ? Math.round(diag.pushMs / diag.pushes * 10) / 10 : 0, pushBytesAvg: diag.pushes ? Math.round(diag.pushBytes / diag.pushes) : 0,
    polls: manager ? manager.pollCount : 0, pollsPerMin: per(manager ? manager.pollCount : 0),
    ptyChunks: ptyFeed ? ptyFeed.stats.chunks : 0, ptyMessages: ptyFeed ? ptyFeed.stats.messages : 0, ptySkipped: ptyFeed ? ptyFeed.stats.skipped : 0,
    patches: diag.patches, patchesPerMin: per(diag.patches), patchBytesAvg: diag.patches ? Math.round(diag.patchBytes / diag.patches) : 0,
    reasons: Object.fromEntries(Object.entries(manager ? manager.reasons : {}).sort((a, b) => b[1] - a[1])),
  };
}
let diagLast = '';
function diagTick() {
  const d = diagnostics();
  const key = `${d.saves}:${d.pushes}:${d.patches}`;
  if (key === diagLast) return;
  diagLast = key;
  store.event('diagnostics', d);
}

// `ids`: only these sessions' own lines changed (sessions.js changed): a small update.
function pushState(ids) {
  if (Array.isArray(ids)) {
    const p = manager.patch(ids);
    send('patch', p);
    diag.patches++;
    if (diag.patches % 20 === 1) diag.patchBytesSample = JSON.stringify(p).length;
    diag.patchBytes += diag.patchBytesSample || 0;
    return;
  }
  const t0 = process.hrtime.bigint();
  const snap = snapshot();
  send('state', snap);
  diag.pushes++;
  // The size is sampled (measuring it costs as much as sending it).
  if (diag.pushes % 20 === 1) diag.pushBytesSample = JSON.stringify(snap).length;
  diag.pushBytes += diag.pushBytesSample || 0;
  diag.pushMs += Number(process.hrtime.bigint() - t0) / 1e6;
  const ws = snap.workstreams.find(w => w.id === snap.ui.activeWorkstream);
  const waiting = snap.sessions.filter(s => s.state === 'needs-you').length + (snap.cowork ? snap.cowork.approvals.length + snap.cowork.pendingLinks.length : 0);
  if (win && !win.isDestroyed()) win.setTitle(`${waiting ? `(${waiting}) ` : ''}${ws ? ws.name + ' — ' : ''}polycli`);
}

// An image pasted with no file behind it (a screenshot, an image copied from a page):
// save it under %APPDATA%\polycli\pastes so its path can be typed into the pane, where
// Claude attaches it. The bytes come from the paste event; only the image formats
// Claude reads are kept. Pastes older than 7 days are removed at startup.
const PASTE_KEEP_MS = 7 * 24 * 3600 * 1000;
const PASTE_MAX = 32 << 20;
function imageExt(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}
function savePastedImage({ data } = {}) {
  if (!(data instanceof Uint8Array) || !data.length || data.length > PASTE_MAX) throw new Error('The pasted image is empty or larger than 32 MB');
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const ext = imageExt(b);
  if (!ext) throw new Error('Only PNG, JPEG, GIF and WebP images can be pasted');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = path.join(paths.pastes, `paste-${stamp}-${require('crypto').randomBytes(2).toString('hex')}.${ext}`);
  require('fs').writeFileSync(file, b);
  return file;
}
function prunePastes() {
  const fs = require('fs');
  try {
    for (const f of fs.readdirSync(paths.pastes)) {
      if (!/^paste-[\w-]+\.(png|jpg|gif|webp)$/.test(f)) continue;
      const p = path.join(paths.pastes, f);
      if (Date.now() - fs.statSync(p).mtimeMs > PASTE_KEEP_MS) fs.rmSync(p, { force: true });
    }
  } catch {}
}

// Resolve what to open in VS Code from polycli's own records, never from a raw path.
function vscodeTarget({ sessionId, workstreamId, shellId, doc }) {
  if (sessionId) {
    const s = manager.session(sessionId);
    if (doc !== undefined) {
      const d = s.documents[doc];
      if (!d) throw new Error('unknown document');
      return d.path;
    }
    return s.liveCwd || s.cwd;   // follows the session into a worktree
  }
  if (shellId) return manager.shell(shellId).cwd;
  if (workstreamId) return manager.ws(workstreamId).folder;
  throw new Error('nothing to open');
}

const OPS = {
  state: () => snapshot(),
  coworkDecide: a => cowork.decide({ kind: a.kind, id: a.id, decision: a.decision === 'approve' ? 'approve' : 'reject', workstreamId: a.workstreamId, text: a.text }),
  coworkRejectAllLinks: () => cowork.rejectAllLinks(),
  coworkMute: a => cowork.mute(a.minutes),
  coworkAuto: a => cowork.setAuto(!!a.on),
  coworkRevoke: a => cowork.revoke(a.id),
  installBridge: () => require('./bridge').installExtension(),
  // Artifacts come from Cowork: links open only if https, files are only revealed in
  // Explorer (never opened, which could run them).
  openArtifact: a => {
    const art = cowork.c.artifacts.find(x => x.id === a.id);
    if (!art) throw new Error('unknown artifact');
    if (a.what === 'url' && art.url && /^https:\/\//i.test(art.url)) return shell.openExternal(art.url);
    if (a.what === 'path' && art.path) {
      if (!require('fs').existsSync(art.path)) throw new Error('The file is no longer there');
      return shell.showItemInFolder(art.path);
    }
    throw new Error('nothing to open');
  },
  createWorkstream: a => manager.createWorkstream(a),
  renameWorkstream: a => manager.renameWorkstream(a),
  updateWorkstream: a => manager.updateWorkstream(a),
  // Workstream Claude configuration (docs/design/v0.4.md §1, §2).
  claudeInventory: async a => {
    const cc = require('./claudeconfig');
    const w = manager.ws(a.workstreamId);
    const opts = { refresh: !!a.refresh };
    const plugins = await cc.plugins(opts);
    const [skills, mcp] = await Promise.all([cc.skills(w.folder, opts), cc.mcpServers(w.folder, { ...opts, health: !!a.health })]);
    return { plugins, skills, mcp };
  },
  pluginCost: a => require('./claudeconfig').pluginCost(String(a.id)),
  // The plugin directories (Browse… in the Plugins tab).
  pluginCatalog: a => require('./claudeconfig').catalog({ refresh: !!a.refresh }),
  updatePluginCatalog: () => require('./claudeconfig').updateCatalog(),
  installPlugin: async a => {
    // "Only for this workstream" needs the workstream, or the plugin ends up off everywhere.
    if (a.only) manager.ws(a.workstreamId);
    const r = await require('./claudeconfig').installPlugin(String(a.id), { only: !!a.only });
    // "Only for this workstream": it is off in Claude, and On here.
    if (a.only && a.workstreamId) {
      const w = manager.ws(a.workstreamId);
      manager.updateWorkstream({ id: w.id, plugins: { ...(w.plugins || {}), [r.id]: true } });
    }
    return r;
  },
  copySkillToProject: a => require('./claudeconfig').copySkillToProject(manager.ws(a.workstreamId).folder, a.path),
  projectRules: a => require('./claudeconfig').projectRules(manager.ws(a.workstreamId).folder),
  removeProjectRule: a => require('./claudeconfig').removeProjectRule(manager.ws(a.workstreamId).folder, String(a.key)),
  setProfiles: a => manager.setProfiles(a.profiles),
  restartWorkstreamSessions: a => manager.restartWorkstreamSessions(a.workstreamId),
  // polywatch findings and the code-review light (docs/design/v0.4.md §6).
  findingsFor: a => polywatch.openFor((Array.isArray(a.sessionIds) ? a.sessionIds : []).map(String).slice(0, 100)),
  findingOutcome: a => polywatch.outcome({ root: polywatch.view().sessions[a.sessionId]?.root, review: a.review, n: a.n, verdict: a.verdict, note: a.note }),
  runCodeReview: a => {
    const s = manager.session(a.id);
    const l = polywatch.view().sessions[s.id];
    const pick = l?.push && l.push.color !== 'green' ? l.push : l?.work;
    const level = ['low', 'medium', 'high', 'xhigh', 'max'].includes(a.level) ? a.level : pick?.level || 'medium';
    const files = (a.allFiles ? [] : (pick?.files || [])).filter(f => /^[\w./@+-]+$/.test(f)).slice(0, 10);
    return manager.submitPrompt(s.id, ['/code-review', level, ...files, a.fix ? '--fix' : ''].filter(Boolean).join(' '));
  },
  justifyDiff: a => manager.justifyDiff(a.id),
  resetReviewLearning: a => polywatch.resetLearning(String(a.root)),
  // Settings export and import, and updates (docs/design/v0.4.md §10).
  exportSettings: async () => {
    const io = require('./settingsio');
    const r = await dialog.showSaveDialog(win, { title: 'Export polycli settings', defaultPath: `polycli-settings-${new Date().toISOString().slice(0, 10)}.polycli.json`, filters: [{ name: 'polycli settings', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    require('fs').writeFileSync(r.filePath, JSON.stringify(io.exportSettings(manager, { isBillable: id => billing.isBillable(id) }), null, 2));
    return r.filePath;
  },
  importPreview: async () => {
    const io = require('./settingsio');
    const r = await dialog.showOpenDialog(win, { title: 'Import polycli settings', properties: ['openFile'], filters: [{ name: 'polycli settings', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    pendingImport = io.readExport(r.filePaths[0]);
    return io.preview(manager, pendingImport);
  },
  importApply: async a => {
    if (!pendingImport) throw new Error('Choose the file to import again');
    const out = await require('./settingsio').applyImport(manager, pendingImport, a.choices || {}, { setBillable: (w, on) => billing.setBillable(w, on), shells: a.shells !== false });
    pendingImport = null;
    return out;
  },
  updateStatus: () => updater.status,
  checkForUpdates: () => updater.check(true),
  installUpdate: () => updater.installNow(),
  setUpdates: a => { manager.state.ui.updates = !!a.on; manager.changed(); return { on: !!a.on }; },
  hotkey: () => ({ hotkey: hotkey || '', saved: manager.state.ui.hotkey ?? DEFAULT_HOTKEY, default: DEFAULT_HOTKEY }),
  setHotkey: a => {
    const accel = String(a.hotkey ?? '').trim();
    if (accel && !/^((Ctrl|Control|Alt|Shift|Super|Meta|CommandOrControl)\+){1,3}[A-Za-z0-9]$|^((Ctrl|Alt|Shift|Super)\+){1,3}(F\d{1,2}|Space)$/.test(accel)) throw new Error('Use modifiers and one key, like Super+Alt+C or Ctrl+Alt+Space');
    const r = registerHotkey(accel);
    if (!r.ok) { registerHotkey(manager.state.ui.hotkey ?? DEFAULT_HOTKEY); throw new Error(`Windows didn't give polycli ${accel}: another app may use it`); }
    manager.state.ui.hotkey = accel;
    manager.changed();
    return r;
  },
  // Command palette search (docs/design/v0.4.md §9): prompts sent to sessions, artifacts
  // and board cards, in every workstream that isn't archived.
  search: async a => {
    // The syntax of the Artifacts view (artifactsearch.js): `topic:x ws:y` and so on narrow
    // the artifacts, and then only artifacts are searched; plain words search everything.
    const parsed = artifactSearch.parse(String(a.q || ''));
    const q = parsed.terms.join(' ');
    if (!parsed.hasOps && q.length < 2) return [];
    const out = [];
    const live = manager.state.workstreams.filter(w => !w.archived);
    const snip = t => { const s = String(t).replace(/\s+/g, ' '); const i = s.toLowerCase().indexOf(q); return (i > 40 ? '…' + s.slice(i - 30) : s).slice(0, 140); };
    for (const s of parsed.hasOps ? [] : manager.state.sessions) {
      const w = live.find(x => x.id === s.workstreamId);
      if (!w) continue;
      for (const p of manager.prompts(s.id).reverse()) {
        if (typeof p.text === 'string' && p.text.toLowerCase().includes(q)) out.push({ type: 'prompt', kind: 'prompt', label: snip(p.text), sub: `${s.name} · ${new Date(p.at).toLocaleDateString()}`, workstreamId: w.id, sessionId: s.id, at: p.at });
      }
    }
    for (const w of live) {
      try { for (const it of (await artifacts.list(w.id)).items) if (artifactSearch.matches(parsed, it)) out.push({ type: 'artifact', kind: 'artifact', label: it.title, sub: `${w.name} · ${it.kind}${it.topics.length ? ' · ' + it.topics.join(', ') : ''}`, workstreamId: w.id, artifactId: it.id, at: it.at || 0 }); } catch {}
      if (!parsed.hasOps) try { for (const c of board.load(w.id).cards) if (`${c.title} ${c.notes || ''}`.toLowerCase().includes(q)) out.push({ type: 'card', kind: 'card', label: c.title, sub: `${w.name} · ${c.column}`, workstreamId: w.id, at: c.updatedAt || 0 }); } catch {}
    }
    return out.sort((x, y) => (y.at || 0) - (x.at || 0)).slice(0, 50);
  },
  // Worktrees view (docs/design/v0.4.md §7). Paths are always checked against the list.
  worktreeList: a => require('./worktrees').list(manager.ws(a.workstreamId).folder, { sessionsIn }),
  worktreeRemove: a => require('./worktrees').remove(manager.ws(a.workstreamId).folder, String(a.path), { sessionsIn }),
  worktreeCleanup: a => require('./worktrees').cleanUpMerged(manager.ws(a.workstreamId).folder, { sessionsIn }),
  worktreeOpen: async a => {
    const w = manager.ws(a.workstreamId);
    const { rows } = await require('./worktrees').list(w.folder);
    const row = rows.find(r => r.exists && require('./paths').normPath(r.path) === require('./paths').normPath(String(a.path)));
    if (!row) throw new Error('That worktree is no longer listed');
    if (a.how === 'shell') return manager.newShell({ workstreamId: w.id, cwd: row.path, name: row.name }).id;
    return vscode.open(row.path, { mode: 'reuse' });
  },
  compactSession: a => manager.compactSession(a.id),
  handOff: a => manager.handOff(a.id),
  startHandoff: a => manager.startHandoff({ id: a.id, path: a.path, text: a.text }),
  archiveWorkstream: a => manager.archiveWorkstream({ id: a.id }),
  restoreWorkstream: a => manager.restoreWorkstream({ id: a.id }),
  globalKeys: () => require('./env').globalKeys(),
  helpText: () => require('fs').readFileSync(path.join(__dirname, '..', '..', 'resources', 'help', 'HELP.md'), 'utf8'),
  boardLoad: a => board.load(a.workstreamId),
  boardOp: a => board.op(a.workstreamId, a),
  boardChat: a => board.chat(a.workstreamId, a.id),
  boardDocs: a => board.docs(a.workstreamId, a.id),
  boardSend: a => board.send(a.workstreamId, a.id, a.text),
  boardStop: a => board.stop(a.workstreamId, a.id),
  testsInfo: a => tests.info(a.workstreamId),
  testsRun: a => tests.run(a.workstreamId, String(a.script)),
  testsStop: a => tests.stop(a.workstreamId),
  // A command from a session's last reply, by its position in the list main extracted.
  runCommand: a => commands.run(String(a.id), Number(a.index), String(a.text)),
  stopCommand: a => commands.stop(String(a.run)),
  sendCommandResult: a => { const r = commands.report(String(a.run)); return manager.pasteAndSubmit(manager.session(r.sessionId), r.parts); },
  setBillable: a => billing.setBillable(manager.ws(a.workstreamId), !!a.on),
  billingHistory: () => billing.history(),
  // One workstream, or all of them (`all`), each item marked `match` for the search.
  diagnostics: () => diagnostics(),
  artifactList: a => artifacts.find(a.all ? null : manager.ws(a.workstreamId).id, String(a.search || ''), { rescan: !!a.rescan }),
  artifactToggle: a => artifactSearch.toggle(String(a.search || ''), ['topic', 'kind', 'ws', 'since'].includes(a.op) ? a.op : 'topic', String(a.value || '')),
  topicList: () => cowork.topicCounts(),
  artifactTopics: async a => cowork.setItemTopics(a.workstreamId, await artifacts.item(a.workstreamId, String(a.id)), a.topics),
  artifactMove: async a => cowork.moveItem(a.workstreamId, await artifacts.item(a.workstreamId, String(a.id)), String(a.to || '')),
  topicRename: a => cowork.renameTopic(a),
  topicMerge: a => cowork.mergeTopics(a),
  topicDelete: a => cowork.deleteTopic(a),
  savedSearchSave: a => cowork.saveSearch(a),
  savedSearchDelete: a => cowork.deleteSearch(a),
  // A listed Markdown file, for the viewer's preview.
  artifactRead: async a => {
    const it = await artifacts.item(a.workstreamId, String(a.id));
    if (!it.markdown || !it.exists) throw new Error('Only a Markdown artifact that still exists can be read here');
    const st = require('fs').statSync(it.path);
    if (st.size > 2 << 20) throw new Error('This file is larger than 2 MB; open it in its folder.');
    return { text: require('fs').readFileSync(it.path, 'utf8') };
  },
  // Clicking a row: an item with a url goes to the user's browser (https only), a file
  // stays in the app (artifacts.js routeOpen).
  artifactActivate: async a => {
    const r = routeOpen(await artifacts.item(a.workstreamId, String(a.id)));
    if (r.where === 'browser') await shell.openExternal(r.url);
    return { where: r.where };
  },
  // Outside polycli: https links in the browser; files only shown in Explorer (never
  // opened, which could run them).
  artifactOpen: async a => {
    const it = await artifacts.item(a.workstreamId, String(a.id));
    if (a.how === 'browser' && it.url && /^https:\/\//i.test(it.url)) return shell.openExternal(it.url);
    if (a.how === 'folder' && it.path && it.exists) return shell.showItemInFolder(it.path);
    throw new Error('nothing to open');
  },
  archList: a => files.listArchitecture(manager.ws(a.workstreamId).folder),
  docList: a => files.listDir(manager.ws(a.workstreamId).folder, a.rel),
  docRead: a => files.readFile(manager.ws(a.workstreamId).folder, a.rel),
  docWrite: a => files.writeFile(manager.ws(a.workstreamId).folder, a.rel, a.text, a.mtime, !!a.force),
  docCreate: a => files.createDoc(manager.ws(a.workstreamId).folder, a.rel, a.name),
  openLink: a => { if (!/^https:\/\//i.test(String(a.url))) throw new Error('Only https links can be opened'); return shell.openExternal(String(a.url)); },
  gitFiles: a => manager.gitFiles(a.id),
  commitSession: a => manager.commitSession({ id: a.id, message: a.message, all: a.all }),
  pushSession: a => manager.pushSession({ id: a.id }),
  deploySession: a => manager.deploySession({ id: a.id }),
  refreshGit: a => manager.refreshGit((s => s.liveCwd || s.cwd)(manager.session(a.id)), { pr: true }),
  askClaudeCommit: a => manager.submitPrompt(a.id, 'Commit the current changes in this repository with a clear, conventional commit message. Do not push.'),
  openGithub: a => { const u = require('./git').safeGithubUrl(a.url); if (!u) throw new Error('Only github.com links can be opened'); return shell.openExternal(u); },
  setActive: a => manager.setActive(a.id),
  setUi: a => manager.setUi(a),
  newSession: a => manager.newSession(a).then(s => s.id),
  closeSession: a => manager.closeSession(a.id),
  reopenSession: a => manager.reopenSession(a.id),
  restartSession: a => manager.restartSession(a.id),
  deleteSession: a => manager.deleteSession(a.id),
  newShell: a => manager.newShell({ workstreamId: a.workstreamId, cwd: a.cwd, name: a.name, agent: a.agent, kind: a.kind, distro: a.distro, host: a.host, dir: a.dir, key: a.key, port: a.port, user: a.user }).id,
  shellKinds: async () => {
    const k = require('./shellkinds');
    return { wsl: await k.wslDistros(), ssh: k.sshHosts(), keys: k.sshKeys() };
  },
  restartShell: a => manager.restartShell(a.id),
  closeShell: a => manager.closeShell(a.id),
  pinShell: a => manager.pinShell({ id: a.id, command: a.command, after: a.after || null, when: a.when, text: a.text, port: a.port, run: !!a.run }),
  runShell: a => manager.runShell(a.id),
  // The window mounts a terminal: from here on its output is sent (ptyfeed.js).
  scrollback: a => { ptyFeed.subscribe(String(a.term)); return manager.pty.replay(String(a.term)); },
  prompts: a => manager.prompts(a.id),
  loginItem: () => loginItem(),
  setLoginItem: a => loginItem(!!a.on),
  openVSCode: async a => { await vscode.open(vscodeTarget(a), { mode: a.mode === 'new' ? 'new' : 'reuse', root: !!a.root }); },
  copyText: a => clipboard.writeText(String(a.text ?? '').slice(0, 1 << 20)),
  savePastedImage: a => savePastedImage(a),
  pickFolder: async a => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: a && a.defaultPath });
    return r.canceled ? null : r.filePaths[0];
  },
};

// Start polycli when the user signs in to Windows (HKCU Run entry, named after the
// AppUserModelId). From source, that runs Electron with the app folder, as npm start
// does but without a console window.
function loginItem(on) {
  const opts = { path: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] };
  if (on !== undefined) app.setLoginItemSettings({ ...opts, openAtLogin: on });
  return { on: app.getLoginItemSettings(opts).openAtLogin, packaged: app.isPackaged };
}

// polycli needs claude, and node for the hook helpers (hooks.js): without node a
// session runs but never reports that it is busy, done or waiting on you. An installed
// polycli can't assume either, so it says once at startup what is missing.
const REQUIREMENTS = [
  { exe: 'claude', title: 'Claude Code was not found', detail: 'polycli runs Claude Code sessions with the claude command, which is not on PATH. Install Claude Code (https://claude.com/claude-code), then start polycli again.', url: 'https://claude.com/claude-code' },
  { exe: 'node', minMajor: 18, title: 'Node.js was not found', detail: 'polycli learns what a session is doing (working, done, waiting on you) from small helpers that run with node, which is not on PATH. Without it, sessions run but their state and the ✋ marker are not shown. Install Node.js 18 or newer (winget install OpenJS.NodeJS.LTS, or https://nodejs.org), then start polycli again.', url: 'https://nodejs.org' },
];
function onPath(exe) {
  return new Promise(resolve => require('child_process').execFile('where.exe', [exe], { windowsHide: true, timeout: 10000, env: require('./env').cleanEnv() }, err => resolve(!err)));
}
// Major version of a tool that prints "v20.11.0" for --version (node), or null.
function majorVersion(exe) {
  return new Promise(resolve => require('child_process').execFile(exe, ['--version'], { windowsHide: true, timeout: 10000, env: require('./env').cleanEnv() }, (err, out) => {
    const m = !err && /^v?(\d+)\./.exec(String(out).trim());
    resolve(m ? Number(m[1]) : null);
  }));
}
async function checkRequirements() {
  for (const r of REQUIREMENTS) {
    let { title, detail } = r;
    if (await onPath(r.exe)) {
      if (!r.minMajor) continue;
      const major = await majorVersion(r.exe);
      if (major !== null && major >= r.minMajor) continue;
      // A node that doesn't answer `node --version` won't run the helpers either.
      title = major === null ? 'Node.js does not run' : `Node.js ${major} is too old`;
      detail = detail.replace('which is not on PATH', major === null ? `but "node --version" failed; they need a working Node.js ${r.minMajor} or newer` : `and they need Node.js ${r.minMajor} or newer`);
    }
    const { response } = await dialog.showMessageBox(win, { type: 'warning', title: 'polycli', message: title, detail, buttons: ['Open the download page', 'OK'], defaultId: 1, cancelId: 1, noLink: true });
    if (response === 0) shell.openExternal(r.url);
  }
}

// The global hotkey (DESIGN.md §9): brings polycli to the front with the palette open,
// from anywhere in Windows. '' turns it off. Returns whether Windows gave it to us
// (another app may hold the same keys).
const DEFAULT_HOTKEY = 'Super+Alt+C';
let hotkey = null;
function registerHotkey(accel) {
  const { globalShortcut } = require('electron');
  if (hotkey) { try { globalShortcut.unregister(hotkey); } catch {} hotkey = null; }
  if (!accel) return { ok: true, hotkey: '' };
  let ok = false;
  try {
    ok = globalShortcut.register(accel, () => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      send('palette');
    });
  } catch { ok = false; }
  if (ok) hotkey = accel;
  return { ok, hotkey: ok ? accel : '' };
}

// The polycli sessions working in a folder or below it (a worktree in use).
function sessionsIn(dir) {
  const { normPath } = require('./paths');
  const base = normPath(dir);
  return manager.state.sessions.filter(s => s.open && s.state !== 'closed').filter(s => { const p = normPath(s.liveCwd || s.cwd); return p === base || p.startsWith(base + '/'); }).map(s => s.name);
}

function wireIpc() {
  ipcMain.handle('polycli', async (_e, op, args) => {
    const fn = OPS[op];
    if (!fn) throw new Error(`unknown operation ${op}`);
    const result = await fn(args && typeof args === 'object' ? args : {});
    return result === undefined ? null : JSON.parse(JSON.stringify(result));
  });
  ipcMain.on('pty:write', (_e, term, data) => manager.write(String(term), data));
  ipcMain.on('pty:resize', (_e, term, cols, rows) => manager.resize(String(term), cols, rows));
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  files.installViewProtocol(protocol, id => manager.state.workstreams.find(w => w.id === id)?.folder);
  ensureDirs();
  prunePastes();
  installHelpers();

  const pty = new PtyClient();
  manager = new Manager(pty);
  ptyFeed = new PtyFeed((term, data) => send('pty:data', term, data));
  pty.on('data', (term, data) => ptyFeed.data(term, data));
  ipcMain.on('pty:unsub', (_e, term) => ptyFeed.unsubscribe(String(term)));
  manager.on('changed', pushState);
  cowork = new Cowork(manager);
  artifacts = new Artifacts(manager, cowork);
  polywatch = new (require('./polywatch').Polywatch)(manager);
  polywatch.on('changed', pushState);
  app.polycliPolywatch = polywatch;   // for the smoke tests
  updater = new (require('./updater').Updater)(app, { enabled: () => manager.state.ui.updates !== false && !process.env.POLYCLI_SMOKE });
  updater.on('changed', pushState);
  installArtifactProtocol(protocol, artifacts);
  // The artifact viewer's pages may copy to the clipboard and go full screen; any other
  // permission (camera, location, notifications…) is refused.
  const web = session.fromPartition(WEB_PARTITION);
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen']);
  web.setPermissionRequestHandler((_wc, perm, done) => done(allowed.has(perm)));
  web.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  board = new Board(manager);
  board.on('event', ev => send('board:event', ev));
  tests = new Tests(manager);
  tests.on('event', ev => send('tests:event', ev));
  commands = new Commands(manager);
  commands.on('event', ev => send('cmd:event', ev));
  billing = new Billing(manager, {
    isActive: () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused(),
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
  });
  cowork.on('attention', () => { if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true); });
  // Auto mode links a task without asking: say so in the window (a toast), once.
  cowork.on('auto', e => send('cowork-auto', e));
  const bridge = new BridgeServer(cowork);
  bridge.on('error', e => console.error(`bridge pipe (${bridgePipeName()}) failed`, e.message));
  bridge.start();
  manager.on('attention', s => {
    // Windows only delivers toasts for an app registered with a Start menu shortcut
    // (the installer creates it). A dev run gets "Settings prevent the notification
    // type from being delivered", so the taskbar button flashes as well.
    if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: `${s.name} needs you`, body: s.attention?.message || '' });
    global.polycliLastToast = { session: s.id, result: 'pending' };
    n.on('show', () => { global.polycliLastToast.result = 'shown'; });
    n.on('failed', (_e, err) => { global.polycliLastToast.result = `failed: ${err}`; });
    n.on('click', () => { if (win) { win.show(); win.focus(); } send('focus-tab', `s:${s.id}`); });
    n.show();
  });

  const hooks = new HookServer();
  hooks.on('event', m => manager.onHook(m));
  hooks.on('error', e => {
    console.error('hook pipe failed', e);
    dialog.showErrorBox('polycli', `Could not listen on the hook pipe (${paths.pipeName}). Is another polycli running?\n\n${e.message}`);
  });
  hooks.start();

  wireIpc();
  createWindow();
  billing.start();
  win.webContents.once('did-finish-load', () => {
    manager.restore();
    manager.startPolling();
    pushState();
    if (process.env.POLYCLI_SMOKE) require('./smoke').run({ app, win, manager, cowork }).catch(e => { console.error(e); app.exit(1); });
    else checkRequirements().catch(() => {});
    // The state file could not be read at start (store.js kept it aside).
    const info = store.info();
    if (info.locked) dialog.showMessageBox(win, { type: 'warning', title: 'polycli', message: 'polycli could not open its state file', detail: `Another program holds it, or it cannot be read or moved (${info.locked}).\n\n${info.recovered ? `polycli started from the backup ${info.recovered}.` : 'polycli started empty.'} Nothing will be saved until you close polycli and start it again, so the file is not replaced.`, buttons: ['OK'], noLink: true }).catch(() => {});
    else if (info.corrupt) dialog.showMessageBox(win, { type: 'warning', title: 'polycli', message: 'polycli could not read its state file', detail: `${info.recovered ? `It started from the backup ${info.recovered}.` : 'There was no backup to start from, so it started empty.'}\n\nThe unreadable file was kept:\n${info.corrupt}`, buttons: ['OK'], noLink: true }).catch(() => {});
  });
  setInterval(diagTick, 60000).unref();

  win.on('focus', () => win.flashFrame(false));
  // The agents poll and the git lines slow down while the window is hidden or minimized.
  manager.windowShown = () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  for (const ev of ['show', 'restore', 'focus']) win.on(ev, () => manager.pollIfStale());
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  if (!process.env.POLYCLI_SMOKE) registerHotkey(manager.state.ui.hotkey ?? DEFAULT_HOTKEY);
  // Windows shutting down, restarting or logging off: 'before-quit' is not emitted then.
  // What waits to be written (the lazy saves, the Cowork history, the scans) is written now.
  win.on('session-end', () => {
    try { for (const log of Object.values(cowork?.logs || {})) log.flush(); } catch {}
    try { if (artifacts?.scanTimer) artifacts.saveScans(); } catch {}
    try { store.flush(); } catch {}
  });
  app.on('before-quit', () => { try { require('electron').globalShortcut.unregisterAll(); } catch {} updater?.dispose(); polywatch?.dispose(); board.dispose(); tests.dispose(); commands?.dispose(); billing.stop(); if (artifacts?.scanTimer) artifacts.saveScans(); cowork.dispose(); bridge.stop(); manager.dispose(); hooks.stop(); pty.dispose(); try { store.flush(); } catch {} });
});

app.on('window-all-closed', () => app.quit());
