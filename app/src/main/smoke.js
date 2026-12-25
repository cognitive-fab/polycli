'use strict';
// POLYCLI_SMOKE=1: drives the real app through the Phase 1 flow and writes
// out/smoke.json plus screenshots. It uses Haiku in a scratch trusted folder and
// removes everything it created.
const fs = require('fs');
const path = require('path');
const claude = require('./claude');
const vscode = require('./vscode');

// A packaged polycli can't write next to its own files: scripts/dist-check.js points this elsewhere.
const OUT = process.env.POLYCLI_SMOKE_OUT || path.join(__dirname, '..', '..', 'out');
const FOLDER = process.env.POLYCLI_SMOKE_FOLDER;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(pred, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await pred();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

// Crash test, phase 1: start a session, report the main pid, and wait to be killed.
async function runLaunch({ manager }) {
  const ws = manager.createWorkstream({ name: 'persist-test', folder: FOLDER });
  const s = await manager.newSession({ workstreamId: ws.id, role: 'survivor', model: 'haiku' });
  await waitFor(() => manager.session(s.id).state === 'idle' && manager.pty.isLive(`s:${s.id}`), 60000, 'idle');
  fs.writeFileSync(path.join(OUT, 'persist.json'), JSON.stringify({ mainPid: process.pid, bgId: s.bgId, sessionId: s.id }));
}

// Crash test, phase 2: after a hard kill and a fresh start, the session must be
// reattached from polycli's own state and still answer.
async function runVerify({ app, manager }) {
  const report = { phase: 'verify' };
  const { sessionId } = JSON.parse(fs.readFileSync(path.join(OUT, 'persist.json'), 'utf8'));
  try {
    const S = () => manager.session(sessionId);
    await waitFor(() => manager.pty.isLive(`s:${sessionId}`), 10000, 'reattach pty');
    await waitFor(() => S().state === 'idle', 60000, 'idle after restore');
    report.reattached = true;
    report.registered = await manager.submitPrompt(sessionId, 'Reply with exactly the word PONG3 and nothing else.');
    await waitFor(() => (S().lastMessage || '').includes('PONG3') && S().state === 'idle', 90000, 'answer');
    report.answer = S().lastMessage;
    report.ok = true;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
    report.session = manager.snapshot().sessions.find(x => x.id === sessionId);
  }
  try { await manager.deleteSession(sessionId); } catch {}
  fs.writeFileSync(path.join(OUT, 'persist-verify.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Needs-you path: a session in default permission mode asked to run a command must
// raise a permission prompt → Notification hook → needs-you → inbox and toast.
async function runNeeds({ app, win, manager }) {
  const report = { phase: 'needs' };
  let sid = null;
  try {
    const ws = manager.createWorkstream({ name: 'needs-test', folder: FOLDER });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'perm', model: 'haiku', permissionMode: 'default' });
    sid = s.id;
    const S = () => manager.session(sid);
    await waitFor(() => S().state === 'idle' && manager.pty.isLive(`s:${sid}`), 60000, 'idle');
    report.registered = await manager.submitPrompt(sid, 'Use the Bash tool to run exactly this command: mkdir polycli-permission-probe');
    await waitFor(() => S().state === 'needs-you', 90000, 'needs-you');
    report.state = S().state;
    report.attention = S().attention;
    report.notificationPayload = S().lastNotification;
    report.inboxCount = manager.snapshot().sessions.filter(x => x.state === 'needs-you').length;
    await sleep(1500);
    report.toast = global.polycliLastToast || null;
    await sleep(600);
    fs.writeFileSync(path.join(OUT, 'needs-you.png'), (await win.webContents.capturePage()).toPNG());
    manager.write(`s:${sid}`, '\x1b');   // Esc: decline the permission prompt
    await sleep(1500);
    report.ok = true;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
    if (sid) report.session = manager.snapshot().sessions.find(x => x.id === sid);
    if (sid) report.screen = manager.pty.scrollback(`s:${sid}`).slice(-2500);
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'needs-you.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Copy/paste with real mouse and keyboard input on an attached session: drag to
// select, Ctrl+C must copy and must not clear the typed prompt; Ctrl+V pastes once.
async function runClip({ app, win, manager }) {
  const { clipboard } = require('electron');
  const report = { phase: 'clip', cases: [] };
  let sid = null;
  const wc = win.webContents;
  const screenText = () => manager.pty.scrollback(`s:${sid}`).slice(-4000)
    .replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b.)/g, '');
  const key = (k, modifiers) => { wc.sendInputEvent({ type: 'keyDown', keyCode: k, modifiers }); wc.sendInputEvent({ type: 'keyUp', keyCode: k, modifiers }); };
  const mouse = (type, x, y, extra = {}) => wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, ...extra });
  try {
    const ws = manager.createWorkstream({ name: 'clip-test', folder: FOLDER });
    // Workstream environment: stored encrypted, written into the session's settings
    // file, and given to shells.
    manager.updateWorkstream({ id: ws.id, env: [{ name: 'POLYCLI_SMOKE_VAR', value: 'smoke-value-7' }] });
    require('./store').flush();
    const stateRaw = fs.readFileSync(path.join(process.env.POLYCLI_HOME, 'data', 'state.json'), 'utf8');
    report.env = { plaintextInState: stateRaw.includes('smoke-value-7'), plaintextInSnapshot: JSON.stringify(manager.snapshot()).includes('smoke-value-7') };
    const s = await manager.newSession({ workstreamId: ws.id, role: 'clip', model: 'haiku' });
    report.env.settingsEnv = JSON.parse(fs.readFileSync(path.join(process.env.POLYCLI_HOME, 'run', `${s.id}.settings.json`), 'utf8')).env;
    const sh = manager.newShell({ workstreamId: ws.id });
    await sleep(2500);
    manager.write(`h:${sh.id}`, 'echo "VAR=$env:POLYCLI_SMOKE_VAR"\r');
    await waitFor(() => manager.pty.scrollback(`h:${sh.id}`).includes('VAR=smoke-value-7'), 15000, 'shell env').catch(() => {});
    report.env.shell = manager.pty.scrollback(`h:${sh.id}`).includes('VAR=smoke-value-7');
    await manager.closeShell(sh.id);
    console.log('SMOKE env', JSON.stringify(report.env));
    sid = s.id;
    // Record what the pane sends to the session (keys and mouse reports).
    const sent = report.sent = [];
    const write = manager.write.bind(manager);
    manager.write = (term, data) => { if (term === `s:${sid}`) sent.push(JSON.stringify(data).slice(1, -1).replace(/\\u001b/g, 'ESC')); return write(term, data); };
    await waitFor(() => manager.session(sid).state === 'idle' && manager.pty.isLive(`s:${sid}`), 60000, 'idle');
    await sleep(1500);
    win.show(); win.focus(); wc.focus();
    manager.setUi({ activeTab: `s:${sid}` });   // the test shell took the active tab
    for (let i = 0; i < 40; i++) {
      if (await wc.executeJavaScript(`!!document.querySelector('[data-term="s:${sid}"] .xterm-screen')?.offsetParent`)) break;
      await sleep(250);
    }
    const rect = await wc.executeJavaScript(`(() => { const r = document.querySelector('[data-term="s:${sid}"] .xterm-screen').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    report.rect = rect;
    await wc.executeJavaScript(`document.querySelector('[data-term="s:${sid}"] textarea').focus()`);

    // Type into the prompt, find that text on screen, drag across it, press Ctrl+C.
    // Right after an attach Claude can drop typed input, so retry until it shows.
    const findTyped = () => wc.executeJavaScript(`(() => {
      const e = window.__polycli.terms.get('s:${sid}'); if (!e) return { missing: [...window.__polycli.terms.keys()] }; const t = e.term, b = t.buffer.active;
      for (let y = 0; y < t.rows; y++) { const l = b.getLine(b.viewportY + y)?.translateToString() || ''; const x = l.indexOf('KEEPME'); if (x >= 0) return { x, y, cols: t.cols, rows: t.rows }; }
      return null; })()`);
    let at = null;
    for (let i = 0; i < 5 && !at; i++) {
      manager.write(`s:${sid}`, '\x15KEEPME prompt text');
      await sleep(1500);
      at = await findTyped();
      if (at?.missing) throw new Error(`pane terminal not mounted; mounted: ${at.missing.join(', ')}`);
    }
    await clipboard.writeText('BEFORE');
    if (!at) {
      report.screenLines = await wc.executeJavaScript(`(() => { const t = window.__polycli.terms.get('s:${sid}').term, b = t.buffer.active; const out = [b.type + ' vy=' + b.viewportY + ' rows=' + t.rows]; for (let y = 0; y < t.rows; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) || ''); return out; })()`);
      report.tail = screenText().slice(-600);
      fs.writeFileSync(path.join(OUT, 'clip-error.png'), (await wc.capturePage()).toPNG());
      throw new Error('typed text not found on screen');
    }
    const cw = rect.w / at.cols, ch = rect.h / at.rows;
    const px = col => rect.x + (col + 0.5) * cw, py = rect.y + (at.y + 0.5) * ch;
    const sentBefore = report.sent.length;
    mouse('mouseDown', px(at.x), py);
    for (let i = 1; i <= 6; i++) mouse('mouseMove', px(at.x + i), py, { modifiers: ['leftButtonDown'] });
    mouse('mouseUp', px(at.x + 6), py);
    await sleep(500);
    const selection = await wc.executeJavaScript(`window.__polycli.terms.get('s:${sid}')?.term.getSelection() ?? 'NO TERM: ' + [...window.__polycli.terms.keys()].join(',')`);
    key('C', ['control']);
    await sleep(1200);
    const sentDuring = report.sent.slice(sentBefore).filter(x => !/^ESC\[[IO]$/.test(x));
    const c = { name: 'drag-then-ctrl-c', selection, clipboard: String(await clipboard.readText()).slice(0, 60), sentToClaude: sentDuring };
    report.cases.push(c);
    console.log('SMOKE clip', JSON.stringify(c));
    fs.writeFileSync(path.join(OUT, 'clip-select.png'), (await wc.capturePage()).toPNG());
    // Without a selection, Ctrl+C still reaches Claude.
    const before2 = report.sent.length;
    key('C', ['control']);
    await sleep(600);
    report.ctrlCWithoutSelection = report.sent.slice(before2).includes('\\u0003');   // the log holds JSON-escaped text
    console.log('SMOKE ctrl-c without selection reaches claude', report.ctrlCWithoutSelection);
    manager.write(`s:${sid}`, '\x15');
    await sleep(500);

    // Paste: must arrive exactly once.
    await clipboard.writeText('PASTEONCE');
    const mark = manager.pty.scrollback(`s:${sid}`).length;
    key('V', ['control']);
    await sleep(1500);
    const tail = manager.pty.scrollback(`s:${sid}`).slice(mark).replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]/g, '');
    report.paste = { count: tail.split('PASTEONCE').length - 1, sent: report.sent.filter(x => x.includes('PASTEONCE')).length, screen: screenText().slice(-300) };
    console.log('SMOKE paste', JSON.stringify({ shown: report.paste.count, sent: report.paste.sent }));

    // The wheel still reaches Claude as SGR wheel reports.
    wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(rect.x + 200), y: Math.round(rect.y + 200), deltaX: 0, deltaY: 120 });
    await sleep(600);
    report.wheel = report.sent.filter(x => /ESC\[<6[45];/.test(x)).length;
    console.log('SMOKE wheel', report.wheel);
    const c1 = report.cases[0];
    const e = report.env;
    report.ok = !e.plaintextInState && !e.plaintextInSnapshot && e.settingsEnv?.POLYCLI_SMOKE_VAR === 'smoke-value-7' && e.shell &&
      c1.clipboard.startsWith('KEEPME') && c1.sentToClaude.length === 0 && report.ctrlCWithoutSelection && report.paste.sent === 1 && report.wheel > 0;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'clip.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Image paste: a screenshot-like image on the clipboard (no file) is saved by polycli
// and its path typed into the prompt, where Claude attaches it. Also checks how Claude
// takes two pasted paths, one of them quoted (a folder with a space), as Explorer gives.
async function runImage({ app, win, manager }) {
  const { clipboard, nativeImage, ClipboardItem } = require('electron');
  const report = { phase: 'image' };
  const wc = win.webContents;
  const savedText = await clipboard.readText().catch(() => '');
  let sid = null;
  const plain = () => manager.pty.scrollback(`s:${sid}`).replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
  const solid = (w, h, [r, g, b]) => { const buf = Buffer.alloc(w * h * 4); for (let i = 0; i < w * h; i++) buf.set([b, g, r, 255], i * 4); return nativeImage.createFromBitmap(buf, { width: w, height: h }); };
  try {
    const ws = manager.createWorkstream({ name: 'image-test', folder: FOLDER });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'img', model: 'haiku' });
    sid = s.id;
    await waitFor(() => manager.session(sid).state === 'idle' && manager.pty.isLive(`s:${sid}`), 60000, 'idle');
    await sleep(2000);
    win.show(); win.focus(); wc.focus();
    manager.setUi({ activeTab: `s:${sid}` });
    for (let i = 0; i < 40; i++) { if (await wc.executeJavaScript(`!!document.querySelector('[data-term="s:${sid}"] .xterm-screen')?.offsetParent`)) break; await sleep(250); }
    await wc.executeJavaScript(`document.querySelector('[data-term="s:${sid}"] textarea').focus()`);

    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([solid(96, 64, [220, 30, 30]).toPNG()], { type: 'image/png' }) })]);
    const before = fs.readdirSync(require('./paths').paths.pastes).length;
    const mark = plain().length;
    wc.paste();
    await waitFor(() => /\[Image\s*#1\]/.test(plain().slice(mark)) || /paste-[\w-]+\.png/.test(plain().slice(mark)), 15000, 'image pasted').catch(() => {});
    await sleep(1500);
    const shown = plain().slice(mark);
    report.saved = fs.readdirSync(require('./paths').paths.pastes).length - before;
    report.attached = /\[Image\s*#1\]/.test(shown);
    report.pathShown = /paste-[\w-]+\.png/.test(shown);
    fs.writeFileSync(path.join(OUT, 'image-pasted.png'), (await wc.capturePage()).toPNG());
    console.log('SMOKE image', JSON.stringify({ saved: report.saved, attached: report.attached, pathShown: report.pathShown }));

    // Ask about it: the answer shows Claude saw the image.
    manager.write(`s:${sid}`, ' What is the main color of this image? Answer with one word.');
    await sleep(800);
    manager.write(`s:${sid}`, '\r');
    await waitFor(() => manager.session(sid).state === 'busy', 15000, 'busy').catch(() => {});
    await waitFor(() => manager.session(sid).state === 'idle', 90000, 'answer');
    report.answer = manager.session(sid).lastMessage;
    report.prompt = manager.session(sid).lastPrompt;   // as Claude received it (UserPromptSubmit)
    console.log('SMOKE image answer', JSON.stringify(report.answer));

    // Two paths in one paste, the first quoted.
    const dir = path.join(require('./paths').paths.pastes, 'two words');
    fs.mkdirSync(dir, { recursive: true });
    const a = path.join(dir, 'blue.png'), b = path.join(require('./paths').paths.pastes, 'green-smoke.png');
    fs.writeFileSync(a, solid(64, 64, [30, 60, 220]).toPNG());
    fs.writeFileSync(b, solid(64, 64, [30, 200, 60]).toPNG());
    // Stop hooks can still be running after Stop: wait for the pane to go quiet.
    await waitFor(() => Date.now() - (manager.lastOutput.get(`s:${sid}`) || 0) > 4000, 60000, 'quiet').catch(() => {});
    const mark2 = plain().length;
    await wc.executeJavaScript(`window.__polycli.terms.get('s:${sid}').term.paste(${JSON.stringify(`"${a}" ${b}`)})`);
    await waitFor(() => /\[Image\s*#3\]/.test(plain().slice(mark2)), 15000, 'two images').catch(() => {});
    await sleep(500);
    const shown2 = plain().slice(mark2);
    report.two = { image1: /\[Image\s*#2\]/.test(shown2), image2: /\[Image\s*#3\]/.test(shown2), tail: shown2.slice(-300) };
    fs.writeFileSync(path.join(OUT, 'image-two.png'), (await wc.capturePage()).toPNG());
    console.log('SMOKE two paths', JSON.stringify({ image1: report.two.image1, image2: report.two.image2 }));
    report.ok = report.saved === 1 && report.attached && /\[Image #1\]/.test(report.prompt || '') && /red/i.test(report.answer || '') && report.two.image1 && report.two.image2;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  try { await clipboard.writeText(savedText); } catch {}
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'image.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Prompt list: prompts are recorded and listed; a click scrolls Claude's fullscreen
// transcript to the prompt (the right one of two identical prompts), a long paste
// included; hover shows the whole prompt.
async function runPrompts({ app, win, manager }) {
  const report = { phase: 'prompts', clicks: {} };
  const wc = win.webContents;
  let sid = null;
  const js = code => wc.executeJavaScript(code);
  const T = () => `window.__polycli.terms.get('s:${sid}').term`;
  // The visible rows, the selected row (relative to the screen) and the selection text.
  const screen = () => js(`(() => { const t = ${T()}; const b = t.buffer.active; const rows = []; for (let i = 0; i < t.rows; i++) rows.push((b.getLine(b.viewportY + i)?.translateToString(true) || '').replace(/\\u00a0/g, ' ').trimEnd()); const p = t.getSelectionPosition(); return { rows, sel: t.getSelection(), selRow: p ? p.start.y - b.viewportY : null }; })()`);
  const click = async (i, label) => {
    await js(`document.querySelector('.pane:not([hidden]) [data-prompt="${i}"]').click()`);
    await sleep(300);
    for (let k = 0; k < 240 && await js(`!!document.querySelector('.prompt-item.seeking')`); k++) await sleep(250);
    const sc = await screen();
    const below = sc.selRow == null ? [] : sc.rows.slice(sc.selRow + 1).filter(r => r.startsWith('❯')).map(r => r.slice(0, 60));
    const answer = sc.selRow == null ? '' : sc.rows.slice(sc.selRow + 1, sc.selRow + 10).join(' ');
    report.clicks[label] = { sel: sc.sel.slice(0, 80), selRow: sc.selRow, nextPrompt: below[0] || null, answer: /alpha-\d/.test(answer) ? 'alpha' : /charlie-\d/.test(answer) ? 'charlie' : null, log: await js('JSON.parse(JSON.stringify(window.__polycli.seekLog))') };
    console.log('SMOKE click', label, JSON.stringify({ ...report.clicks[label], log: report.clicks[label].log.length }));
    fs.writeFileSync(path.join(OUT, `prompts-${label}.png`), (await wc.capturePage()).toPNG());
    return report.clicks[label];
  };
  try {
    const ws = manager.createWorkstream({ name: 'prompts-test', folder: FOLDER });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'history', model: 'haiku' });
    sid = s.id;
    await waitFor(() => manager.session(sid).state === 'idle' && manager.pty.isLive(`s:${sid}`), 60000, 'idle');
    await sleep(2000);
    win.show(); win.focus();
    manager.setUi({ activeTab: `s:${sid}` });
    for (let i = 0; i < 40; i++) { if (await js(`!!document.querySelector('[data-term="s:${sid}"] .xterm-screen')?.offsetParent`)) break; await sleep(250); }
    const paste = ['Probe ECHO: a pasted block follows.', ...Array.from({ length: 30 }, (_, i) => `pasted line ${i + 1}`), 'Reply with only the word DONE.'].join('\n');
    const prompts = [
      'Probe ALPHA: write alpha-1 to alpha-30, one per line, and nothing else.',
      'again',
      'Probe CHARLIE: write charlie-1 to charlie-30, one per line, and nothing else.',
      'again',
      paste,
    ];
    for (const p of prompts) {
      const n = manager.prompts(sid).length;
      for (let k = 0; k < 3 && manager.prompts(sid).length === n; k++) {
        await manager.submitPrompt(sid, p);
        await waitFor(() => manager.prompts(sid).length > n, 10000, 'registered').catch(() => {});
      }
      await waitFor(() => manager.session(sid).state === 'idle', 90000, 'answer');
      await waitFor(() => Date.now() - (manager.lastOutput.get(`s:${sid}`) || 0) > 2500, 60000, 'quiet').catch(() => {});
    }
    report.size = { pty: [manager.session(sid).cols, manager.session(sid).rows], xterm: await js(`[${T()}.cols, ${T()}.rows]`) };
    console.log('SMOKE size', JSON.stringify(report.size));
    report.history = manager.prompts(sid).map(p => (p.text || p.mark).slice(0, 60));
    for (let i = 0; i < 20 && (await js(`document.querySelectorAll('.pane:not([hidden]) .prompt-item').length`)) < 5; i++) await sleep(250);
    report.listed = await js(`[...document.querySelectorAll('.pane:not([hidden]) .prompt-item .pt')].map(e => e.textContent.slice(0, 50))`);
    console.log('SMOKE listed', JSON.stringify(report.listed));
    report.pasteShown = (await screen()).rows.filter(r => r.startsWith('❯')).map(r => r.slice(0, 70));
    console.log('SMOKE prompt rows', JSON.stringify(report.pasteShown));
    fs.writeFileSync(path.join(OUT, 'prompts-list.png'), (await wc.capturePage()).toPNG());

    // Hover: the whole prompt in a tooltip.
    await js(`document.querySelector('.pane:not([hidden]) [data-prompt="4"]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
    await sleep(200);
    report.tip = await js(`(() => { const t = document.querySelector('.prompt-tip'); return t && !t.hidden ? t.textContent : null; })()`);
    report.tipFull = !!report.tip && report.tip.includes('pasted line 30') && report.tip.includes('Reply with only the word DONE');
    fs.writeFileSync(path.join(OUT, 'prompts-hover.png'), (await wc.capturePage()).toPNG());
    await js(`document.querySelector('.pane:not([hidden]) [data-prompt="4"]').dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))`);

    // A draft in the input box must survive the paging keys.
    manager.write(`s:${sid}`, 'again');
    await sleep(800);
    const a = await click(0, 'alpha');
    const g1 = await click(1, 'again-first');
    const g2 = await click(3, 'again-second');
    const e = await click(4, 'paste');
    report.draftKept = (await screen()).rows.some(r => /^❯ again$/.test(r));
    report.ok = report.history.length === 5 && report.listed.length === 5 && report.tipFull
      && /Probe ALPHA/.test(a.sel)
      && /^❯ again/.test(g1.sel) && (g1.answer === 'alpha' || /Probe CHARLIE/.test(g1.nextPrompt || ''))
      && /^❯ again/.test(g2.sel) && (g2.answer === 'charlie' || /Probe ECHO/.test(g2.nextPrompt || ''))
      && /Probe ECHO/.test(e.sel) && report.draftKept;

    // Hide and show the list.
    await js(`document.querySelector('.pane:not([hidden]) [data-act="prompts-toggle"]').click()`);
    await sleep(400);
    report.hidden = await js(`document.querySelector('.pane:not([hidden]) .prompts').classList.contains('hidden')`);
    await js(`document.querySelector('.pane:not([hidden]) [data-act="prompts-toggle"]').click()`);
    await sleep(400);
    report.ok = report.ok && report.hidden;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'prompts.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Screenshots of the workstream settings and Keys dialogs (no Claude session needed).
async function runUi({ app, win, manager }) {
  const report = { phase: 'ui' };
  const wc = win.webContents;
  const shot = async name => { await sleep(700); fs.writeFileSync(path.join(OUT, `ui-${name}.png`), (await wc.capturePage()).toPNG()); };
  const el = async sel => { for (let i = 0; i < 100 && !(await wc.executeJavaScript(`!!document.querySelector(${JSON.stringify(sel)})`)); i++) await sleep(100); };
  try {
    const ws = manager.createWorkstream({ name: 'ui-test', folder: FOLDER });
    manager.updateWorkstream({ id: ws.id, env: [{ name: 'POLYWORLD_API_KEY', value: 'x' }, { name: 'MY_SERVICE_URL', value: 'y' }], uses: ['FRED_API_KEY'] });
    await el('[data-act="wsSettings"]');
    await wc.executeJavaScript(`document.querySelector('[data-act="wsSettings"]').click()`);
    await el('#envAdd');
    await wc.executeJavaScript(`(() => { document.querySelector('#envAdd').click(); const r = [...document.querySelectorAll('.env-row')].pop(); r.querySelector('.env-name').value = 'ANTHROPIC_API_KEY'; r.querySelector('.env-name').dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await shot('settings');
    report.settingsRows = await wc.executeJavaScript(`document.querySelectorAll('.env-row').length`);
    report.warning = await wc.executeJavaScript(`document.querySelector('#envWarn').textContent`);
    await wc.executeJavaScript(`document.querySelector('[data-cancel]').click()`);
    await wc.executeJavaScript(`document.querySelector('#appSettingsBtn').click()`);
    for (let i = 0; i < 40 && !(await wc.executeJavaScript(`!!document.querySelector('#modal [name="login"]')`)); i++) await sleep(100);
    await shot('app-settings');
    report.loginRow = await wc.executeJavaScript(`!!document.querySelector('#modal [name="login"]')`);
    await wc.executeJavaScript(`document.querySelector('[data-cancel]').click()`);
    await wc.executeJavaScript(`document.querySelector('#keysBtn').click()`);
    for (let i = 0; i < 50 && !(await wc.executeJavaScript(`document.querySelectorAll('.keys-table tbody tr').length`)); i++) await sleep(100);
    await shot('keys');
    report.keyRows = await wc.executeJavaScript(`document.querySelectorAll('.keys-table tbody tr').length`);
    await wc.executeJavaScript(`document.querySelector('[data-cancel]').click()`);
    // Archive from Settings, then restore from the Archived list.
    const keep = manager.createWorkstream({ name: 'ui-keep', folder: FOLDER });
    manager.setActive(ws.id);
    manager.newShell({ workstreamId: ws.id });
    await sleep(800);
    await el('[data-act="wsSettings"]');
    await wc.executeJavaScript(`document.querySelector('[data-act="wsSettings"]').click()`);
    await el('#wsArchive');
    await wc.executeJavaScript(`document.querySelector('#wsArchive').click()`);
    await el('#modal .modal-actions .primary');
    await sleep(300);
    report.archiveText = await wc.executeJavaScript(`document.querySelector('#modal p').textContent`);
    await wc.executeJavaScript(`document.querySelector('#modal .modal-actions .primary').click()`);
    await waitFor(() => manager.ws(ws.id).archived, 10000, 'archived');
    await sleep(600);
    await wc.executeJavaScript(`document.querySelector('[data-archived-toggle]').click()`);
    await shot('archived');
    report.rail = await wc.executeJavaScript(`[...document.querySelectorAll('#wsList .ws-name')].map(e => e.textContent)`);
    report.archivedShells = manager.state.shells.filter(h => h.workstreamId === ws.id).length;
    report.activeAfterArchive = manager.state.ui.activeWorkstream === keep.id;
    await wc.executeJavaScript(`document.querySelector('[data-restore-ws]').click()`);
    await waitFor(() => !manager.ws(ws.id).archived, 10000, 'restored');
    report.ok = report.settingsRows === 3 && /ANTHROPIC_API_KEY/.test(report.warning) && report.keyRows > 0
      && /1 shell/.test(report.archiveText) && report.archivedShells === 0 && report.activeAfterArchive
      && report.rail.join() === 'ui-keep,ui-test';
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  fs.writeFileSync(path.join(OUT, 'ui.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Git line and themes on a real session, read-only: the smoke folder sits inside the
// polycli repo, so this mode never clicks Commit or Push (it only opens and cancels
// the Commit dialog).
async function runGit({ app, win, manager }) {
  const report = { phase: 'git', shots: [] };
  const wc = win.webContents;
  const shot = async name => {
    await sleep(900);
    try { fs.writeFileSync(path.join(OUT, `git-${name}.png`), (await wc.capturePage()).toPNG()); report.shots.push(name); }
    catch (e) { report.shots.push(`${name}: not captured (${e.message || e})`); }
  };
  let sid = null;
  try {
    const ws = manager.createWorkstream({ name: 'git-test', folder: FOLDER });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'main', model: 'haiku' });
    sid = s.id;
    await waitFor(() => manager.session(sid).state === 'idle' && manager.pty.isLive(`s:${sid}`), 60000, 'idle');
    await manager.refreshGit(FOLDER, { pr: true });
    await waitFor(() => manager.snapshot().sessions.find(x => x.id === sid).git, 15000, 'git line');
    report.git = manager.snapshot().sessions.find(x => x.id === sid).git;
    await sleep(1500);
    report.gitLine = await wc.executeJavaScript(`document.querySelector('[data-session="${sid}"] .l4')?.innerText || null`);
    await shot('dark');
    await wc.executeJavaScript(`document.querySelector('[data-session="${sid}"] [data-act="git-commit"]')?.click()`);
    await sleep(1500);
    report.commitDialogFiles = await wc.executeJavaScript(`document.querySelectorAll('.file-list > div').length`);
    await shot('commit-dialog');
    await wc.executeJavaScript(`document.querySelector('[data-cancel]')?.click()`);
    manager.setUi({ theme: 'light' });
    await sleep(1200);
    report.themeLight = await wc.executeJavaScript(`document.documentElement.dataset.theme`);
    await shot('light');
    manager.setUi({ theme: 'system' });
    report.ok = !!report.gitLine && report.themeLight === 'light' && report.commitDialogFiles >= 0;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'git.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Screenshots for resources/help (HELP.md). Demo workstreams in a folder inside the
// trusted smoke area; the Keys list is a demo list, never this machine's variables.
// Also checks that the terminal's last row isn't clipped.
async function runHelp({ app, win, manager }) {
  const report = { phase: 'help', shots: [] };
  const wc = win.webContents;
  const HELP = path.join(__dirname, '..', '..', 'resources', 'help');
  const shot = async (name, selector) => {
    await sleep(900);
    try {
      let rect;
      if (selector) {
        rect = await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) }; })()`);
      }
      const img = await wc.capturePage(rect);
      fs.writeFileSync(path.join(HELP, `${name}.png`), img.toPNG());
      report.shots.push(name);
    } catch (e) { report.shots.push(`${name}: not captured (${e.message || e})`); }
  };
  require('./env').globalKeys = async () => ['GITHUB_TOKEN', 'MAPS_API_KEY', 'SENTRY_AUTH_TOKEN', 'STRIPE_SECRET_KEY'].map(name => ({ name, scope: 'user' }));
  const sids = [];
  try {
    const demo = path.join(path.dirname(FOLDER), 'acme-api');
    fs.mkdirSync(demo, { recursive: true });
    win.setSize(1400, 860);
    manager.createWorkstream({ name: 'docs-site', folder: demo, color: '#4cc38a' });
    manager.createWorkstream({ name: 'billing', folder: demo, color: '#f2b84b' });
    const ws = manager.createWorkstream({ name: 'acme-api', folder: demo, color: '#7c8cf8' });
    manager.updateWorkstream({ id: ws.id, env: [{ name: 'ACME_ENV', value: 'staging' }, { name: 'MAPS_API_KEY', value: 'demo' }], uses: ['SENTRY_AUTH_TOKEN', 'STRIPE_SECRET_KEY'] });
    for (const role of ['tests', 'main']) {
      const s = await manager.newSession({ workstreamId: ws.id, role, model: 'haiku', effort: 'medium' });
      sids.push(s.id);
    }
    await waitFor(() => sids.every(id => manager.session(id).state === 'idle' && manager.pty.isLive(`s:${id}`)), 90000, 'sessions idle');
    const sh = manager.newShell({ workstreamId: ws.id });
    await sleep(2000);
    manager.setUi({ activeTab: `s:${sids[1]}` });
    await manager.refreshGit(demo, { pr: true });
    // The version and model display name arrive with the first statusLine.
    await waitFor(() => manager.session(sids[1]).header.version, 30000, 'statusLine header').catch(() => {});
    await sleep(3000);

    // Clipping: rows must fit inside the terminal area.
    report.fit = await wc.executeJavaScript(`(() => {
      const host = document.querySelector('[data-term="s:${sids[1]}"]');
      const screen = host.querySelector('.xterm-screen').getBoundingClientRect();
      const box = host.getBoundingClientRect();
      return { screenBottom: Math.round(screen.bottom), hostBottom: Math.round(box.bottom), fits: screen.bottom <= box.bottom + 0.5 };
    })()`);

    await shot('overview');
    await shot('header', `[data-session="${sids[1]}"]`);
    await wc.executeJavaScript(`document.querySelector('[data-act="wsSettings"]').click()`);
    await sleep(1000);
    await shot('settings', '#modal');
    await wc.executeJavaScript(`document.querySelector('[data-cancel]').click()`);
    await wc.executeJavaScript(`document.querySelector('#keysBtn').click()`);
    await sleep(1000);
    await shot('keys', '#modal');
    await wc.executeJavaScript(`document.querySelector('[data-cancel]').click()`);
    manager.setUi({ theme: 'light' });
    await sleep(1500);
    await shot('light');
    manager.setUi({ theme: 'system' });
    await wc.executeJavaScript(`document.querySelector('#helpBtn').click()`);
    await sleep(1500);
    report.helpImages = await wc.executeJavaScript(`[...document.querySelectorAll('.help-img')].map(i => i.naturalWidth > 0)`);
    await manager.closeShell(sh.id);
    report.ok = report.fit.fits && report.shots.every(x => !x.includes('not captured'));
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  for (const id of sids) { try { await manager.deleteSession(id); } catch {} }
  fs.writeFileSync(path.join(OUT, 'help.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// Cowork bridge end to end: the real extension process (JSON-RPC over stdio) → pipe →
// polycli → a real Haiku session. Approvals are given through the Cowork core, as the
// buttons do. Also screenshots the Cowork bar for the help.
async function runBridge({ app, win, manager, cowork }) {
  const report = { phase: 'bridge', steps: [] };
  const step = (name, data = {}) => { report.steps.push({ name, ...data }); console.log('SMOKE', name, JSON.stringify(data).slice(0, 300)); };
  const wc = win.webContents;
  let sid = null, ext = null;
  try {
    const ws = manager.createWorkstream({ name: 'acme-api', folder: FOLDER });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'main', model: 'haiku' });
    sid = s.id;
    await waitFor(() => manager.session(sid).state === 'idle' && manager.pty.isLive(`s:${sid}`), 90000, 'idle');
    await sleep(2000);

    const { spawn } = require('child_process');
    ext = spawn('node', [path.join(__dirname, '..', '..', '..', 'bridge', 'server', 'index.js')], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '', n = 0;
    const pending = new Map();
    ext.stdout.setEncoding('utf8');
    ext.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); pending.delete(m.id); } });
    const rpc = (method, params) => new Promise(r => { const id = ++n; pending.set(id, r); ext.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    const tool = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); const t = r.result.content[0].text; try { return JSON.parse(t); } catch { return { error: t }; } };
    await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'smoke' } });

    let r = await tool('polycli_link', { task_title: 'Q4 launch plan', workstream: 'acme-api' });
    const link = r.link;
    step('link', { state: r.state });
    await sleep(1200);
    try { fs.writeFileSync(path.join(OUT, 'bridge-link.png'), (await wc.capturePage()).toPNG()); } catch {}
    cowork.decide({ kind: 'link', id: cowork.snapshot().pendingLinks[0].id, decision: 'approve', workstreamId: ws.id });
    r = await tool('polycli_link_status', { link, wait_seconds: 5 });
    step('link-status', r);

    const readUntilDone = async (turn) => {
      let v = await tool('polycli_read', { link, turn_id: turn, wait_seconds: 30 });
      const t0 = Date.now();
      while (!['done', 'failed', 'rejected'].includes(v.state) && Date.now() - t0 < 180000) v = await tool('polycli_read', { link, turn_id: turn, wait_seconds: 30 });
      return v;
    };

    // Short prompt, approved by the user.
    r = await tool('polycli_send', { link, session: 'main', text: 'Reply with exactly the word PONG and nothing else.', client_ref: 'smoke-1', wait_seconds: 1 });
    step('send-1', r);
    await sleep(1200);
    const HELP = path.join(__dirname, '..', '..', 'resources', 'help');
    try {
      const rect = await wc.executeJavaScript(`(() => { const r = document.querySelector('#coworkStrip').getBoundingClientRect(); return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) }; })()`);
      fs.writeFileSync(path.join(HELP, 'cowork-approval.png'), (await wc.capturePage(rect)).toPNG());
      report.shot = true;
    } catch (e) { report.shot = `not captured: ${e.message || e}`; }
    cowork.decide({ kind: 'turn', id: r.turn_id, decision: 'approve' });
    const v1 = await readUntilDone(r.turn_id);
    step('answer-1', v1);

    // Long multi-line prompt: Claude shows it as [Pasted text …] and treats it as quoted
    // content; the provenance line makes it act on it. Allowed by policy this time.
    manager.updateWorkstream({ id: ws.id, coworkSend: 'allow' });
    const notes = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}: background detail that needs no action, lorem ipsum dolor sit amet.`).join('\n');
    r = await tool('polycli_send', { link, session: 'main', text: `Reply with exactly the word LONGPONG and nothing else.\n${notes}`, client_ref: 'smoke-2', wait_seconds: 30 });
    const v2 = ['done', 'failed'].includes(r.state) ? r : await readUntilDone(r.turn_id);
    step('answer-2', v2);
    r = await tool('polycli_add_artifact', { link, title: 'Launch plan', kind: 'document', url: 'https://claude.ai/artifact/demo', description: 'Draft v1' });
    step('artifact', r);
    report.ok = /PONG/.test(v1.response || '') && /LONGPONG/.test(v2.response || '') && !!r.artifact_id;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  try { ext?.stdin.end(); } catch {}
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'bridge.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// The installed build (scripts/dist-check.js): the parts a package can lose without
// `npm start` noticing. No Claude session, so it costs nothing and runs anywhere.
async function runPackaged({ app, win, manager }) {
  const report = { phase: 'packaged', packaged: app.isPackaged, version: app.getVersion() };
  const wc = win.webContents;
  let shellId = null;
  try {
    const { paths } = require('./paths');
    report.helpers = ['hook.mjs', 'post.mjs', 'status.mjs'].every(f => fs.existsSync(path.join(paths.bin, f)));
    const res = path.join(__dirname, '..', '..', 'resources');
    report.help = fs.readFileSync(path.join(res, 'help', 'HELP.md'), 'utf8').length > 1000 && fs.existsSync(path.join(res, 'help', 'overview.png'));
    report.windowIcon = fs.existsSync(path.join(res, 'icon', 'polycli.ico'));
    report.bridgeExtension = fs.existsSync(path.join(process.resourcesPath, 'polycli-bridge.mcpb'));
    report.renderer = await wc.executeJavaScript(`!!document.querySelector('.brand') && getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)'`);
    const ws = manager.createWorkstream({ name: 'packaged-test', folder: FOLDER });
    const h = manager.newShell({ workstreamId: ws.id });
    shellId = h.id;
    await waitFor(() => manager.pty.isLive(`h:${h.id}`), 15000, 'shell pty');
    await sleep(2500);
    manager.write(`h:${h.id}`, 'echo ("packaged-" + "shell-ok")\r');
    await waitFor(() => manager.pty.scrollback(`h:${h.id}`).includes('packaged-shell-ok'), 20000, 'shell echo');
    report.shell = true;
    for (let i = 0; i < 40 && !report.terminalView; i++) {
      report.terminalView = await wc.executeJavaScript(`!!document.querySelector('[data-term="h:${h.id}"] .xterm-screen')`);
      if (!report.terminalView) await sleep(250);
    }
    report.ok = !!(report.packaged && report.helpers && report.help && report.windowIcon && report.bridgeExtension && report.renderer && report.terminalView);
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (shellId) { try { await manager.closeShell(shellId); } catch {} }
  fs.writeFileSync(path.join(OUT, 'packaged.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE packaged', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// Workstream Claude configuration (docs/design/v0.4.md §1, §2): a session started in a
// workstream with a plugin, a skill and an MCP server switched off and the Careful profile
// must not have them, and its settings file must carry the profile's rules.
async function runSettings({ app, manager }) {
  const report = { phase: 'settings' };
  let sid = null;
  try {
    const ws = manager.createWorkstream({ name: 'settings-test', folder: FOLDER });
    manager.updateWorkstream({ id: ws.id, plugins: { 'archlens@arch-lens': false }, skills: { archify: 'off' }, mcpOff: ['agentmesh'], profile: 'careful' });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'cfg', model: 'haiku' });
    sid = s.id;
    const S = () => manager.session(sid);
    const settings = JSON.parse(fs.readFileSync(path.join(process.env.POLYCLI_HOME, 'run', `${sid}.settings.json`), 'utf8'));
    report.file = { enabledPlugins: settings.enabledPlugins, skillOverrides: settings.skillOverrides, ask: (settings.permissions?.ask || []).length, deny: settings.permissions?.deny };
    await waitFor(() => S().state === 'idle' && manager.pty.isLive(`s:${sid}`), 60000, 'idle');
    await manager.submitPrompt(sid, 'Without calling any tool, reply with one line of JSON only: {"skills": [every skill name in your skills list], "mcp": [every distinct MCP server prefix among your tool names]}');
    await waitFor(() => S().state === 'idle' && /\{[\s\S]*"skills"/.test(S().lastMessage || ''), 120000, 'answer');
    // The whole answer is in the transcript (lastMessage is clipped).
    const last = require('./sessions').transcriptTail(S().transcriptPath);
    const text = (last?.message?.content || []).map(c => c.text || '').join('');
    const j = JSON.parse(/\{[\s\S]*\}/.exec(text)[0]);
    const mcp = (j.mcp || []).map(x => String(x).replace(/^mcp__/, ''));
    report.session = { skills: j.skills.length, archify: j.skills.includes('archify'), archlens: j.skills.some(x => /archlens/.test(x)), agentmesh: mcp.includes('agentmesh'), mcp };
    report.ok = !!(settings.enabledPlugins?.['archlens@arch-lens'] === false && settings.skillOverrides?.archify === 'off' && settings.permissions?.deny?.includes('mcp__agentmesh')
      && report.file.ask > 0 && !report.session.archify && !report.session.archlens && !report.session.agentmesh);
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'settings.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE settings', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// Browse plugins in the Plugins tab: search the directories, then install a small
// Anthropic plugin "for this workstream only" through the dialog. It must be installed,
// off in Claude and On in the workstream. It is uninstalled again at the end (this
// installs into your real ~/.claude for a moment).
async function runBrowse({ app, win, manager }) {
  const report = { phase: 'browse' };
  const wc = win.webContents;
  const ID = 'explanatory-output-style@claude-plugins-official';
  const js = s => wc.executeJavaScript(s);
  try {
    const ws = manager.createWorkstream({ name: 'browse-test', folder: FOLDER });
    manager.setUi({ activeWorkstream: ws.id });
    await sleep(1500);
    await js(`document.querySelector('[data-act="wsSettings"]').click()`);
    await sleep(800);
    await js(`document.querySelector('[data-tab="plugins"]').click()`);
    await js(`document.querySelector('[data-browse]').click()`);
    await waitFor(async () => js(`document.querySelectorAll('#pbList [data-cat]').length > 0`), 30000, 'catalog rows');
    report.all = await js(`document.querySelectorAll('#pbList [data-cat]').length`);
    report.categories = await js(`document.querySelector('#pbCat').options.length - 1`);
    await js(`(() => { const i = document.querySelector('#pbSearch'); i.value = 'explanatory'; i.dispatchEvent(new Event('input')); })()`);
    report.hits = await js(`[...document.querySelectorAll('#pbList [data-cat]')].map(r => r.dataset.cat)`);
    try { fs.writeFileSync(path.join(OUT, 'browse.png'), (await wc.capturePage()).toPNG()); } catch {}
    await js(`document.querySelector('#pbList [data-cat="${ID}"] [data-install]').click()`);
    await waitFor(async () => js(`!!document.querySelector('#pbList [data-cat="${ID}"] .ok-text')`), 240000, 'installed');
    report.row = await js(`document.querySelector('#pbList [data-cat="${ID}"] .ok-text').textContent`);
    const list = JSON.parse((await claude.run(['plugin', 'list', '--json'])).out.replace(/^[^[]*/, ''));
    const p = list.find(x => x.id === ID);
    report.claude = p ? { installed: true, enabled: p.enabled } : { installed: false };
    report.workstream = manager.ws(ws.id).plugins || {};
    await js(`document.querySelector('[data-cancel]').click()`);
    report.ok = !!(report.all === 80 && report.hits.includes(ID) && p && p.enabled === false && report.workstream[ID] === true);
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  report.uninstalled = (await claude.run(['plugin', 'uninstall', ID], { timeout: 120000 })).ok;
  fs.writeFileSync(path.join(OUT, 'browse.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE browse', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// A pane follows the window: a shell's terminal refits when the window narrows and widens.
async function runFit({ app, win, manager }) {
  const report = { phase: 'fit', steps: [] };
  win.showInactive();
  const wc = win.webContents;
  try {
    const ws = manager.createWorkstream({ name: 'fit', folder: FOLDER });
    const sh = manager.newShell({ workstreamId: ws.id });
    const probe = async name => {
      await sleep(1500);
      const r = await wc.executeJavaScript(`(() => { const s = window.polycliScreen('h:${sh.id}'); return s && { cols: s.cols, hostWidth: s.hostWidth, propose: s.propose, focused: document.hasFocus(), vis: document.visibilityState }; })()`);
      report.steps.push({ name, win: win.getSize(), ...r });
    };
    win.setSize(1800, 1000); await probe('wide');
    win.setSize(900, 900); await probe('narrow');
    win.setSize(1800, 1000); await probe('wide again');
    win.setSize(1200, 900); await probe('middle');
    report.ok = report.steps.every(x => x.propose && x.cols === x.propose.cols);
  } catch (e) { report.ok = false; report.error = String(e.stack || e); }
  console.log('SMOKE fit', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// Repeated rows in a Claude pane: long output drawn at one width, then the window
// narrowed, the workstream switched away and back (the pane is mounted again from the
// scrollback) and widened. After each step the visible rows must have no leftovers:
// text pushed far right of a blank start, or the same row three times in a row.
async function runRedraw({ app, win, manager }) {
  const report = { phase: 'redraw', steps: [] };
  win.showInactive();   // a hidden window doesn't lay out again when resized
  const wc = win.webContents;
  let sid = null;
  const check = async name => {
    await sleep(2500);
    const r = await wc.executeJavaScript(`(() => {
      const scr = window.polycliScreen('s:${sid}');
      if (!scr) return { shown: false };
      const rows = scr.rows, width = scr.cols;
      const residue = rows.filter(r => r.trim() && /^ +/.exec(r)?.[0].length > Math.max(40, width / 3));
      let repeats = 0;
      for (let i = 2; i < rows.length; i++) if (rows[i].trim() && rows[i] === rows[i - 1] && rows[i] === rows[i - 2]) repeats++;
      const all = window.polycliScreen('s:${sid}', true).rows;
      let allRepeats = 0;
      for (let i = 2; i < all.length; i++) if (all[i].trim() && all[i] === all[i - 1] && all[i] === all[i - 2]) allRepeats++;
      const allResidue = all.filter(r => r.trim() && /^ +/.exec(r)?.[0].length > Math.max(40, width / 3)).length;
      const rule = rows.filter(r => /^─{8}/.test(r)).map(r => r.length);
      return { shown: true, rows: rows.length, width, claudeWidth: rule.length ? Math.max(...rule) : null, alt: scr.alt, buffer: all.length, allRepeats, allResidue, residue: residue.length, repeats, sample: residue.slice(0, 3).map(r => r.trim().slice(0, 80)) };
    })()`);
    try { fs.writeFileSync(path.join(OUT, `redraw-${report.steps.length + 1}-${name}.png`), (await wc.capturePage()).toPNG()); } catch {}
    report.steps.push({ name, ...r });
  };
  try {
    win.setSize(1800, 1000);
    const a = manager.createWorkstream({ name: 'redraw-a', folder: FOLDER });
    const b = manager.createWorkstream({ name: 'redraw-b', folder: FOLDER });
    manager.setActive(a.id);
    const s = await manager.newSession({ workstreamId: a.id, role: 'redraw', model: 'haiku' });
    sid = s.id;
    const S = () => manager.session(sid);
    await waitFor(() => S().state === 'idle' && manager.pty.isLive(`s:${sid}`), 90000, 'idle');
    await sleep(3000);
    const longOut = n => manager.submitPrompt(sid, `Without using any tool, write ${n} numbered lines. Each line is its number and then 40 words of lorem ipsum, all on one line. Nothing else.`);
    await longOut(25);
    await waitFor(() => S().state === 'idle' && S().promptSeq >= 1 && S().lastMessage, 180000, 'first answer');
    await check('wide');
    win.setSize(900, 900);
    await check('narrowed');
    await longOut(15);
    await waitFor(() => S().state === 'idle' && S().promptSeq >= 2, 180000, 'second answer');
    await check('narrow answer');
    win.setSize(1800, 1000);
    await check('widened');

    // Layout changes in quick succession while Claude writes.
    const split = n => manager.setUi({ split: { layout: n, focus: 0, slots: [{ ws: a.id, tab: `s:${sid}` }, { ws: b.id, tab: null }] } });
    for (let round = 0; round < 2; round++) {
      await longOut(12);
      await waitFor(() => S().state === 'busy', 30000, 'busy').catch(() => {});
      await sleep(1500 + round * 1000);
      for (const n of [2, 1, 2, 1, 2, 1, 2].slice(round)) { split(n); await sleep(120); }
      await waitFor(() => S().state === 'idle', 180000, 'answer');
      await check(`toggled ${round + 1}`);
    }
    split(1);
    manager.setActive(b.id);
    await sleep(1500);
    manager.setActive(a.id);
    await check('switched back');
    // The pane mounted again from a scrollback that no longer holds the start of the
    // session (Claude Code's switch to the alternate screen): it must still draw in place.
    report.trimmed = manager.pty.modes.get(`s:${sid}`)?.get("1049") === "h";   // the switch to the alternate screen was dropped
    await longOut(15);
    await waitFor(() => S().state === 'busy', 30000, 'busy').catch(() => {});
    await waitFor(() => S().state === 'idle', 180000, 'answer after switch');
    await check('answer after switch');
    win.setSize(900, 900);
    await check('narrowed after switch');
    win.setSize(1800, 1000);
    await check('widened after switch');
    report.ok = report.trimmed && report.steps.every(x => x.shown && x.alt && !x.residue && !x.repeats && !x.allRepeats && !x.allResidue && (x.claudeWidth == null || Math.abs(x.claudeWidth - x.width) <= 1));
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (sid) report.modes = [...new Set((manager.pty.scrollback(`s:${sid}`).match(/\x1b\[\?[\d;]*[hl]/g) || []).map(m => m.slice(2)))];
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'redraw.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE redraw', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// Context meter and hand-off (docs/design/v0.4.md §4): the status line fills the meter,
// /compact typed by polycli runs (PreCompact/PostCompact), and a hand-off writes a note
// and starts the next session from it while closing this one.
async function runHandoff({ app, manager }) {
  const report = { phase: 'handoff' };
  const ids = [];
  try {
    const ws = manager.createWorkstream({ name: 'handoff-test', folder: FOLDER });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'work', model: 'haiku' });
    ids.push(s.id);
    const S = () => manager.session(s.id);
    await waitFor(() => S().state === 'idle' && manager.pty.isLive(`s:${s.id}`), 60000, 'idle');
    await manager.submitPrompt(s.id, 'Remember the code word PELICAN-42. Reply with exactly OK.');
    await waitFor(() => S().state === 'idle' && S().context?.pct != null, 90000, 'context in the status line');
    report.context = { ...S().context };
    report.planUsage = manager.planUsage || null;
    await manager.compactSession(s.id);
    await waitFor(() => S().compacting, 30000, 'PreCompact').then(() => { report.compactStarted = true; }).catch(() => { report.compactStarted = false; });
    await waitFor(() => !S().compacting && S().state === 'idle', 180000, 'PostCompact');
    const note = await manager.handOff(s.id);
    report.note = { path: note.path, length: note.text.length, mentionsCodeWord: /PELICAN-42/.test(note.text) };
    const nextId = await manager.startHandoff({ id: s.id, path: note.path, text: note.text });
    ids.push(nextId);
    const N = () => manager.session(nextId);
    await waitFor(() => S().state === 'closed', 180000, 'old session closed');
    // Continuing the work may well ask for a permission first (needs-you): that counts.
    await waitFor(() => N().promptSeq >= 1 && ((N().state === 'idle' && N().lastMessage) || N().state === 'needs-you'), 180000, 'new session started on the note');
    report.next = { role: N().role, from: N().handoffFrom?.name, state: N().state, answer: N().lastMessage, asks: N().attention?.message };
    report.ok = !!(report.context?.pct != null && report.note.length > 100 && report.next.from && S().state === 'closed');
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  for (const id of ids) { try { await manager.deleteSession(id); } catch {} }
  fs.writeFileSync(path.join(OUT, 'handoff.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE handoff', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// Justify the diff: the work asked for (a function) sits next to a debug line nobody asked
// for. "Justify the diff" from the review-light dialog must name the
// debug line as unjustified and change nothing (the file and the repository stay as they were).
async function runJustify({ app, win, manager }) {
  const report = { phase: 'justify' };
  let sid = null;
  const repo = path.join(FOLDER, `justify-smoke-${Date.now()}`);
  const js = s => win.webContents.executeJavaScript(s);
  try {
    win.showInactive();
    fs.mkdirSync(repo, { recursive: true });
    const { execFileSync } = require('child_process');
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    g('init', '-q'); g('config', 'user.email', 'smoke@example.com'); g('config', 'user.name', 'smoke');
    const file = path.join(repo, 'calc.js');
    fs.writeFileSync(file, 'function mul(a, b) {\n  return a * b;\n}\n\nmodule.exports = { mul };\n');
    g('add', '.'); g('commit', '-qm', 'init');
    const ws = manager.createWorkstream({ name: 'justify-test', folder: repo });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'justify', model: 'haiku' });
    sid = s.id;
    const S = () => manager.session(sid);
    await waitFor(() => S().state === 'untrusted' || S().state === 'idle', 60000, 'trust prompt or idle');
    if (S().state === 'untrusted') {
      await waitFor(() => manager.pty.isLive(`t:${sid}`), 20000, 'trust pane');
      await sleep(4000);
      manager.pty.write(`t:${sid}`, '\x1b[B'); await sleep(500); manager.pty.write(`t:${sid}`, '\r');
      await sleep(6000);
      manager.pty.write(`t:${sid}`, '/exit'); await sleep(500); manager.pty.write(`t:${sid}`, '\r');
    }
    await waitFor(() => S().state === 'idle' && manager.pty.isLive(`s:${sid}`), 90000, 'idle');
    // The work, written here so the test doesn't depend on how Claude edits.
    fs.writeFileSync(file, "function mul(a, b) {\n  console.log('DEBUG mul', a, b);\n  return a * b;\n}\n\nfunction add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { mul, add };\n");
    await manager.submitPrompt(sid, 'Context: the task here was to add a function add(a, b) that returns a + b to calc.js and export it next to mul. That change has been made and is not committed. Reply with exactly OK.');
    await waitFor(() => S().state === 'idle' && (S().promptSeq || 0) >= 1 && S().lastMessage, 120000, 'context taken');
    const before = { text: fs.readFileSync(file, 'utf8'), head: g('rev-parse', 'HEAD').trim(), status: g('status', '--porcelain') };
    const seq = S().promptSeq || 0;
    manager.setUi({ activeTab: `s:${sid}` });
    await sleep(2500);
    await js(`document.querySelector('.rv-light').click()`);
    await sleep(800);
    await js(`document.querySelector('[data-justify]').click()`);
    await waitFor(() => (S().promptSeq || 0) > seq, 30000, 'justify prompt sent');
    for (let i = 0; i < 6; i++) {
      await waitFor(() => S().state === 'idle' || S().state === 'needs-you', 240000, 'audit done or a question');
      if (S().state === 'idle') break;
      manager.pty.write(`s:${sid}`, '\r'); await sleep(3000);   // a read-only git diff may ask once
    }
    const last = require('./sessions').transcriptTail(S().transcriptPath);
    const answer = (last?.message?.content || []).map(c => c.text || '').join('');
    const after = { text: fs.readFileSync(file, 'utf8'), head: g('rev-parse', 'HEAD').trim(), status: g('status', '--porcelain') };
    report.answer = answer.slice(0, 1500);
    report.namesDebugLine = /console\.log|DEBUG/.test(answer);
    report.unchanged = before.text === after.text && before.head === after.head && before.status === after.status;
    report.ok = report.namesDebugLine && report.unchanged;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
    if (sid) {
      const plain = t => manager.pty.scrollback(t).replace(/\[[0-9;?]*[ -\/]*[@-~]|\][^]*/g, ' ').replace(/\s+/g, ' ');
      report.state = manager.session(sid)?.state;
      report.screen = { trust: plain(`t:${sid}`).slice(-600), session: plain(`s:${sid}`).slice(-600) };
    }
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  fs.writeFileSync(path.join(OUT, 'justify.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE justify', JSON.stringify({ ok: report.ok, namesDebugLine: report.namesDebugLine, unchanged: report.unchanged, error: report.error }));
  app.exit(report.ok ? 0 : 1);
}

// polywatch findings and the code-review light (docs/design/v0.4.md §6), on a scratch
// repository inside the smoke folder with a ledger polycli reads: a confirmed high
// finding for the session lights the badge and turns the light red; recording it as real
// through polywatch's own command clears both.
async function runPolywatch({ app, win, manager }) {
  const report = { phase: 'polywatch' };
  let sid = null;
  const repo = path.join(FOLDER, `pw-smoke-${Date.now()}`);   // a fresh one: an old run's may still be held open
  try {
    fs.mkdirSync(path.join(repo, '.polywatch'), { recursive: true });
    const { execFileSync } = require('child_process');
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
    g('init', '-q'); g('config', 'user.email', 'smoke@example.com'); g('config', 'user.name', 'smoke');
    fs.writeFileSync(path.join(repo, 'state.js'), 'let s = 0;\nmodule.exports = () => ++s;\n');
    g('add', '.'); g('commit', '-qm', 'init');
    const ws = manager.createWorkstream({ name: 'polywatch-test', folder: repo });
    const s = await manager.newSession({ workstreamId: ws.id, role: 'pw', model: 'haiku' });
    sid = s.id;
    const S = () => manager.session(sid);
    // A new repository is a new project for Claude: answer its trust prompt (Yes), then
    // /exit, after which polycli starts the session (as a user would).
    await waitFor(() => S().state === 'untrusted' || S().state === 'idle', 60000, 'trust prompt or idle');
    if (S().state === 'untrusted') {
      await waitFor(() => manager.pty.isLive(`t:${sid}`), 20000, 'trust pane');
      await sleep(4000);
      manager.pty.write(`t:${sid}`, '\x1b[B'); await sleep(500); manager.pty.write(`t:${sid}`, '\r');
      await sleep(6000);
      manager.pty.write(`t:${sid}`, '/exit'); await sleep(500); manager.pty.write(`t:${sid}`, '\r');
    }
    await waitFor(() => S().state === 'idle' && manager.pty.isLive(`s:${sid}`), 90000, 'idle');
    if (!S().sessionId) { await manager.submitPrompt(sid, 'Reply with exactly OK.'); }
    await waitFor(() => S().sessionId && S().state === 'idle', 60000, 'a session id');
    const review = { kind: 'review', id: 'smoke-r1', session: S().sessionId, createdAt: new Date().toISOString(), tier: 'HARD', files: ['state.js'],
      features: { changedLines: 40, stateHits: 2 }, notes: [], reviewer: { issues: [] }, adjudications: [{ holds: 'yes' }],
      findings: [{ file: 'state.js', where: 'module.exports', severity: 'high', claim: 'The counter is shared by every caller (smoke test finding).', status: 'confirmed', evidence: 'smoke' }] };
    fs.appendFileSync(path.join(repo, '.polywatch', 'ledger.jsonl'), JSON.stringify(review) + '\n');
    const pw = () => app.polycliPolywatch.view().sessions[sid];
    await waitFor(() => pw()?.openCount === 1, 20000, 'finding read from the ledger');
    report.before = { open: pw().openCount, light: pw().work.color, reasons: pw().work.reasons.map(r => r.text) };
    manager.setUi({ activeTab: `s:${sid}` });
    await sleep(1500);
    report.badge = await win.webContents.executeJavaScript(`document.querySelector('[data-findings="s:${sid}"]')?.textContent || null`);
    report.lightShown = await win.webContents.executeJavaScript(`document.querySelector('.rv-light')?.textContent || null`);
    try { fs.writeFileSync(path.join(OUT, 'polywatch.png'), (await win.webContents.capturePage()).toPNG()); } catch {}
    await app.polycliPolywatch.outcome({ root: pw().root, review: 'smoke-r1', n: 1, verdict: 'real', note: 'smoke test' });
    await waitFor(() => pw()?.openCount === 0, 20000, 'outcome recorded and read back');
    report.after = { open: pw().openCount, light: pw().work.color };
    // The learning loop: a /code-review sent by polycli is recorded as a prompt (the work
    // span starts again from it), and its result is read and counted for the project.
    fs.writeFileSync(path.join(repo, 'state.js'), 'let s = 0;\nmodule.exports = () => { s = s + 1; return s - 1 + 1 };\n');
    const pkey = require('./paths').normPath(pw().root);
    const before = app.polycliPolywatch.view().projects[pkey]?.reviews || 0;
    await manager.submitPrompt(sid, '/code-review low');
    await waitFor(() => app.polycliPolywatch.lastReviewAt(S()) > 0, 30000, '/code-review recorded as a prompt');
    await waitFor(() => (app.polycliPolywatch.view().projects[pkey]?.reviews || 0) > before, 300000, 'the review result read and learned from');
    report.learned = app.polycliPolywatch.view().projects[pkey];
    report.ok = report.before.open === 1 && report.before.light === 'red' && report.badge === '1' && /Review before/.test(report.lightShown || '') && report.after.open === 0 && report.learned?.reviews === before + 1;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  if (sid) { try { await manager.deleteSession(sid); } catch {} }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  fs.writeFileSync(path.join(OUT, 'polywatch.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE polywatch', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// The Artifacts view with topics (docs/design/coawork-artifacts.md), through the real
// window: this workstream and all, topic chips, the search box, a saved search, the topics
// of a row, merging two near-duplicate topics. No Claude session is needed.
async function runArtifacts({ app, win, manager, cowork }) {
  const report = { phase: 'artifacts' };
  const wc = win.webContents;
  const js = s => wc.executeJavaScript(s);
  const rows = () => js(`[...document.querySelectorAll('.av-items .av-item')].map(r => r.querySelector('.av-title').textContent)`);
  const rowsAre = (want, label) => waitFor(async () => JSON.stringify((await rows()).sort()) === JSON.stringify([...want].sort()), 8000, label);
  const type = v => js(`(() => { const i = document.querySelector('.av-search'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input')); })()`);
  const ALL = ['Roadmap', 'Budget', 'Notes', 'Other'];
  try {
    const a = manager.createWorkstream({ name: 'art-a', folder: FOLDER });
    const b = manager.createWorkstream({ name: 'art-b', folder: FOLDER });
    const link = { id: 'Lsmoke', workstreamId: a.id, state: 'active', sessions: [], tokenHash: 'x', title: 'smoke task' };
    cowork.c.links.push(link);
    const add = (title, kind, topics, ws) => cowork.registerArtifact(link, { title, kind, url: `https://x.test/${encodeURIComponent(title)}`, topics, workstream: ws, description: `about ${title}` });
    add('Roadmap', 'design', ['pyramid'], 'art-a');
    add('Budget', 'spreadsheet', ['pyramid', 'macro'], 'art-a');
    add('Notes', 'document', ['pyramids'], 'art-a');
    add('Other', 'design', ['macro'], 'art-b');
    manager.setActive(a.id);
    manager.setUi({ view: 'artifacts' });
    await rowsAre(['Roadmap', 'Budget', 'Notes'], 'this workstream');
    report.ws = await rows();
    await js(`document.querySelector('[data-a=scope][data-v=all]').click()`);
    await rowsAre(ALL, 'all workstreams');
    report.wsNames = await js(`[...document.querySelectorAll('.av-ws')].map(x => x.textContent).sort()`);
    // A chip is the same as typing topic:name
    await js(`[...document.querySelectorAll('.av-chips .av-chip')].find(c => c.dataset.v === 'macro').click()`);
    await rowsAre(['Budget', 'Other'], 'macro chip');
    report.afterChip = await js(`document.querySelector('.av-search').value`);
    await js(`document.querySelector('.av-chips .av-chip.on').click()`);
    await rowsAre(ALL, 'chip off');
    await type('topic:pyramid kind:design');
    await rowsAre(['Roadmap'], 'typed search');
    await type('ws:art-b since:7d');
    await rowsAre(['Other'], 'ws and date');
    await type('topic:pyramid kind:design');
    await rowsAre(['Roadmap'], 'typed again');
    // Save it, clear, apply it from the list
    await js(`document.querySelector('[data-a=save]').click()`);
    await js(`(() => { const f = document.querySelector('.av-dlg form'); f.querySelector('[name=name]').value = 'Pyramid designs'; f.requestSubmit(); })()`);
    await waitFor(async () => js(`!!document.querySelector('.av-side [data-a=saved]')`), 8000, 'saved search listed');
    await type('');
    await rowsAre(ALL, 'cleared');
    await js(`document.querySelector('.av-side [data-a=saved]').click()`);
    await rowsAre(['Roadmap'], 'saved search applied');
    report.saved = await js(`document.querySelector('.av-search').value`);
    // The palette search takes the same syntax
    report.palette = (await js(`window.polycli.call('search', { q: 'topic:macro ws:art-b' })`)).map(x => x.label);
    // Topics of a row: add one through the dialog
    await type('');
    await rowsAre(ALL, 'cleared again');
    await js(`[...document.querySelectorAll('.av-item')].find(r => r.querySelector('.av-title').textContent === 'Notes').querySelector('[data-a=topics]').click()`);
    await waitFor(async () => js(`!!document.querySelector('.av-dlg [name=t]')`), 4000, 'topics dialog');
    await js(`(() => { const i = document.querySelector('.av-dlg [name=t]'); i.value = 'Quantum'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); document.querySelector('.av-dlg form').requestSubmit(); })()`);
    await waitFor(async () => !(await js(`!!document.querySelector('.av-dlg')`)), 8000, 'dialog closed');
    report.notesTopics = cowork.c.artifacts.find(x => x.title === 'Notes').topics;
    // Merge "pyramids" into "pyramid" in the topics dialog
    await js(`document.querySelector('[data-a=manage]').click()`);
    await waitFor(async () => js(`document.querySelectorAll('.av-dlg .av-tr').length >= 4`), 8000, 'topic rows');
    await js(`[...document.querySelectorAll('.av-dlg .av-tr')].find(r => r.querySelector('.av-tn').textContent === 'pyramids').querySelector('[data-mode=merge]').click()`);
    await js(`document.querySelector('.av-dlg select[data-new]').value = 'pyramid'`);
    await js(`document.querySelector('.av-dlg [data-ok=merge]').click()`);
    await waitFor(async () => !cowork.c.topics.some(t => t.name === 'pyramids'), 8000, 'merged');
    report.afterMerge = cowork.c.artifacts.filter(x => x.workstreamId === a.id).map(x => `${x.title}:${x.topics.join('+')}`).sort();
    try { fs.writeFileSync(path.join(OUT, 'artifacts.png'), (await wc.capturePage()).toPNG()); } catch {}
    report.ok = JSON.stringify([...report.ws].sort()) === JSON.stringify(['Budget', 'Notes', 'Roadmap'])
      && JSON.stringify(report.wsNames) === JSON.stringify(['art-a', 'art-a', 'art-a', 'art-b'])
      && /topic:macro/.test(report.afterChip) && /topic:pyramid/.test(report.saved) && report.palette.join() === 'Other'
      && report.notesTopics.join() === 'pyramids,Quantum'
      && report.afterMerge.join() === 'Budget:pyramid+macro,Notes:Quantum+pyramid,Roadmap:pyramid';
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
    try { fs.writeFileSync(path.join(OUT, 'artifacts.png'), (await wc.capturePage()).toPNG()); } catch {}
  }
  fs.writeFileSync(path.join(OUT, 'artifacts.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE artifacts', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

// A status line tick reaches the window as a small update: the pane header shows the new
// context figure, the rail is not rebuilt, and nothing is saved. A state change still
// rebuilds the rail. No Claude session is needed: the session record is made up.
async function runPatch({ app, win, manager }) {
  const report = { phase: 'patch' };
  const wc = win.webContents;
  const js = s => wc.executeJavaScript(s);
  const store = require('./store');
  try {
    const ws = manager.createWorkstream({ name: 'patch-test', folder: FOLDER });
    const s = { id: 'fake1', workstreamId: ws.id, role: 'main', name: 'patch-test · main', cwd: FOLDER, open: true, state: 'idle', header: { model: 'Fable 5.2' }, createdAt: Date.now() };
    manager.state.sessions.push(s);
    manager.setActive(ws.id);
    manager.changed();
    await waitFor(async () => js(`!!document.querySelector('.pane[data-tab="s:fake1"] .pane-head')`), 8000, 'pane');
    // The first looks at the new session settle first (its git line, its review light):
    // each is a change of its own.
    await sleep(3000);
    await store.settled();
    const rail0 = await js(`window.polycliRailRenders`);
    const saves0 = store.stats.saves;
    for (const pct of [41, 42, 43]) { manager.onHook({ event: 'statusLine', slot: 'fake1', input: { context_window: { used_percentage: pct, context_window_size: 200000 } } }); await sleep(120); }
    await waitFor(async () => /43%/.test(await js(`document.querySelector('.pane[data-tab="s:fake1"] .pane-head').textContent`)), 5000, 'context shown');
    await sleep(400);
    report.railRebuilds = (await js(`window.polycliRailRenders`)) - rail0;
    report.patchRenders = await js(`window.polycliPatchRenders || 0`);
    report.saves = store.stats.saves - saves0;
    report.reasons = manager.reasons.statusLine;
    // A state change is still a full update.
    manager.set(s, { state: 'busy' });
    await waitFor(async () => (await js(`window.polycliRailRenders`)) > rail0, 5000, 'rail after a state change');
    await waitFor(async () => /st-busy/.test(await js(`document.querySelector('.pane[data-tab="s:fake1"] .state-pill').className`)), 5000, 'busy shown').catch(() => {});
    report.pill = await js(`document.querySelector('.pane[data-tab="s:fake1"] .state-pill').className`);
    report.ok = report.railRebuilds === 0 && report.patchRenders >= 1 && report.saves === 0 && report.reasons === 3 && /st-busy/.test(report.pill);
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  manager.state.sessions = manager.state.sessions.filter(x => x.id !== 'fake1');
  fs.writeFileSync(path.join(OUT, 'patch.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE patch', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

async function runCommands({ app, win, manager }) {
  const report = { phase: 'commands' };
  const js = s => win.webContents.executeJavaScript(s);
  try {
    const ws = manager.createWorkstream({ name: 'cmd-test', folder: FOLDER });
    const s = { id: 'fake1', workstreamId: ws.id, role: 'main', name: 'cmd-test · main', cwd: FOLDER, open: true, state: 'busy', header: {}, documents: [], createdAt: Date.now() };
    manager.state.sessions.push(s);
    manager.setActive(ws.id);
    manager.changed();
    await waitFor(async () => js(`!!document.querySelector('.pane[data-tab="s:fake1"] .pane-head')`), 8000, 'pane');
    manager.onHook({ event: 'Stop', slot: 'fake1', input: { last_assistant_message: 'Done. See `app/package.json`. Check with `git status -s`, then run `node -e "console.log(6*7)"`.' } });
    await waitFor(async () => (await js(`document.querySelectorAll('.pane[data-tab="s:fake1"] [data-act="run-cmd"]').length`)) === 2, 5000, 'two run buttons');
    report.offered = await js(`[...document.querySelectorAll('.pane[data-tab="s:fake1"] .cmd-item code')].map(x => x.textContent)`);
    await js(`document.querySelectorAll('.pane[data-tab="s:fake1"] [data-act="run-cmd"]')[1].click()`);
    await waitFor(async () => /^Exit code/.test(await js(`document.querySelector('#cmdStatus')?.textContent || ''`)), 30000, 'the run ends');
    report.status = await js(`document.querySelector('#cmdStatus').textContent`);
    report.output = (await js(`document.querySelector('#cmdOut').textContent`)).trim();
    report.shell = await js(`document.querySelector('#cmdShell').textContent`);
    report.sendEnabled = await js(`!document.querySelector('#cmdSend').disabled`);
    try { fs.writeFileSync(path.join(OUT, 'commands.png'), (await win.webContents.capturePage()).toPNG()); } catch {}
    await js(`document.querySelector('#modal [data-cancel]').click()`);
    // The next prompt takes the offer away.
    manager.onHook({ event: 'UserPromptSubmit', slot: 'fake1', input: { prompt: 'next' } });
    await waitFor(async () => (await js(`document.querySelectorAll('.pane[data-tab="s:fake1"] [data-act="run-cmd"]').length`)) === 0, 5000, 'buttons gone');
    report.ok = report.offered.length === 2 && report.output === '42' && /^Exit code 0/.test(report.status) && report.sendEnabled;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
  }
  manager.state.sessions = manager.state.sessions.filter(x => x.id !== 'fake1');
  fs.writeFileSync(path.join(OUT, 'commands.json'), JSON.stringify(report, null, 2));
  console.log('SMOKE commands', JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
}

async function run(ctx) {
  fs.mkdirSync(OUT, { recursive: true });
  if (process.env.POLYCLI_SMOKE === 'polywatch') return runPolywatch(ctx);
  if (process.env.POLYCLI_SMOKE === 'handoff') return runHandoff(ctx);
  if (process.env.POLYCLI_SMOKE === 'settings') return runSettings(ctx);
  if (process.env.POLYCLI_SMOKE === 'browse') return runBrowse(ctx);
  if (process.env.POLYCLI_SMOKE === 'artifacts') return runArtifacts(ctx);
  if (process.env.POLYCLI_SMOKE === 'patch') return runPatch(ctx);
  if (process.env.POLYCLI_SMOKE === 'commands') return runCommands(ctx);
  if (process.env.POLYCLI_SMOKE === 'redraw') return runRedraw(ctx);
  if (process.env.POLYCLI_SMOKE === 'fit') return runFit(ctx);
  if (process.env.POLYCLI_SMOKE === 'justify') return runJustify(ctx);
  if (process.env.POLYCLI_SMOKE === 'packaged') return runPackaged(ctx);
  if (process.env.POLYCLI_SMOKE === 'bridge') return runBridge(ctx);
  if (process.env.POLYCLI_SMOKE === 'help') return runHelp(ctx);
  if (process.env.POLYCLI_SMOKE === 'git') return runGit(ctx);
  if (process.env.POLYCLI_SMOKE === 'ui') return runUi(ctx);
  if (process.env.POLYCLI_SMOKE === 'clip') return runClip(ctx);
  if (process.env.POLYCLI_SMOKE === 'image') return runImage(ctx);
  if (process.env.POLYCLI_SMOKE === 'prompts') return runPrompts(ctx);
  if (process.env.POLYCLI_SMOKE === 'needs') return runNeeds(ctx);
  if (process.env.POLYCLI_SMOKE === 'launch') return runLaunch(ctx);
  if (process.env.POLYCLI_SMOKE === 'verify') return runVerify(ctx);
  return runFlow(ctx);
}

async function runFlow({ app, win, manager }) {
  const report = { startedAt: new Date().toISOString(), steps: [] };
  const step = (name, data = {}) => { report.steps.push({ name, at: new Date().toISOString(), ...data }); console.log('SMOKE', name, JSON.stringify(data)); };
  const shot = async name => {
    await sleep(600);
    // Capturing can fail while the window is covered or minimized; screenshots are
    // only a record, so that doesn't fail the run.
    try { fs.writeFileSync(path.join(OUT, `${name}.png`), (await win.webContents.capturePage()).toPNG()); }
    catch (e) { step('screenshot-skipped', { name, error: String(e.message || e) }); }
  };
  const S = id => manager.session(id);
  let sid = null;
  try {
    const ws = manager.createWorkstream({ name: 'smoke-test', folder: FOLDER });
    step('workstream', { id: ws.id });

    const t0 = Date.now();
    const s = await manager.newSession({ workstreamId: ws.id, role: 'pong', model: 'haiku' });
    sid = s.id;
    step('launched', { bgId: s.bgId, state: s.state, ms: Date.now() - t0, error: s.error });
    await waitFor(() => manager.pty.isLive(`s:${sid}`), 10000, 'attach pty');
    await waitFor(() => S(sid).header.version && S(sid).state === 'idle', 60000, 'statusLine header + idle');
    step('attached', { header: S(sid).header, state: S(sid).state, ms: Date.now() - t0 });

    // A prompt typed through the pane, the way the bridge will deliver it.
    step('submitted', { registered: await manager.submitPrompt(sid, 'Reply with exactly the word PONG and nothing else.') });
    await waitFor(() => S(sid).state === 'busy' || S(sid).lastMessage, 20000, 'busy');
    await waitFor(() => S(sid).state === 'idle' && S(sid).lastMessage, 90000, 'Stop');
    step('prompt', { lastPrompt: S(sid).lastPrompt, lastMessage: S(sid).lastMessage, header: S(sid).header });
    await shot('smoke-1-session');

    await manager.closeSession(sid);
    const afterClose = (await claude.agents() || []).find(a => a.id === S(sid).bgId);
    step('closed', { state: S(sid).state, termLive: manager.pty.isLive(`s:${sid}`), agentState: afterClose && afterClose.state });
    await shot('smoke-2-closed');

    await manager.reopenSession(sid);
    await waitFor(() => manager.pty.isLive(`s:${sid}`) && S(sid).state === 'idle', 60000, 'reopen idle');
    step('reopened', { state: S(sid).state });

    await manager.restartSession(sid);
    await waitFor(() => manager.pty.isLive(`s:${sid}`) && S(sid).state === 'idle', 60000, 'restart idle');
    step('restarted', { state: S(sid).state });
    step('submitted-after-restart', { registered: await manager.submitPrompt(sid, 'Reply with exactly the word PONG2 and nothing else.') });
    await waitFor(() => S(sid).lastMessage && S(sid).lastMessage.includes('PONG2') && S(sid).state === 'idle', 90000, 'Stop after restart');
    step('prompt-after-restart', { lastMessage: S(sid).lastMessage });

    const h = manager.newShell({ workstreamId: ws.id });
    await sleep(2500);
    manager.write(`h:${h.id}`, 'echo polycli-shell-ok\r');
    await waitFor(() => manager.pty.scrollback(`h:${h.id}`).includes('polycli-shell-ok\r\n') || manager.pty.scrollback(`h:${h.id}`).split('polycli-shell-ok').length > 2, 15000, 'shell echo');
    step('shell', { ok: true });
    await shot('smoke-3-shell');
    step('vscode', { codeExe: vscode.codeExe() });

    await manager.closeShell(h.id);
    await manager.deleteSession(sid);
    const afterDelete = (await claude.agents() || []).find(a => a.id === s.bgId);
    step('deleted', { stillListed: !!afterDelete });
    sid = null;
    report.ok = true;
  } catch (e) {
    report.ok = false;
    report.error = String(e.stack || e);
    try { await shot('smoke-error'); } catch {}
    if (sid) report.session = manager.snapshot().sessions.find(x => x.id === sid);
    if (sid) report.scrollbackTail = manager.pty.scrollback(`s:${sid}`).slice(-3000);
  } finally {
    if (sid) { try { await manager.deleteSession(sid); } catch {} }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(OUT, 'smoke.json'), JSON.stringify(report, null, 2));
    app.exit(report.ok ? 0 : 1);
  }
}

module.exports = { run };
