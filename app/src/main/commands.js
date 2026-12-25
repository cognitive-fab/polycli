'use strict';
// Shell commands a session's reply tells the user to run ("pull with `git -C … pull`"),
// offered with a run button, and the runs themselves.
//
// The window never sends a command's text: it names a session and the position of a
// command in the list this file extracted from that session's last reply. What runs is
// what the reply said, in the session's folder, after the user's click.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const path = require('path');

const MAX_COMMANDS = 6;
const MAX_LENGTH = 2000;
const MAX_OUTPUT = 512 * 1024;      // kept per run; the head is dropped beyond this
const SENT_OUTPUT = 6000;           // of the end of the output, when sent to the session

// First words that make a code span a command. A span such as `app/src/main.js` or
// `npm test` inside a sentence about tests is common; only the second should get a button,
// and only when it has an argument (see looksLikeCommand).
const PROGRAMS = new Set(['git', 'gh', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'deno', 'python', 'python3', 'py', 'pip', 'pip3', 'uv', 'pipx',
  'cargo', 'go', 'dotnet', 'make', 'cmake', 'docker', 'kubectl', 'terraform', 'aws', 'az', 'gcloud', 'claude', 'code', 'curl', 'wget', 'ssh', 'scp',
  'winget', 'choco', 'scoop', 'cd', 'ls', 'dir', 'mkdir', 'rm', 'cp', 'mv', 'cat', 'echo', 'set', 'setx', 'start', 'explorer', 'powershell', 'pwsh',
  'bash', 'sh', 'wsl', 'tar', 'unzip', 'chmod', 'java', 'mvn', 'gradle', 'ruby', 'bundle', 'php', 'composer', 'psql', 'sqlite3', 'ffmpeg', 'electron']);
const SHELL_LANGS = { bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash', console: null, powershell: 'pwsh', pwsh: 'pwsh', ps1: 'pwsh', ps: 'pwsh', cmd: 'cmd', bat: 'cmd', batch: 'cmd' };

// "$ git status", "PS C:\x> git status", "> git status", "! git status" (Claude Code's own
// way to run a command) are the command without its prompt.
const unprompt = line => line.replace(/^\s*(?:\$|>|!|PS(?: [^>]*)?>)\s+/, '').trim();
const firstWord = c => (/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*([^\s]+)/.exec(c) || [])[1] || '';
const program = c => path.basename(firstWord(c).replace(/\\/g, '/')).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();

function looksLikeCommand(c, { fenced = false } = {}) {
  if (!c || c.length > MAX_LENGTH || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(c)) return false;
  // A placeholder the reader must fill in is not something to run as it stands.
  if (/<[A-Za-z][^<>\n]*>|\u2026|\.\.\.(?:\s|$)|\bYOUR[_-]|\[[a-z-]+\]$/.test(c)) return false;
  const p = program(c);
  if (PROGRAMS.has(p)) return fenced || /\s\S/.test(c);          // in a sentence, `npm` alone names a tool
  return fenced && /^[A-Za-z][\w.-]*$/.test(p) && /^[A-Z][a-z]+-[A-Z][A-Za-z]+$/.test(firstWord(c));   // Get-ChildItem …
}

// The commands in a reply, in order, each once.
function extract(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [];
  const add = (c, shell, at) => {
    const same = found.find(x => x.text === c);
    if (!same) return found.push({ text: c, shell: shell || null, at });
    same.at = Math.min(same.at, at);   // blocks are read before spans: the earlier place counts
  };
  let rest = text;
  // Fenced blocks first: a block in a shell language, or with no language, whose lines
  // are commands. One block is one command (its lines run in one shell, in order).
  for (const m of text.matchAll(/^[ \t]*```([A-Za-z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)) {
    rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);   // same positions, no block
    const lang = m[1].toLowerCase();
    if (lang && !(lang in SHELL_LANGS)) continue;
    const lines = m[2].split(/\r?\n/).map(unprompt).filter(l => l && !/^(#|\/\/|REM\b|::)/i.test(l));
    if (!lines.length || lines.length > 12) continue;
    if (!lines.every(l => looksLikeCommand(l, { fenced: !!lang }))) continue;
    add(lines.join('\n'), SHELL_LANGS[lang], m.index);
  }
  for (const m of rest.matchAll(/(`+)([^`\n]+?)\1/g)) {
    const c = unprompt(m[2]);
    if (looksLikeCommand(c)) add(c, null, m.index);
  }
  return found.sort((a, b) => a.at - b.at).slice(0, MAX_COMMANDS).map(({ text: t, shell }) => ({ text: t, shell }));
}

const BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'];
// How one command is started. pwsh understands `&&`; a block written for bash runs in
// Git Bash when it is installed.
function invocation(c) {
  if (process.platform !== 'win32') return { file: '/bin/sh', args: ['-c', c.text], shell: 'sh' };
  if (c.shell === 'cmd') return { file: 'cmd.exe', args: ['/d', '/s', '/c', c.text.replace(/\n/g, ' && ')], shell: 'cmd', raw: true };
  if (c.shell === 'bash') {
    const bash = BASH.find(p => fs.existsSync(p));
    if (bash) return { file: bash, args: ['-lc', c.text], shell: 'bash' };
  }
  // The output as UTF-8, and the exit code of the last program as the shell's own.
  const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${c.text}\nif ($LASTEXITCODE) { exit $LASTEXITCODE }`;
  return { file: 'pwsh.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], shell: 'pwsh' };
}

// No PowerShell 7 on this machine. Windows PowerShell 5 runs the same script, except
// that it has no `&&` and `||`: those lines go to cmd, which has them.
function withoutPwsh(c, inv) {
  if (/&&|\|\|/.test(c.text)) return { file: 'cmd.exe', args: ['/d', '/s', '/c', c.text.replace(/\r?\n/g, ' && ')], shell: 'cmd', raw: true };
  return { file: 'powershell.exe', args: inv.args, shell: 'powershell' };
}

class Commands extends EventEmitter {
  constructor(manager) {
    super();
    this.m = manager;
    this.runs = new Map();   // run id → { id, sessionId, text, cwd, shell, output, code, child, startedAt, endedAt }
    this.seq = 0;
  }

  // Starts command `index` of the session's list in the session's folder.
  // `seen` is the text the window showed on the button: a reply that arrived between the
  // drawing and the click must not put another command under the same position.
  run(sessionId, index, seen) {
    const s = this.m.session(sessionId);
    const c = (s.commands || [])[index];
    if (!c || c.text !== seen) throw new Error('That command is no longer offered: the session has moved on.');
    const cwd = s.liveCwd || s.cwd;
    if (!fs.existsSync(cwd)) throw new Error(`The session's folder is gone: ${cwd}`);
    for (const [id, r] of this.runs) if (r.endedAt && this.runs.size > 20) this.runs.delete(id);
    const inv = invocation(c);
    const r = { id: `c${++this.seq}`, sessionId, text: c.text, cwd, shell: inv.shell, output: '', code: null, startedAt: Date.now(), endedAt: 0, child: null };
    this.runs.set(r.id, r);
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^ELECTRON_|^POLYCLI_/.test(k)) delete env[k];
    const start = i => spawn(i.file, i.args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: !!i.raw });
    const wire = (child, fallback) => {
      r.child = child;
      let replaced = false;   // a shell that could not start says "error", then "close"
      const reader = () => {
        const dec = new StringDecoder('utf8');   // a character can arrive in two pieces
        return d => {
          const chunk = dec.write(d);
          if (!chunk) return;
          r.output = (r.output + chunk).slice(-MAX_OUTPUT);
          this.emit('event', { run: r.id, kind: 'data', chunk });
        };
      };
      child.stdout.on('data', reader());
      child.stderr.on('data', reader());
      child.on('error', e => {
        if (fallback && e.code === 'ENOENT') { replaced = true; r.shell = fallback.shell; return wire(start(fallback), null); }
        this.end(r, null, e.message);
      });
      child.on('close', (code, signal) => { if (!replaced) this.end(r, code, signal ? `stopped (${signal})` : null); });
    };
    wire(start(inv), inv.file === 'pwsh.exe' ? withoutPwsh(c, inv) : null);
    return { run: r.id, text: r.text, cwd, shell: r.shell };
  }

  end(r, code, error) {
    if (r.endedAt) return;
    r.endedAt = Date.now();
    r.code = code;
    r.error = error || null;
    r.child = null;
    this.emit('event', { run: r.id, kind: 'end', code, error: r.error, ms: r.endedAt - r.startedAt });
  }

  // Stops a run and what it started (a shell's children outlive the shell on Windows).
  stop(runId) {
    const r = this.runs.get(runId);
    if (!r || !r.child) return false;
    const pid = r.child.pid;
    if (process.platform === 'win32' && pid) spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    else try { r.child.kill(); } catch {}
    return true;
  }

  // The prompt that reports a finished run to its session.
  report(runId) {
    const r = this.runs.get(runId);
    if (!r) throw new Error('That run is no longer kept.');
    if (!r.endedAt) throw new Error('The command is still running.');
    const out = r.output.replace(/\r\n/g, '\n').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd();
    const cut = out.length > SENT_OUTPUT;
    const how = r.error ? `it did not finish: ${r.error}` : `exit code ${r.code}`;
    // Two parts, as for a prompt from Cowork: Claude Code shows a multi-line paste as a
    // placeholder, so a typed line says what the paste is.
    return { sessionId: r.sessionId, parts: [
      `[polycli] I ran the command below in a shell (${r.shell}, in ${r.cwd}): ${how}. The command and its output follow.`,
      `${r.text}\n\nOutput${cut ? ` (the last ${SENT_OUTPUT} characters)` : ''}:\n${out ? out.slice(-SENT_OUTPUT) : '(none)'}`,
    ] };
  }

  dispose() { for (const r of this.runs.values()) if (r.child) this.stop(r.id); }
}

module.exports = { Commands, extract, looksLikeCommand, invocation, withoutPwsh };
