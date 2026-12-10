#!/usr/bin/env node
// Claude Wrapped archive: Claude Code deletes old sessions, so a year would have gaps. This keeps a slim,
// compressed copy of every session: times, models, token counts, tool names and what the counts need.
// What you and Claude wrote is masked: letters become x, digits become 0. Readable stay only: generic words from the
// word lists in common.mjs, short messages sent at least three times, answer buttons, slash command names,
// the first prompt of each year, and folder names. wrapped.mjs reads the copy once the original is gone.
//
//   node archive.mjs [--archive <dir>] [--quiet]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { COUNTED_WORDS, REPEAT_MAX, isProse, wordCount } from './common.mjs';

const argv = process.argv.slice(2);
const at = argv.indexOf('--archive');
const ROOT = path.resolve(at === -1 ? path.join(os.homedir(), 'claude-wrapped', 'archive') : argv[at + 1]);
const SRC = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const DST = path.join(ROOT, 'projects'), MANIFEST = path.join(ROOT, 'manifest.json');
const FORMAT = 1, MIN_FREE = 1e9;

const fnv = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0; return h; };
const countOf = (s, needle) => { let n = 0, i = 0; while ((i = s.indexOf(needle, i)) !== -1) { n++; i += needle.length; } return n; };
const repeatKey = t => t.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');

function mask(text) {
  const low = text.toLowerCase(), keep = new Uint8Array(text.length);
  if (low.length === text.length) for (const re of COUNTED_WORDS) for (const m of low.matchAll(re)) keep.fill(1, m.index, m.index + m[0].length);
  let out = '', i = 0;
  for (const c of text) { // whole characters, so lengths stay the same
    out += keep[i] ? c : /\p{Lu}/u.test(c) ? 'X' : /\p{L}/u.test(c) ? 'x' : /\p{N}/u.test(c) ? '0' : c;
    i += c.length;
  }
  return out;
}
// Claude's replies: only the number of words and two catchphrases are counted
function maskReply(text) {
  let n = wordCount(text), out = [];
  for (const p of ['absolutely right', 'great question']) if (text.toLowerCase().includes(p)) { out.push(p); n -= 2; }
  if (n > 0) out.push(text.length < 5 ? 'x' : 'xxxxx', ...new Array(n - 1).fill('x'));
  return out.join(' ');
}
function slimCommand(c) {
  const out = [];
  if (/\bgit\b[^\n]*\bcommit\b/.test(c)) out.push('git commit');
  if (/\bgit\b[^\n]*\bpush\b/.test(c)) out.push('git push');
  if (/\bgit\b[^\n]*\breset\b[^\n]*--hard\b/.test(c)) out.push('git reset --hard');
  if (TEST_RE.test(c)) out.push('npm test');
  if (BUILD_RE.test(c)) out.push('npm run build');
  return out.join('\n;');
}
// same patterns as in scan-worker.mjs, read from there so the two cannot drift apart
const worker = fs.readFileSync(new URL('./scan-worker.mjs', import.meta.url), 'utf8');
const pattern = name => { const m = worker.match(new RegExp(`const ${name} = /(.*)/;`)); if (!m) throw new Error(`${name} not found in scan-worker.mjs`); return new RegExp(m[1]); };
const TEST_RE = pattern('TEST_RE'), BUILD_RE = pattern('BUILD_RE');

function slimPath(fp, cwd) {
  const base = path.basename(fp).toLowerCase();
  const ext = base.includes('.') ? base.split('.').pop().replace(/[^a-z0-9]/g, '').slice(0, 10) : '';
  const leaf = base === 'dockerfile' ? base : ext ? 'f.' + ext : 'f';
  if (!cwd || !fp.startsWith(cwd + path.sep)) return path.sep + path.join('x', leaf);
  const rest = fp.slice(cwd.length + 1), cut = rest.indexOf(path.sep);
  return path.join(cwd, cut > 0 ? rest.slice(0, cut) : '', leaf);
}
function slimTool(b, cwd) {
  const i = b.input || {}, o = {}, name = b.name || 'unknown';
  if (name === 'Skill' && i.skill) o.skill = String(i.skill);
  if (i.subagent_type && /^(Task|Agent)$/.test(name)) o.subagent_type = i.subagent_type;
  if (name === 'Bash' && typeof i.command === 'string') o.command = slimCommand(i.command);
  if (name.endsWith('__wrap_up') && Array.isArray(i.actions)) o.actions = i.actions.map(a => ({ label: a?.label }));
  const fp = i.file_path || i.notebook_path || i.path;
  if (typeof fp === 'string' && /^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) { o.file_path = slimPath(fp, cwd); o.fh = fnv(fp); }
  if (name === 'Write' && typeof i.content === 'string') o.content = '\n'.repeat(countOf(i.content, '\n'));
  if (name === 'Edit' && typeof i.new_string === 'string') o.new_string = '\n'.repeat(countOf(i.new_string, '\n'));
  return { type: 'tool_use', name, input: o };
}
function humanText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some(b => b?.type === 'tool_result')) return null;
  const p = content.filter(b => b?.type === 'text' && typeof b.text === 'string' && !b.text.trimStart().startsWith('<system-reminder>')).map(b => b.text);
  return p.length ? p.join('\n') : null;
}
const isTyped = t => t && !t.startsWith('<') && !t.startsWith('[Request interrupted') && !t.startsWith('This session is being continued') && !t.startsWith('Caveat:');
const fromApp = o => (o.origin?.kind && o.origin.kind !== 'human') || o.promptSource === 'system' || o.turnOrigin === 'peer' || o.turnOrigin === 'host_synthetic';

function slimUserText(t, clear) {
  if (t.startsWith('[Request interrupted by user')) return '[Request interrupted by user]';
  if (t.startsWith('This session is being continued')) return 'This session is being continued';
  if (t.startsWith('Caveat:')) return 'Caveat:';
  const cmd = t.match(/<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/);
  if (cmd && !t.startsWith('<local-command') && !t.startsWith('<task-notification')) {
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return `<command-name>${cmd[1]}</command-name><command-args>${args ? mask(args[1]) : ''}</command-args>`;
  }
  if (t.startsWith('<')) return '<x>';
  return clear(t) ? t : mask(t);
}

function slimLine(s, st, clear) {
  if (s.includes('"tool_result"') && !s.includes('"type":"assistant"')) { // same shortcut as the scanner
    const u = s.lastIndexOf('"uuid":"'), i = s.lastIndexOf('"timestamp":"');
    if (i === -1) return null;
    const res = countOf(s, '"type":"tool_result"'), err = countOf(s, '"is_error":true'), list = [];
    for (let k = 0; k < Math.max(res, err); k++) list.push({ ...(k < res ? { type: 'tool_result' } : {}), ...(k < err ? { is_error: true } : {}) });
    if (!res) list.push('tool_result');
    if (s.includes('[Request interrupted by user')) list.push('[Request interrupted by user');
    return { type: 'user', message: { content: list }, ...(u !== -1 ? { uuid: s.slice(u + 8, u + 44) } : {}), timestamp: s.slice(i + 13, i + 37) };
  }
  let o; try { o = JSON.parse(s); } catch { return null; }
  if ((o.type !== 'user' && o.type !== 'assistant') || !o.timestamp) return null;
  if (!st.cwd && o.cwd) st.cwd = o.cwd;
  const out = { type: o.type };
  for (const k of ['cwd', 'entrypoint', 'version', 'isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'isSidechain', 'promptId', 'promptSource', 'turnOrigin']) if (o[k]) out[k] = o[k];
  if (o.origin?.kind) out.origin = { kind: o.origin.kind };
  const m = o.message || {};
  if (o.type === 'assistant') {
    const u = m.usage || {};
    out.message = {
      id: m.id, model: m.model,
      usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens,
        ...(u.server_tool_use?.web_search_requests ? { server_tool_use: { web_search_requests: u.server_tool_use.web_search_requests } } : {}) },
      content: (Array.isArray(m.content) ? m.content : []).map(b => b?.type === 'text' && typeof b.text === 'string' ? { type: 'text', text: maskReply(b.text) } : b?.type === 'tool_use' ? slimTool(b, st.cwd) : null).filter(Boolean),
    };
    for (const b of out.message.content) if (b.input?.actions) st.btn = new Set(b.input.actions.map(a => String(a.label || '').toLowerCase().trim()));
  } else {
    const t = humanText(m.content)?.trim();
    const hidden = o.isMeta || o.isCompactSummary || fromApp(o);
    const button = t && st.btn?.has(t.toLowerCase().replace(/[.!?]+$/, ''));
    out.message = { content: !t ? '' : hidden && isTyped(t) ? 'x' : slimUserText(t, x => button || clear(x, o)) };
    if (t && out.message.content !== t) out.masked = 1; // never picked as the first prompt of the year
  }
  out.uuid = o.uuid; out.timestamp = o.timestamp;
  return out;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
// Lines end at \n only. (node:readline also splits at U+2028 and U+2029, which can stand inside a message.)
function* lines(f) {
  const fd = fs.openSync(f, 'r'), buf = Buffer.allocUnsafe(1 << 22);
  let carry = null, n;
  try {
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const data = carry ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let a = 0, b;
      while ((b = data.indexOf(10, a)) !== -1) { if (b > a) yield data.toString('utf8', a, b); a = b + 1; }
      carry = Buffer.from(data.subarray(a));
    }
    if (carry?.length) yield carry.toString('utf8');
  } finally { fs.closeSync(fd); }
}
const writeAtomic = (f, data) => { fs.writeFileSync(f + '.tmp', data, { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };

async function main() {
  fs.mkdirSync(DST, { recursive: true, mode: 0o700 }); fs.chmodSync(ROOT, 0o700);
  const man = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : { format: FORMAT, files: {}, first: {} };
  const todo = [];
  let live = 0;
  for (const f of walk(SRC)) {
    let st; try { st = fs.statSync(f); } catch { continue; }
    live++;
    const rel = path.relative(SRC, f), old = man.files[rel];
    if (!old || old.size !== st.size || !fs.existsSync(path.join(DST, rel + '.gz'))) todo.push({ f, rel, st, old });
  }
  // pass 1: which short messages are repeats, and the first prompt of each year
  const seen = new Map(), counts = new Map(), first = {};
  for (const { f } of todo) {
    if (/[\\/]subagents[\\/]/.test(f)) continue;
    for (const s of lines(f)) {
      if (!s.includes('"type":"user"') || s.includes('"tool_result"')) continue;
      let o; try { o = JSON.parse(s); } catch { continue; }
      if (o.type !== 'user' || o.isMeta || o.isCompactSummary || o.isSidechain || fromApp(o) || seen.has(o.uuid)) continue;
      seen.set(o.uuid, 1);
      const t = humanText(o.message?.content)?.trim();
      if (!isTyped(t)) continue;
      if ([...t].length <= REPEAT_MAX && !/\d/.test(t)) counts.set(repeatKey(t), (counts.get(repeatKey(t)) || 0) + 1);
      const y = new Date(o.timestamp).getFullYear();
      if (isProse(t) && (!first[y] || o.timestamp < first[y].ts)) first[y] = { ts: o.timestamp, uuid: o.uuid };
    }
  }
  man.repeats = [...new Set([...(man.repeats || []), ...[...counts].filter(([, n]) => n >= 3).map(([k]) => k)])];
  for (const [y, v] of Object.entries(first)) if (!man.first[y] || v.ts < man.first[y].ts) man.first[y] = v;
  const repeats = new Set(man.repeats), firstIds = new Set(Object.values(man.first).map(v => v.uuid));
  const clear = (t, o) => firstIds.has(o.uuid) || ([...t].length <= REPEAT_MAX && repeats.has(repeatKey(t)));
  // pass 2: write the slim copies
  let bytes = 0, kept = 0;
  for (const { f, rel, st, old } of todo) {
    const { bavail, bsize } = fs.statfsSync(ROOT);
    if (bavail * bsize < MIN_FREE) throw new Error('less than 1 GB free, archive stopped');
    const state = { cwd: null, btn: null }, out = [];
    for (const s of lines(f)) { const l = s && slimLine(s, state, clear); if (l) out.push(JSON.stringify(l)); }
    const dst = path.join(DST, rel + '.gz');
    if (old && out.length < old.lines) { kept++; continue; } // the original lost lines: the fuller copy stays
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    const z = gzipSync(out.join('\n'), { level: 9 });
    writeAtomic(dst, z); fs.utimesSync(dst, st.atime, st.mtime);
    bytes += z.length; man.files[rel] = { size: st.size, lines: out.length };
  }
  man.lastRun = new Date().toISOString();
  writeAtomic(MANIFEST, JSON.stringify(man));
  console.log(`${man.lastRun} archive ok: ${todo.length} of ${live} sessions updated (${(bytes / 1e6).toFixed(1)} MB), ${Object.keys(man.files).length} sessions in total${kept ? `, ${kept} older copies kept` : ''}`);
}
main().catch(e => {
  console.error(`${new Date().toISOString()} archive FAILED: ${e.message}`);
  if (process.platform === 'darwin' && !argv.includes('--quiet')) try { execFileSync('osascript', ['-e', 'display notification "The weekly archive did not run. See ~/claude-wrapped/archive.log" with title "Claude Wrapped"']); } catch {}
  process.exit(1);
});
