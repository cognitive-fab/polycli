// The Artifacts view: what Cowork tasks reported and what Claude sessions made (claude.ai
// artifacts, documents), for this workstream or for all of them, a search with topics,
// kinds and dates, and a viewer beside it.
// claude.ai and other https pages open in a <webview> (its own login, kept between
// runs); local HTML, images and PDFs through polycli-art://; Markdown as a preview.
// Everything is named by the ids the main process lists (artifacts.js). The search syntax
// is parsed in the main process (artifactsearch.js): the list comes back with each item
// marked `match`, so the view, the palette and the bridge always agree.

import { renderMarkdown } from './views.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = ms => {
  if (!ms) return '';
  const d = Math.max(0, Date.now() - ms), m = Math.round(d / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const clean = e => String(e?.message || e).replace(/^Error invoking remote method 'polycli': (Error: )?/, '');
const PARTITION = 'persist:polycli-web';

const mem = new Map();   // workstream id → { selected (an item's key), query, scope: 'ws' | 'all', local }
const memOf = id => { if (!mem.has(id)) mem.set(id, { selected: null, query: '', scope: 'ws', local: false }); return mem.get(id); };

let ctx = null;          // { el, ws, call, toast, state, items, ops, rev, shown }

export function artifactsView(c) {
  ctx = { el: c.el, ws: c.ws, call: c.call, toast: c.toast, state: c.state || (() => ({})), items: [], ops: [], rev: null, side: null, shown: null };
  const m = memOf(c.ws.id);
  c.el.innerHTML = `<div class="av">
    <div class="av-side"></div>
    <div class="av-list">
      <div class="av-head"><h2>Artifacts</h2><span class="grow"></span>
        <span class="seg">${[['ws', 'This workstream'], ['all', 'All']].map(([k, t]) => `<button class="btn${m.scope === k ? ' seg-on' : ''}" data-a="scope" data-v="${k}" title="${k === 'all' ? 'Every workstream that is not archived' : 'Only this workstream'}">${t}</button>`).join('')}</span>
        <button class="btn" data-a="refresh" title="Look again in the sessions' transcripts">↻</button></div>
      <div class="av-filters">
        <input class="av-search" type="search" placeholder="Search · topic:pyramid kind:design ws:name since:7d" title="Words must all be in the title or description. topic:name (repeat: all of them), kind:x, ws:name, since:2026-11-01 or since:7d. Quote values with spaces: topic:&quot;declared worlds&quot;" value="${esc(m.query)}" spellcheck="false">
        <button class="btn" data-a="save" title="Keep this search in the list on the left">Save search</button>
      </div>
      <div class="av-chips"></div>
      <div class="av-count"></div>
      <div class="av-items"><div class="av-empty">Looking in the sessions and Cowork…</div></div>
    </div>
    <div class="av-view"><div class="av-placeholder"><p>Pick an artifact to open it here.</p></div></div>
  </div>`;
  const me = ctx;
  c.el.onclick = async e => {
    const b = e.target.closest('[data-a]');
    if (!b || !c.el.contains(b)) return;
    const a = b.dataset.a;
    try {
      if (a === 'refresh') return load(me, true);
      if (a === 'scope') {
        m.scope = b.dataset.v;
        c.el.querySelectorAll('[data-a=scope]').forEach(x => x.classList.toggle('seg-on', x === b));
        return load(me, false);
      }
      if (a === 'toggle') return setQuery(me, await c.call('artifactToggle', { search: m.query, op: b.dataset.op, value: b.dataset.v }));
      if (a === 'saved') return setQuery(me, b.dataset.q);
      if (a === 'unsave') { e.stopPropagation(); await c.call('savedSearchDelete', { id: b.dataset.id }); return drawSide(me); }
      if (a === 'save') return saveDialog(me);
      if (a === 'manage') return manageDialog(me);
      if (a === 'item') { m.selected = b.dataset.key; m.local = false; drawList(me); return show(me); }
      if (a === 'topics' || a === 'move') {
        e.stopPropagation();
        const it = me.items.find(x => x.key === b.dataset.key);
        return it && (a === 'topics' ? topicsDialog(me, it) : moveDialog(me, it));
      }
      const it = me.items.find(x => x.key === m.selected);
      if (!it) return;
      // In the browser: the page the viewer is on now (a link may have been followed).
      const web = c.el.querySelector('webview.av-frame');
      if (a === 'browser' && web && /^https:\/\//i.test(web.getURL?.() || '')) return c.call('openLink', { url: web.getURL() }).catch(() => {});
      if (a === 'browser' || a === 'folder') return c.call('artifactOpen', { workstreamId: it.wsId, id: it.id, how: a }).catch(() => {});
      if (a === 'back') return web?.canGoBack() && web.goBack();
      if (a === 'local') { m.local = !m.local; return show(me); }
      if (a === 'reload') { const w = c.el.querySelector('.av-frame'); if (w?.reload) w.reload(); else if (w) w.src = w.src; }
    } catch (err) { c.toast(clean(err)); }
  };
  c.el.onkeydown = e => {
    if (e.key === 'Enter' && e.target.matches?.('[data-a=item]')) { e.preventDefault(); e.target.click(); }
  };
  let t;
  c.el.querySelector('.av-search').oninput = e => { m.query = e.target.value; clearTimeout(t); t = setTimeout(() => load(me, false), 160); };
  drawSide(me);
  load(me, true);
}

export function leaveArtifacts() { ctx = null; }

// From the command palette: open the view with this artifact selected.
export function selectArtifact(wsId, id) {
  const m = memOf(wsId);
  m.selected = `${wsId}/${id}`; m.local = false; m.query = ''; m.scope = 'ws';
}

// Called on every state push while the view is on screen: reload the list when a
// session or a Cowork task reported something new (or topics changed), and redraw the
// saved searches when they changed.
export function artifactsTick(ws) {
  if (!ctx || ctx.ws.id !== ws.id) return;
  ctx.ws = ws;
  const S = ctx.state();
  const rev = memOf(ws.id).scope === 'all' ? S.artifactsRev : ws.artifactsRev;
  if (rev !== ctx.rev) { ctx.rev = rev; load(ctx, false); }
  const side = JSON.stringify(S.cowork?.savedSearches || []);
  if (side !== ctx.side) drawSide(ctx);
}

function setQuery(me, q) {
  const m = memOf(me.ws.id);
  m.query = q;
  const box = me.el.querySelector('.av-search');
  if (box) box.value = q;
  return load(me, false);
}

async function load(me, rescan) {
  // Loads can overlap (opening, typing, ↻, a report arriving): only the latest one paints.
  const seq = me.seq = (me.seq || 0) + 1;
  const m = memOf(me.ws.id);
  me.rev = m.scope === 'all' ? me.state().artifactsRev : me.ws.artifactsRev;
  let r;
  try { r = await me.call('artifactList', { workstreamId: me.ws.id, all: m.scope === 'all', search: m.query, rescan }); }
  catch (e) { if (ctx === me && seq === me.seq) me.toast(`Could not list the artifacts: ${clean(e)}`); return; }
  if (ctx !== me || seq !== me.seq) return;
  me.items = r.items;
  me.ops = r.ops || [];
  drawList(me);
  drawSide(me);
  // The selected item may have changed (its local copy appeared, it was published).
  const it = me.items.find(x => x.key === m.selected);
  if (it && JSON.stringify(viewOf(it, m)) !== JSON.stringify(me.shown)) show(me);
}

const isOn = (me, op, v) => me.ops.some(o => o.op === op && o.value.toLowerCase() === String(v).toLowerCase());

// The left column: saved searches, kinds with counts, dates, and the topics dialog.
function drawSide(me) {
  const box = me.el.querySelector('.av-side');
  if (!box) return;
  const m = memOf(me.ws.id);
  const saved = me.state().cowork?.savedSearches || [];
  me.side = JSON.stringify(saved);
  const kinds = new Map();
  for (const it of me.items) kinds.set(it.kind, (kinds.get(it.kind) || 0) + 1);
  box.innerHTML = `<h3>Saved searches</h3>
    ${saved.length ? saved.map(q => `<div class="av-side-row${m.query.trim() === q.query ? ' on' : ''}"><button class="av-side-btn" data-a="saved" data-q="${esc(q.query)}" title="${esc(q.query)}">${esc(q.name)}</button><button class="av-x" data-a="unsave" data-id="${esc(q.id)}" title="Delete this saved search" aria-label="Delete ${esc(q.name)}">×</button></div>`).join('') : '<div class="av-side-none">Type a search and use Save search.</div>'}
    <h3>Kind</h3>
    ${[...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `<button class="av-side-btn${isOn(me, 'kind', k) ? ' on' : ''}" data-a="toggle" data-op="kind" data-v="${esc(k)}"><span>${esc(k)}</span><span class="av-n">${n}</span></button>`).join('') || '<div class="av-side-none">None yet.</div>'}
    <h3>Date</h3>
    ${[['7d', 'Last 7 days'], ['30d', 'Last 30 days']].map(([v, t]) => `<button class="av-side-btn${isOn(me, 'since', v) ? ' on' : ''}" data-a="toggle" data-op="since" data-v="${v}">${t}</button>`).join('')}
    <h3>Topics</h3>
    <button class="av-side-btn" data-a="manage" title="Rename, merge or delete topics">Manage topics…</button>`;
}

function drawList(me) {
  const m = memOf(me.ws.id);
  const all = m.scope === 'all';
  const list = me.items.filter(it => it.match);
  // Topic chips: the topics of what is in this scope, most used first; clicking one adds
  // or removes topic:<name> in the search box.
  const n = new Map();
  for (const it of me.items) for (const t of it.topics) n.set(t, (n.get(t) || 0) + 1);
  for (const o of me.ops) if (o.op === 'topic' && ![...n.keys()].some(k => k.toLowerCase() === o.value.toLowerCase())) n.set(o.value, 0);
  const chips = me.el.querySelector('.av-chips');
  if (chips) chips.innerHTML = [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t, k]) => `<button class="av-chip${isOn(me, 'topic', t) ? ' on' : ''}" data-a="toggle" data-op="topic" data-v="${esc(t)}">${esc(t)} <span class="av-n">${k}</span></button>`).join('');
  const count = me.el.querySelector('.av-count');
  if (count) count.textContent = me.items.length ? (list.length === me.items.length ? `${list.length} artifact${list.length === 1 ? '' : 's'}` : `${list.length} of ${me.items.length}`) : '';
  const box = me.el.querySelector('.av-items');
  if (!box) return;
  box.innerHTML = list.length ? list.map(it => {
    const gone = it.path && !it.url && !it.exists;
    return `<div class="av-item${it.key === m.selected ? ' on' : ''}${gone ? ' gone' : ''}" role="button" tabindex="0" data-a="item" data-key="${esc(it.key)}" title="${esc(it.url || it.path)}">
      <span class="av-top"><span class="av-title">${esc(it.title)}</span><span class="av-ago" title="${it.at ? esc(new Date(it.at).toLocaleString()) : ''}">${esc(ago(it.at))}</span></span>
      <span class="av-meta">${all ? `<span class="av-ws">${esc(it.workstream)}</span>` : ''}${it.topics.map(t => `<button class="av-topic${isOn(me, 'topic', t) ? ' on' : ''}" data-a="toggle" data-op="topic" data-v="${esc(t)}">${esc(t)}</button>`).join('')}<span class="tile-badge${it.source === 'cowork' ? ' cw' : ''}">${esc(it.url && /claude\.ai\//.test(it.url) && it.kind === 'claude.ai artifact' ? 'claude.ai' : it.kind)}</span>${gone ? '<span class="av-gone">file removed</span>' : ''}</span>
      ${it.description ? `<span class="av-desc">${esc(it.description)}</span>` : ''}
      <span class="av-acts"><button class="av-act" data-a="topics" data-key="${esc(it.key)}" title="Edit topics">Topics</button>${it.fromSession ? '' : `<button class="av-act" data-a="move" data-key="${esc(it.key)}" title="Move to another workstream">Move…</button>`}</span></div>`;
  }).join('')
    : `<div class="av-empty">${me.items.length ? 'Nothing matches.' : `<h3>No artifacts yet</h3><p>Pages a Claude session publishes (claude.ai artifacts), documents it writes (Markdown, HTML, PDF…), and what a linked Cowork task reports with <code>polycli_add_artifact</code> show up here.</p>`}</div>`;
}

// ---------------- dialogs ----------------
function dialog(html, onSubmit) {
  const back = document.createElement('div');
  back.className = 'modal-back av-dlg';
  const form = document.createElement('form');
  form.className = 'modal';
  form.innerHTML = `${html}<div class="error"></div>`;
  back.appendChild(form);
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener('mousedown', e => { if (e.target === back) close(); });
  back.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  form.querySelector('[data-cancel]')?.addEventListener('click', close);
  let busy = false;
  form.onsubmit = async e => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    try { await onSubmit(new FormData(form), form); close(); }
    catch (err) { form.querySelector('.error').textContent = clean(err); }
    finally { busy = false; }
  };
  setTimeout(() => form.querySelector('input,select')?.focus(), 0);
  return { form, close };
}

function saveDialog(me) {
  const m = memOf(me.ws.id);
  if (!m.query.trim()) return me.toast('Type a search first, then save it');
  dialog(`<h3>Save this search</h3>
    <p class="hint" style="margin:0 0 10px"><code>${esc(m.query.trim())}</code></p>
    <label class="field"><span>Name</span><input name="name" maxlength="60" required placeholder="Pyramid designs"></label>
    <div class="modal-actions"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">Save</button></div>`,
  async fd => { await me.call('savedSearchSave', { name: fd.get('name'), query: m.query.trim() }); me.toast('Search saved'); });
}

// Topics of one artifact: chips you can remove, an input with the existing names to pick
// from (a new name is added to the list), and a hint when a new name looks like one that exists.
function topicsDialog(me, it) {
  let list = [...it.topics];
  const known = () => (me.state().cowork?.topics || []).map(t => t.name);
  const stem = s => s.toLowerCase().replace(/s$/, '');
  const { form } = dialog(`<h3>Topics</h3>
    <p class="hint" style="margin:0 0 10px">${esc(it.title)}</p>
    <div class="field"><span>A subject that cuts across workstreams, such as pyramid or JEPA. Up to 3 is plenty.</span>
      <div class="av-tags"></div>
      <input name="t" list="av-topic-names" maxlength="40" autocomplete="off" placeholder="Add a topic, then Enter">
      <datalist id="av-topic-names"></datalist><div class="hint av-near"></div></div>
    <div class="modal-actions"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">Save</button></div>`,
  async fd => {
    add(String(fd.get('t') || ''));
    await me.call('artifactTopics', { workstreamId: it.wsId, id: it.id, topics: list });
    await load(me, false);
  });
  const input = form.querySelector('[name=t]');
  const draw = () => {
    form.querySelector('.av-tags').innerHTML = list.map(t => `<span class="av-chip on">${esc(t)} <button type="button" class="av-x" data-rm="${esc(t)}" aria-label="Remove ${esc(t)}">×</button></span>`).join('') || '<span class="hint">None yet</span>';
    form.querySelector('datalist').innerHTML = known().filter(k => !list.some(t => t.toLowerCase() === k.toLowerCase())).map(k => `<option value="${esc(k)}"></option>`).join('');
  };
  const add = raw => {
    const t = raw.replace(/\s+/g, ' ').trim();
    if (!t) return;
    const old = known().find(k => k.toLowerCase() === t.toLowerCase());
    if (!list.some(x => x.toLowerCase() === t.toLowerCase())) list.push(old || t);
    input.value = '';
    form.querySelector('.av-near').textContent = '';
    draw();
  };
  input.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ',') && input.value.trim()) { e.preventDefault(); add(input.value); }
  });
  input.addEventListener('input', () => {
    const v = input.value.trim();
    const near = v && !known().some(k => k.toLowerCase() === v.toLowerCase()) ? known().find(k => stem(k) === stem(v) || (v.length > 3 && (k.toLowerCase().includes(v.toLowerCase()) || v.toLowerCase().includes(k.toLowerCase())))) : null;
    form.querySelector('.av-near').textContent = near ? `Did you mean "${near}"? It exists already.` : '';
  });
  form.addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (b) { list = list.filter(t => t !== b.dataset.rm); draw(); } });
  draw();
}

function moveDialog(me, it) {
  const others = (me.state().workstreams || []).filter(w => !w.archived && w.id !== it.wsId);
  if (!others.length) return me.toast('There is no other workstream to move it to');
  dialog(`<h3>Move to another workstream</h3>
    <p class="hint" style="margin:0 0 10px">${esc(it.title)} · now in ${esc(it.workstream)}</p>
    <label class="field"><span>Workstream</span><select name="to">${others.map(w => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}</select></label>
    <div class="modal-actions"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">Move</button></div>`,
  async fd => { await me.call('artifactMove', { workstreamId: it.wsId, id: it.id, to: fd.get('to') }); await load(me, false); });
}

// Rename, merge and delete: where "pyramid" and "pyramids" get to be one.
async function manageDialog(me) {
  const { form } = dialog(`<h3>Topics</h3>
    <div class="av-tm"></div>
    <p class="hint">Rename changes the topic on every artifact. Merge puts the artifacts of one topic into another and removes it. Delete removes the topic from every artifact.</p>
    <div class="modal-actions"><button type="button" class="btn" data-cancel>Close</button></div>`, async () => {});
  const box = form.querySelector('.av-tm');
  let topics = [], editing = null;   // editing: { name, mode: 'rename' | 'merge' | 'delete' }
  const draw = () => {
    box.innerHTML = topics.length ? topics.map(t => {
      const e = editing?.name === t.name ? editing.mode : null;
      const body = e === 'rename' ? `<input class="av-tin" value="${esc(t.name)}" maxlength="40" data-new><button type="button" class="btn" data-ok="rename" data-t="${esc(t.name)}">Rename</button><button type="button" class="btn" data-no>Cancel</button>`
        : e === 'merge' ? `<span class="av-tc">into</span><select class="av-tin" data-new>${topics.filter(x => x.name !== t.name).map(x => `<option>${esc(x.name)}</option>`).join('')}</select><button type="button" class="btn" data-ok="merge" data-t="${esc(t.name)}">Merge</button><button type="button" class="btn" data-no>Cancel</button>`
        : e === 'delete' ? `<span class="av-tc">Remove from ${t.count} artifact${t.count === 1 ? '' : 's'}?</span><button type="button" class="btn danger" data-ok="delete" data-t="${esc(t.name)}">Delete</button><button type="button" class="btn" data-no>Cancel</button>`
        : `<span class="av-tc">${t.count}</span><button type="button" class="btn" data-mode="rename" data-t="${esc(t.name)}">Rename</button><button type="button" class="btn" data-mode="merge" data-t="${esc(t.name)}"${topics.length < 2 ? ' disabled' : ''}>Merge…</button><button type="button" class="btn danger" data-mode="delete" data-t="${esc(t.name)}">Delete</button>`;
      return `<div class="av-tr"><span class="av-tn">${e === 'rename' ? '' : esc(t.name)}</span>${body}</div>`;
    }).join('') : '<div class="av-side-none">No topics yet. Give an artifact one with its Topics button.</div>';
    box.querySelector('[data-new]')?.focus();
  };
  const refresh = async () => { topics = await me.call('topicList'); draw(); };
  box.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const err = form.querySelector('.error');
    err.textContent = '';
    if (b.dataset.mode) { editing = { name: b.dataset.t, mode: b.dataset.mode }; return draw(); }
    if (b.hasAttribute('data-no')) { editing = null; return draw(); }
    if (!b.dataset.ok) return;
    const v = box.querySelector('[data-new]')?.value;
    try {
      if (b.dataset.ok === 'rename') await me.call('topicRename', { from: b.dataset.t, to: v });
      else if (b.dataset.ok === 'merge') await me.call('topicMerge', { from: b.dataset.t, into: v });
      else await me.call('topicDelete', { name: b.dataset.t });
      editing = null;
      await refresh();
      await load(me, false);
    } catch (x) { err.textContent = clean(x); }
  });
  box.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); box.querySelector('[data-ok]')?.click(); } });
  refresh().catch(x => { form.querySelector('.error').textContent = clean(x); });
}

// ---------------- the viewer ----------------
// What the viewer shows for an item: a page, a local file, Markdown, or nothing.
function viewOf(it, m) {
  const local = it.viewable && (m.local || !it.url);
  if (it.url && !local) return { kind: 'web', src: it.url };
  if (local && it.markdown) return { kind: 'md', id: it.id };
  if (local) return { kind: /\.(png|jpe?g|gif|webp|svg)$/i.test(it.path) ? 'img' : 'file', src: `polycli-art://${it.wsId}/${encodeURIComponent(it.id)}/${encodeURIComponent(it.path.split(/[\\/]/).pop())}` };
  return { kind: 'none' };
}

async function show(me) {
  const m = memOf(me.ws.id);
  const it = me.items.find(x => x.key === m.selected);
  const pane = me.el.querySelector('.av-view');
  if (!it || !pane) return;
  const v = viewOf(it, m);
  me.shown = viewOf(it, m);
  const bar = `<div class="pv-bar">${v.kind === 'web' ? '<button class="btn" data-a="back" title="Back">‹</button>' : ''}<span class="pv-path" title="${esc(it.url || it.path)}">${esc(it.title)}</span><span class="grow"></span>
    ${it.url && it.viewable ? `<button class="btn" data-a="local" title="${m.local ? 'Show the published page' : 'Show the copy on this PC'}">${m.local ? 'Online' : 'Local copy'}</button>` : ''}
    ${v.kind === 'web' || v.kind === 'file' ? '<button class="btn" data-a="reload" title="Reload">↻</button>' : ''}
    ${it.url ? '<button class="btn" data-a="browser" title="Open in your browser">Open in browser</button>' : ''}
    ${it.path && it.exists ? '<button class="btn" data-a="folder" title="Show the file in Explorer">Show in folder</button>' : ''}</div>`;
  if (v.kind === 'web') {
    pane.innerHTML = `${bar}<webview class="av-frame" partition="${PARTITION}" allowpopups src="${esc(v.src)}"></webview>`;
    const w = pane.querySelector('webview');
    w.addEventListener('did-fail-load', e => {
      if (e.errorCode === -3 || !e.isMainFrame) return;   // -3: aborted by a redirect
      me.toast(`Could not load the page: ${e.errorDescription || e.errorCode}`);
    });
  } else if (v.kind === 'file') {
    pane.innerHTML = `${bar}<iframe class="av-frame" sandbox="allow-scripts allow-same-origin" src="${esc(v.src)}" title="${esc(it.title)}"></iframe>`;
  } else if (v.kind === 'img') {
    pane.innerHTML = `${bar}<div class="pv-scroll center"><img class="pv-img" src="${esc(v.src)}" alt="${esc(it.title)}"></div>`;
  } else if (v.kind === 'md') {
    pane.innerHTML = `${bar}<div class="pv-scroll"><article class="pv-md">Loading…</article></div>`;
    const art = pane.querySelector('.pv-md');
    try {
      const { text } = await me.call('artifactRead', { workstreamId: it.wsId, id: it.id });
      if (ctx !== me || memOf(me.ws.id).selected !== it.key) return;
      // Relative images load from beside the file (the protocol serves that folder only).
      const imageUrl = rel => {
        const parts = rel.split(/[?#]/)[0].split('/').filter(p => p && p !== '.');
        if (!parts.length || parts.includes('..')) return null;
        return `polycli-art://${it.wsId}/${encodeURIComponent(it.id)}/${parts.map(p => { try { return encodeURIComponent(decodeURIComponent(p)); } catch { return encodeURIComponent(p); } }).join('/')}`;
      };
      art.innerHTML = renderMarkdown(text, { wsId: it.wsId, dir: '', imageUrl });
    } catch { art.textContent = 'This file could not be read.'; }
    art.addEventListener('click', e => {
      const a = e.target.closest('a');
      if (!a) return;
      e.preventDefault();
      if (a.dataset.mdExt) return me.call('openLink', { url: a.dataset.mdExt });
      if (a.dataset.mdAnchor) art.querySelector(`[id="${CSS.escape(a.dataset.mdAnchor)}"]`)?.scrollIntoView();
    });
  } else {
    pane.innerHTML = `${bar}<div class="pv-empty"><h3>${esc(it.title)}</h3><p>${it.path && !it.exists ? 'This file is no longer there.' : `A ${esc(it.kind)} file can't be shown here.`}</p>${it.path ? `<p><code>${esc(it.path)}</code></p>` : ''}</div>`;
  }
}
