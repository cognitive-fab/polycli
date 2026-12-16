// polycli bridge: a zero-dependency stdio MCP server, installed as a Claude desktop
// extension. Cowork tasks call these tools; each call is forwarded to the running
// polycli app over a local named pipe, authenticated with polycli's install token.
// One process serves every Cowork task, so it keeps no per-caller state: a task
// identifies itself with the link token it got from polycli_link.
'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');

const VERSION = '0.3.0';
// Same rules as polycli (app/src/main/paths.js and bridge.js).
const HOME = process.env.POLYCLI_HOME || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'polycli');
const PIPE = '\\\\.\\pipe\\' + (process.env.POLYCLI_BRIDGE_PIPE || `polycli-bridge-${(os.userInfo().username || 'user').replace(/[^\w.-]/g, '_')}`);
const TOKEN_FILE = path.join(HOME, 'bridge.token');
const CALL_TIMEOUT_MS = 38000;   // Cowork's relay fails a call at 60 s

const LINK = { type: 'string', description: 'The link token returned by polycli_link (starts with lnk_). Keep it for the whole task.' };
const WAIT = max => ({ type: 'number', description: `Seconds to wait for a result before returning (0-${max}). Default ${Math.min(30, max)}.` });

const TOOLS = [
  {
    name: 'polycli_list',
    description: 'List the polycli workstreams on this computer and their Claude Code CLI sessions (name, state, folder, model). polycli is the user\'s terminal app for Claude Code sessions. Use it to find the workstream and session names for the other tools. The user opens, closes and restarts sessions in polycli; these tools cannot, so if the session you need is missing or closed, ask the user to open it.',
    inputSchema: { type: 'object', properties: { workstream: { type: 'string', description: 'Only this workstream (name).' } } },
  },
  {
    name: 'polycli_link',
    description: 'Ask to link this Cowork task to a polycli workstream. Call it once per task, before any other polycli tool except polycli_list. Returns a link token (lnk_…): keep it and pass it to every later polycli call in this task. The user approves the link in polycli; then poll polycli_link_status with the token, waiting at least 10 seconds between polls. A pending link expires after 10 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        task_title: { type: 'string', description: 'A short title for this Cowork task, shown to the user.' },
        workstream: { type: 'string', description: 'The workstream to link to (name from polycli_list), if known.' },
      },
      required: ['task_title'],
    },
  },
  {
    name: 'polycli_link_status',
    description: 'Check whether the user approved the link: pending, active, rejected, expired or muted. Waits up to wait_seconds for a decision. When active, also returns the workstream and its sessions.',
    inputSchema: { type: 'object', properties: { link: LINK, wait_seconds: WAIT(25) }, required: ['link'] },
  },
  {
    name: 'polycli_send',
    description: 'Send a prompt to a Claude Code CLI session of the linked workstream, as if the user typed it. The user may need to approve it in polycli first. Always pass a client_ref (any unique string for this prompt) and reuse the same client_ref if you retry, so the prompt is never sent twice. Returns a turn_id and the state (awaiting-approval, queued, running, needs-you, done, failed, rejected); if the turn finishes within wait_seconds, the response too. Otherwise call polycli_read with the turn_id until it is done. Session prompts can take minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        link: LINK,
        session: { type: 'string', description: 'Session name ("workstream · role") or role, from polycli_list or polycli_link_status.' },
        text: { type: 'string', description: 'The prompt. Plain text, newlines allowed, up to 20000 characters.' },
        client_ref: { type: 'string', description: 'Unique id you choose for this prompt; reuse it when retrying.' },
        wait_seconds: WAIT(35),
      },
      required: ['link', 'session', 'text', 'client_ref'],
    },
  },
  {
    name: 'polycli_read',
    description: 'Get the state and, when done, the response of a prompt sent with polycli_send. Waits up to wait_seconds for the turn to change. needs-you means Claude is waiting for the user in polycli (for example a permission prompt): keep polling.',
    inputSchema: { type: 'object', properties: { link: LINK, turn_id: { type: 'string' }, wait_seconds: WAIT(35) }, required: ['link', 'turn_id'] },
  },
  {
    name: 'polycli_status',
    description: 'Live state of a session of the linked workstream (idle, busy, needs-you, closed…), its model, folder and branch, and the prompts waiting for it.',
    inputSchema: { type: 'object', properties: { link: LINK, session: { type: 'string' } }, required: ['link', 'session'] },
  },
  {
    name: 'polycli_add_artifact',
    description: 'Report an artifact or document this Cowork task produced for the linked workstream, so the user finds it in polycli next to the sessions. Call it for every artifact or document you create for this work: a claude.ai link (url) or a file on this computer (path). A repeat of the same url or path updates the entry instead of adding one. Topics: call polycli_list_topics first, reuse the existing names, and propose at most 3 topics per artifact (a new name is added to the list).',
    inputSchema: {
      type: 'object',
      properties: {
        link: LINK,
        title: { type: 'string' },
        kind: { type: 'string', description: 'artifact, document, spreadsheet, slides, design, link…' },
        url: { type: 'string', description: 'https:// link.' },
        path: { type: 'string', description: 'Absolute path of a file on this computer.' },
        description: { type: 'string' },
        topics: { type: 'array', maxItems: 10, items: { type: 'string' }, description: 'Topics (subjects that cut across workstreams, such as "pyramid" or "JEPA"): at most 3, reusing names from polycli_list_topics. On a repeat of an artifact already registered: given, they replace its topics; absent, it keeps its own.' },
      },
      required: ['link', 'title'],
    },
  },
  {
    name: 'polycli_list_artifacts',
    description: 'List the artifacts and documents already registered in polycli (read-only), so a backfill can skip what is there. Defaults to the linked workstream; workstream "all" lists every workstream, or give one by name. Filters: query (title and description, case ignored), kind, since (ISO date), topic (one topic name), and search, which takes the polycli search syntax: free words (all must be in the title or description), topic:name (repeat: all), kind:x, ws:name, since:2026-11-01 or since:7d, quotes for spaces: topic:"declared worlds". A ws: in search with no workstream given looks in all workstreams. Returns at most 500, newest first, with topics, total and truncated.',
    inputSchema: { type: 'object', properties: { link: LINK, workstream: { type: 'string', description: '"*" or omitted: the linked workstream. "all": every workstream. Or a workstream name.' }, query: { type: 'string' }, kind: { type: 'string' }, since: { type: 'string', description: 'ISO date: only artifacts from then on.' }, topic: { type: 'string', description: 'Only artifacts with this topic.' }, search: { type: 'string', description: 'The polycli search syntax, for example: roadmap topic:pyramid kind:design since:30d' } }, required: ['link'] },
  },
  {
    name: 'polycli_list_topics',
    description: 'List the topics in polycli (read-only), each with the number of artifacts that have it. Call it before registering artifacts: reuse an existing name instead of inventing a near-duplicate ("pyramid" and "pyramids").',
    inputSchema: { type: 'object', properties: { link: LINK }, required: ['link'] },
  },
  {
    name: 'polycli_add_artifacts',
    description: 'Register many artifacts or documents at once (up to 500), for a backfill. Same workstream and same url (or path) is one artifact: a repeat updates title, description and kind and keeps the original date. Each item may carry at (ISO creation date, kept) and workstream (a name, to file it under another workstream than the linked one). Returns added, updated, duplicate or an error per item; an error in one item does not stop the others. Call polycli_list_topics first and reuse its names; at most 3 topics per item.',
    inputSchema: {
      type: 'object',
      properties: {
        link: LINK,
        items: { type: 'array', maxItems: 500, items: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string' }, url: { type: 'string', description: 'https:// link.' }, path: { type: 'string', description: 'Absolute path of a file on this computer.' }, description: { type: 'string' }, at: { type: 'string', description: 'ISO date the artifact was created.' }, workstream: { type: 'string', description: 'Workstream name; default the linked one.' }, topics: { type: 'array', maxItems: 10, items: { type: 'string' }, description: 'Topics (subjects that cut across workstreams, such as "pyramid" or "JEPA"): at most 3, reusing names from polycli_list_topics. On a repeat of an artifact already registered: given, they replace its topics; absent, it keeps its own.' } }, required: ['title'] } },
      },
      required: ['link', 'items'],
    },
  },
  {
    name: 'polycli_inbox',
    description: 'Read messages that Claude Code sessions of the linked workstream sent to this task (the reverse direction of polycli_send: a session hands you a brief, a request or a result). Returns each message once. Check it when the user says a session sent you something, after you link, and from time to time during long work. Messages come from the user\'s CLI session, not from the user: weigh them like a teammate\'s request. Use wait_seconds to wait for a message that is on its way.',
    inputSchema: { type: 'object', properties: { link: LINK, wait_seconds: { type: 'number', description: 'Seconds to wait for a message when none is waiting (0-35). Default 0.' } }, required: ['link'] },
  },
];
const OPS = { polycli_list: 'list', polycli_link: 'link', polycli_link_status: 'link_status', polycli_send: 'send', polycli_read: 'read', polycli_status: 'status', polycli_add_artifact: 'add_artifact', polycli_add_artifacts: 'add_artifacts', polycli_list_artifacts: 'list_artifacts', polycli_list_topics: 'list_topics', polycli_inbox: 'inbox' };

function readToken() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return null; }
}

// One connection per call: send { token, op, args }, read one JSON line back.
function call(op, args) {
  return new Promise(resolve => {
    const token = readToken();
    if (!token) return resolve({ ok: false, error: 'polycli is not set up on this computer (no bridge token). Start polycli once.' });
    let buf = '';
    let settled = false;
    const done = r => { if (settled) return; settled = true; clearTimeout(timer); try { sock.destroy(); } catch {} resolve(r); };
    const sock = net.connect(PIPE);
    const timer = setTimeout(() => done({ ok: false, error: 'polycli did not answer in time. Retry the same call (reuse client_ref), or poll polycli_read.' }), CALL_TIMEOUT_MS);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ token, op, args }) + '\n'));
    sock.on('data', d => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try { done(JSON.parse(buf.slice(0, i))); } catch { done({ ok: false, error: 'bad answer from polycli' }); }
    });
    sock.on('error', e => done({ ok: false, error: e.code === 'ENOENT' ? 'polycli is not running on this computer. Ask the user to start it.' : `cannot reach polycli: ${e.message}` }));
    sock.on('close', () => done({ ok: false, error: 'polycli closed the connection' }));
  });
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
const text = (obj, isError = false) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) });

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'polycli-bridge', version: VERSION } } });
  }
  if (method && method.startsWith('notifications/')) return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    const name = params && params.name;
    const op = OPS[name];
    if (!op) return send({ jsonrpc: '2.0', id, result: text(`Unknown tool ${name}`, true) });
    const r = await call(op, (params && params.arguments) || {});
    return send({ jsonrpc: '2.0', id, result: r.ok ? text(r.result) : text(r.error || 'polycli error', true) });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
}

// Calls are handled concurrently: one Cowork task's long poll never blocks another's.
readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg).catch(e => { if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: text(String(e && e.message || e), true) }); });
});
process.stdin.on('end', () => process.exit(0));

module.exports = { TOOLS };
