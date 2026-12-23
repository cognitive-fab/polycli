'use strict';
// The Artifacts view of a workstream: one list of what its Cowork tasks reported
// (polycli_add_artifact) and what its Claude sessions made: pages published with Claude
// Code's Artifact tool (claude.ai links) and documents they wrote (Markdown, HTML, PDF…).
//
// Sessions report through the PostToolUse hook as they work (sessions.js keeps
// `links` and `documents` on each session); their transcripts are also read, so what a
// session made before polycli watched it shows up too.
//
// The renderer only ever names an item by its id: links, paths and files are looked up
// here again, so a page can't make polycli open or serve something that isn't listed.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readNewLines } = require('./jsonl');
const { paths } = require('./paths');
const search = require('./artifactsearch');

const DOC_EXT = /\.(md|markdown|html?|pdf|docx?|pptx?|xlsx?|csv|txt|svg|png|jpe?g|gif|webp)$/i;
const CLAUDE_ARTIFACT = /^https:\/\/claude\.ai\/(code\/)?artifact\/[\w-]+$/;
const MAX_ITEMS = 500;
const TMP = require('os').tmpdir();

// Shown inside polycli (the protocol below); anything else is offered in its folder.
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.pdf': 'application/pdf',
  '.md': 'text/plain; charset=utf-8', '.markdown': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8',
};
// Like the docs viewer: a page runs its own scripts and styles, but reaches nothing
// outside the files beside it (no network, no frames, no forms).
const VIEW_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; media-src 'self'";

const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const fileKey = p => path.resolve(p).toLowerCase();

// From a PostToolUse hook or a transcript: the claude.ai page an Artifact publish made.
// tool_response is the tool's result object ({ url, title, path, icon, … }); older
// Claude Code versions may give the text instead ("Published <path> at <url> …").
function publishedArtifact(toolName, response) {
  if (toolName !== 'Artifact' || !response) return null;
  if (typeof response === 'object' && !Array.isArray(response)) {
    if (typeof response.url !== 'string' || !CLAUDE_ARTIFACT.test(response.url)) return null;
    return { url: response.url, title: str(response.title, 200), path: str(response.path, 1000), icon: str(response.icon, 40) };
  }
  const text = Array.isArray(response) ? response.map(c => (typeof c === 'string' ? c : c?.text || '')).join('\n') : String(response);
  const m = /^Published (.+?) at (https:\/\/claude\.ai\/(?:code\/)?artifact\/[\w-]+)/m.exec(text);
  return m ? { url: m[2], title: null, path: m[1], icon: null } : null;
}
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

class Artifacts {
  constructor(manager, cowork) {
    this.manager = manager;
    this.cowork = cowork;
    this.scans = new Map();   // transcript path → { offset, links: Map(url → item), docs: Map(key → item) }
    this.loadScans();
  }

  // What the transcripts held at the last look is kept on disk (plan-after-review 2.3):
  // the first list after a start reads only what they gained since, not all of them
  // (666 MB took 3.5 s). An entry is trusted only for the same file (its creation time).
  scansFile() { return path.join(paths.data, 'artifact-scans.json'); }
  loadScans() {
    let j;
    try { j = JSON.parse(fs.readFileSync(this.scansFile(), 'utf8')); } catch { return; }
    if (j?.v !== 1 || !j.files || typeof j.files !== 'object') return;
    for (const [file, e] of Object.entries(j.files)) {
      if (!e || !Number.isFinite(e.offset) || !Array.isArray(e.links) || !Array.isArray(e.docs)) continue;
      this.scans.set(file, { offset: e.offset, born: e.born, unchecked: true, links: new Map(e.links.filter(x => x && typeof x.url === 'string').map(x => [x.url, x])), docs: new Map(e.docs.filter(x => x && typeof x.path === 'string').map(x => [fileKey(x.path), x])) });
    }
  }
  saveScansSoon() {
    if (this.scanTimer) return;
    this.scanTimer = setTimeout(() => { this.scanTimer = null; this.saveScans(); }, 2000);
    this.scanTimer.unref?.();
  }
  saveScans() {
    clearTimeout(this.scanTimer);
    this.scanTimer = null;
    // Only the transcripts of sessions polycli still lists.
    const known = new Set(this.manager.state.sessions.map(x => x.transcriptPath).filter(Boolean));
    const files = {};
    for (const [file, e] of this.scans) if (known.has(file)) files[file] = { offset: e.offset, born: e.born, links: [...e.links.values()], docs: [...e.docs.values()] };
    try {
      const tmp = this.scansFile() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, files }));
      fs.renameSync(tmp, this.scansFile());
    } catch {}
  }

  // Everything for one workstream, newest first. `rescan` reads what the transcripts
  // gained since the last look.
  async list(wsId, { rescan = false } = {}) {
    const ws = this.manager.ws(wsId);
    const sessions = this.manager.state.sessions.filter(s => s.workstreamId === ws.id);
    if (rescan) for (const s of sessions) if (s.transcriptPath) await this.scan(s.transcriptPath).catch(() => {});
    const byUrl = new Map(), byPath = new Map();
    const add = it => {
      const k = it.url || fileKey(it.path);
      const map = it.url ? byUrl : byPath;
      const old = map.get(k);
      if (old) {
        if ((it.at || 0) > (old.at || 0)) old.at = it.at;
        old.title = old.title || it.title;
        old.path = old.path || it.path;
        old.description = old.description || it.description;
        if (it.source === 'session') old.fromSession = true;
        return;
      }
      map.set(k, { ...it, fromSession: it.source === 'session' });
    };
    // What Cowork filed, and what the user gave topics to (registered without a task).
    for (const a of this.cowork.c.artifacts.filter(x => x.workstreamId === ws.id)) {
      const link = this.cowork.c.links.find(l => l.id === a.linkId);
      add({ source: a.linkId ? 'cowork' : 'session', from: link?.title || (a.linkId ? 'Cowork task' : 'You'), title: a.title, kind: a.kind, url: a.url, path: a.path, description: a.description, topics: a.topics || [], at: a.at });
    }
    for (const s of sessions) {
      const scan = s.transcriptPath && this.scans.get(s.transcriptPath);
      for (const l of [...(s.links || []), ...(scan ? scan.links.values() : [])]) add({ source: 'session', from: s.name, title: l.title, kind: 'claude.ai artifact', url: l.url, path: l.path, at: l.at });
      for (const d of [...(s.documents || []), ...(scan ? scan.docs.values() : [])]) add({ source: 'session', from: s.name, title: null, kind: kindOf(d.path), url: null, path: d.path, at: d.at });
    }
    // A published page's local copy is the same artifact: one row, with both.
    for (const it of byUrl.values()) {
      if (!it.path) continue;
      const same = byPath.get(fileKey(it.path));
      if (same?.topics?.length && !it.topics?.length) it.topics = same.topics;
      byPath.delete(fileKey(it.path));
    }
    const items = [...byUrl.values(), ...byPath.values()].map(it => {
      const id = it.url ? `u${hash(it.url)}` : `f${hash(fileKey(it.path))}`;
      const st = it.path ? fs.statSync(it.path, { throwIfNoEntry: false }) : null;
      const ext = it.path ? path.extname(it.path).toLowerCase() : '';
      return {
        id, key: `${ws.id}/${id}`, wsId: ws.id, workstream: ws.name, ...it,
        topics: it.topics || [],
        title: it.title || (it.path ? path.basename(it.path) : it.url),
        exists: it.path ? !!st?.isFile() : null,
        viewable: !!(st?.isFile() && MIME[ext]),
        markdown: /^\.(md|markdown)$/.test(ext),
        inFolder: it.path ? under(ws.folder, it.path) : false,
      };
    });
    items.sort((a, b) => (b.at || 0) - (a.at || 0));
    return { items: items.slice(0, MAX_ITEMS) };
  }

  // The items of every workstream that isn't archived, newest first.
  async listAll({ rescan = false } = {}) {
    const items = [];
    for (const w of this.manager.state.workstreams.filter(x => !x.archived)) items.push(...(await this.list(w.id, { rescan })).items);
    items.sort((a, b) => (b.at || 0) - (a.at || 0));
    return { items: items.slice(0, MAX_ITEMS * 4) };
  }

  // The list of one workstream, or of all (wsId null), each item marked `match` by the
  // search syntax (artifactsearch.js); an empty search matches all.
  async find(wsId, q, { rescan = false } = {}) {
    const r = wsId ? await this.list(wsId, { rescan }) : await this.listAll({ rescan });
    const p = search.parse(q);
    for (const it of r.items) it.match = search.matches(p, it);
    return { items: r.items, ops: search.operators(q) };
  }

  // `cached`: a page loading its images asks once per file; the list of the last few
  // seconds answers those.
  async item(wsId, id, { cached = false } = {}) {
    const c = this.lastList;
    const list = cached && c && c.wsId === wsId && Date.now() - c.at < 5000 ? c.list : await this.list(wsId);
    if (!c || list !== c.list) this.lastList = { wsId, at: Date.now(), list };
    const it = list.items.find(x => x.id === id);
    if (!it) throw new Error('This artifact is no longer listed');
    return it;
  }

  // New lines of a transcript since the last scan (it only grows; a shorter file was
  // rewritten, so it is read again from the start). Only complete lines are read: one
  // still being written waits for the next scan.
  async scan(file) {
    const fresh = () => ({ offset: 0, links: new Map(), docs: new Map() });
    let s = this.scans.get(file) || fresh();
    if (s.unchecked || s.born === undefined) {
      // From the file on disk, or new: is it the transcript that was read then?
      const born = await fs.promises.stat(file).then(st => Math.round(st.birthtimeMs), () => null);
      if (born === null) return;
      if (s.unchecked && s.born !== born) s = fresh();
      s.born = born;
      delete s.unchecked;
    }
    const r = await readNewLines(file, s.offset);
    if (r.missing) return;
    if (r.restarted) s = { ...fresh(), born: s.born };
    for (const line of r.lines) if (line.includes('"Artifact"') || line.includes('claude.ai/') || line.includes('"file_path"')) scanLine(line, s);
    if (r.offset !== s.offset || !this.scans.has(file)) this.saveScansSoon();
    s.offset = r.offset;
    this.scans.set(file, s);
  }
}

// Where opening a listed item goes: an item with a url opens in the user's own browser
// (claude.ai and other pages need a real browser to sign in and to get past its checks;
// an embedded pane stays blank), only if it is https. An item with only a file stays in
// the app's own preview.
function routeOpen(it) {
  if (it.url) {
    if (!/^https:\/\//i.test(String(it.url))) throw new Error('Only https links can be opened');
    return { where: 'browser', url: String(it.url) };
  }
  return { where: 'app' };
}

function scanLine(line, s) {
  let j;
  try { j = JSON.parse(line); } catch { return; }
  const at = Date.parse(j.timestamp) || null;
  const r = j.toolUseResult;
  // An Artifact publish result: { url, title, path, … } (a listing has `artifacts` instead).
  if (r && typeof r === 'object' && typeof r.url === 'string' && CLAUDE_ARTIFACT.test(r.url) && !Array.isArray(r.artifacts)) {
    s.links.set(r.url, { url: r.url, title: str(r.title, 200), path: str(r.path, 1000), at });
    return;
  }
  if (j.type !== 'assistant' || !Array.isArray(j.message?.content)) return;
  for (const c of j.message.content) {
    if (c?.type !== 'tool_use' || !['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(c.name)) continue;
    const f = c.input?.file_path;
    // Not Claude's own files (~/.claude: plans, memory, skills) nor scratch files in the
    // temp folder (a published page's copy there comes with its link above).
    if (typeof f === 'string' && path.isAbsolute(f) && DOC_EXT.test(f) && !/[\\/]\.claude[\\/](?!worktrees)/.test(f) && !under(TMP, f)) s.docs.set(fileKey(f), { path: f, at });
  }
}

function kindOf(p) {
  const e = path.extname(p || '').toLowerCase().slice(1);
  return ({ md: 'Markdown', markdown: 'Markdown', html: 'HTML page', htm: 'HTML page', pdf: 'PDF', docx: 'Word', doc: 'Word', pptx: 'PowerPoint', ppt: 'PowerPoint', xlsx: 'Excel', xls: 'Excel', csv: 'CSV', txt: 'Text' }[e]) || (/^(png|jpe?g|gif|webp|svg)$/.test(e) ? 'Image' : 'File');
}
function under(folder, p) {
  const a = fileKey(folder), b = fileKey(p);
  return b === a || b.startsWith(a + path.sep);
}

// polycli-art://<workstream id>/<item id>/<file>[/<files beside it>]: an artifact file
// and the files next to it (a page's images and scripts), read only from the folder the
// listed file is in.
function installArtifactProtocol(protocol, artifacts) {
  protocol.handle('polycli-art', async req => {
    const fail = (status, msg) => new Response(msg, { status, headers: { 'content-type': 'text/plain' } });
    try {
      const u = new URL(req.url);
      // /<item id>/<file name>, and the page's own relative links resolve beside it.
      const [itemId, ...rest] = u.pathname.replace(/^\/+/, '').split('/').map(decodeURIComponent);
      if (!rest.length || rest.some(p => !p || p === '..' || p === '.' || /[\\/\0]/.test(p))) return fail(400, 'bad path');
      const it = await artifacts.item(u.hostname, itemId, { cached: true });
      if (!it.path || !it.exists) return fail(404, 'The file is no longer there');
      const dir = fs.realpathSync(path.dirname(it.path));
      const wanted = path.join(dir, ...rest);
      const real = fs.realpathSync(wanted);
      if (!(real === dir || real.startsWith(dir + path.sep))) return fail(403, 'outside the artifact folder');
      const type = MIME[path.extname(real).toLowerCase()];
      if (!type) return fail(415, 'unsupported file type');
      return new Response(fs.readFileSync(real), { headers: { 'content-type': type, 'content-security-policy': VIEW_CSP, 'x-content-type-options': 'nosniff' } });
    } catch (e) {
      return fail(404, String(e.message || e));
    }
  });
}

module.exports = { Artifacts, publishedArtifact, installArtifactProtocol, routeOpen, CLAUDE_ARTIFACT };
