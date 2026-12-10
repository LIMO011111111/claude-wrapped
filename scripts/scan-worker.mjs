// Claude Wrapped: scans a batch of Claude Code session transcripts (.jsonl)
// and returns mergeable aggregates. Runs in a worker thread. Read-only.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { GAP_CAP_MS, categorize, dayKey, inc, wordCount, newAgg, scorePrompt, scoreReply, scoreShape, isProse, betterFirst } from './common.mjs';

const { files, year, mode, skip } = workerData; // mode 'uuids': list line ids only; otherwise full scan, skipping lines owned by another file

const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};

const BUILTIN_SLASH = new Set(['/clear', '/compact', '/model', '/config', '/help', '/resume', '/login', '/logout', '/cost', '/status',
  '/exit', '/quit', '/memory', '/permissions', '/doctor', '/init', '/mcp', '/hooks', '/agents', '/context', '/usage', '/rewind',
  '/effort', '/fast', '/vim', '/theme', '/terminal-setup', '/ide', '/add-dir', '/export', '/bug', '/feedback', '/release-notes',
  '/statusline', '/upgrade', '/plugin', '/plugins', '/output-style', '/todos', '/tasks', '/bashes', '/privacy-settings', '/rename',
  '/stats', '/insights', '/goal', '/loop', '/sandbox', '/btw', '/copy', '/skills', '/remote-control', '/install-github-app']);

const A = newAgg();
const YEAR_START = new Date(year, 0, 1).getTime();
const minuteMap = new Uint8Array(367 * 1440); // wall-clock minutes with any session active
const markMinutes = (from, to) => {
  let a = Math.max(0, Math.floor((from - YEAR_START) / 60000)), b = Math.min(minuteMap.length - 1, Math.floor((to - YEAR_START) / 60000));
  for (let i = a; i <= b; i++) minuteMap[i] = 1;
};
// cards template: how many sessions / subagents were active in each minute (pauses up to 10 minutes bridged)
const sessCount = new Uint16Array(minuteMap.length), subCount = new Uint16Array(minuteMap.length);
const minuteOf = ts => Math.floor((ts - YEAR_START) / 60000);
// Unattended time (rule of the reference script solo.py):
// evMin     minutes with a Claude Code event that is not a typed prompt (Claude's messages, tool results, commands), helper agents included
// promptTs  the times of typed prompts, to the millisecond
const promptTs = [], evMin = new Uint8Array(minuteMap.length);
const fileHashes = new Set(); // distinct files written, as 32-bit hashes; paths never leave the worker
const fnv = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0; return h; };
const countOf = (s, needle) => { let n = 0, i = 0; while ((i = s.indexOf(needle, i)) !== -1) { n++; i += needle.length; } return n; };
const seenMsgIds = new Set();
const seenPrompts = new Set();
// a test run or a build, as typed into the shell by Claude
const TEST_RE = /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|pytest|jest|vitest|go\s+test|cargo\s+test|node\s+--test|playwright\s+test|python3?\s+-m\s+(?:pytest|unittest)|swift\s+test|make\s+test|phpunit|rspec|mocha|deno\s+test)\b/;
const BUILD_RE = /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|next\s+build|vite\s+build|cargo\s+build|go\s+build|xcodebuild(?![^\n]*\btest\b)|swift\s+build|gradlew?\s+(?:build|assemble\w*)|mvn\s+(?:package|install|compile)|docker\s+(?:compose\s+)?build)\b/;

const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, actions: 0 });

function projectName(cwd) {
  if (!cwd) return null;
  // Worktrees live under <repo>/.claude/worktrees/<name>; credit the repo.
  const root = cwd.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
  return path.basename(root).replace(/[-_][0-9a-f]{6,}$/i, '') || null;
}

function humanText(content) {
  // Returns the human-typed text of a user message, or null for tool results / system noise.
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'tool_result') return null;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  if (!parts.length) return null;
  // Desktop app appends <system-reminder> blocks; keep the first block that is not system noise.
  const human = parts.filter(t => !t.trimStart().startsWith('<system-reminder>'));
  return human.length ? human.join('\n') : null;
}

// Calls cb(lineBuffer) for every non-empty line of a file (4 MB chunks, lines may span chunks).
function readLines(file, cb) {
  if (file.endsWith('.gz')) { // archived session (archive.mjs): small, read in one go
    const data = gunzipSync(fs.readFileSync(file));
    for (let start = 0; start < data.length;) { let nl = data.indexOf(10, start); if (nl === -1) nl = data.length; if (nl > start) cb(data.subarray(start, nl)); start = nl + 1; }
    return;
  }
  const fd = fs.openSync(file, 'r');
  const CHUNK = 1 << 22;
  const buf = Buffer.allocUnsafe(CHUNK);
  let carry = null;
  let pos = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let data = buf.subarray(0, n);
      if (carry) { data = Buffer.concat([carry, data]); carry = null; }
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl === -1) { carry = Buffer.from(data.subarray(start)); break; }
        if (nl > start) cb(data.subarray(start, nl));
        start = nl + 1;
      }
    }
    if (carry && carry.length) cb(carry);
  } finally { fs.closeSync(fd); }
}

const PREFIX = Buffer.from('{"type":"');
const UUID_KEY = Buffer.from('"uuid":"');
// Metadata lines start with {"type":"<kind>" and are not messages: only user/assistant lines count.
function isMessageLine(line) {
  if (line.length > 12 && line.compare(PREFIX, 0, PREFIX.length, 0, PREFIX.length) === 0) {
    const head = line.subarray(9, 24).toString('latin1');
    return head.startsWith('user"') || head.startsWith('assistant"');
  }
  return true;
}
// The line's own uuid is the last "uuid":" in it (it follows the message body). null when there is none.
function lineUuid(line) {
  const i = line.lastIndexOf(UUID_KEY);
  return i === -1 ? null : line.toString('latin1', i + 8, i + 44);
}

function processFile(file) {
  const isSub = /[\\/]subagents[\\/]/.test(file);
  const sessionId = path.basename(file).replace(/\.jsonl(\.gz)?$/, '');
  const project = file.split(/[\\/]projects[\\/]/)[1]?.split(/[\\/]/)[0] || 'unknown';
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  A.files++; A.bytes += stat.size;
  if (isSub) A.subagentFiles++;

  const S = {
    id: sessionId, project, cwd: null, start: 0, end: 0, activeMs: 0, prompts: 0, msgs: 0, tokens: 0,
    entry: null, text: '', textPrompts: 0, last: 0, days: new Set(), firstDay: null, spans: [],
    cspans: [], mins: new Set(), lastPrompt: 0, acts: 0, errRun: 0,
    cur: 0, // the time of the message line being read, 0 when it was a typed prompt
    btn: null,              // labels of the answer buttons Claude offered last (desktop app), or null
    kids: {}, kidTotal: 0,  // files touched per direct subfolder of the start folder (reads weigh 1, writes 3)
  };
  // minute ranges in which this file was active, lone events included (for the "at once" counts)
  const addC = (m0, m1) => { const n = S.cspans.length; if (n && m0 <= S.cspans[n - 1] + 1) S.cspans[n - 1] = Math.max(S.cspans[n - 1], m1); else S.cspans.push(m0, m1); };

  const touch = (ts, kind) => {
    if (!ts) return;
    const d = new Date(ts);
    if (d.getFullYear() !== year) return false;
    if (!S.start || ts < S.start) S.start = ts;
    if (ts > S.end) S.end = ts;
    if (S.last && ts > S.last) {
      const gap = ts - S.last;
      const add = Math.min(gap, GAP_CAP_MS);
      S.activeMs += add;
      if (!isSub) {
        day(dayKey(d)).minutes += add / 60000; markMinutes(ts - add, ts);
        // local change: remember this session's active minute ranges so project hours can be
        // counted the same way as the yearly total (overlapping sessions count once)
        const m0 = Math.floor((ts - add - YEAR_START) / 60000), m1 = Math.floor((ts - YEAR_START) / 60000);
        const n = S.spans.length;
        if (n && m0 <= S.spans[n - 1] + 1) S.spans[n - 1] = Math.max(S.spans[n - 1], m1); else S.spans.push(m0, m1);
      }
    }
    if (S.last && ts > S.last) {
      const add = Math.min(ts - S.last, GAP_CAP_MS);
      addC(minuteOf(ts - add), minuteOf(ts));
    } else addC(minuteOf(ts), minuteOf(ts));
    if (!isSub) S.mins.add(minuteOf(ts));
    S.cur = ts;
    if (ts > S.last) S.last = ts;
    if (!isSub && kind) S.days.add(dayKey(d));
    return true;
  };

  const skipSet = skip?.[file] ? new Set(skip[file]) : null; // lines another file owns (copied history)
  readLines(file, line => {
    S.cur = 0;
    handleLine(line, S, isSub, touch, skipSet);
    if (S.cur) { const m = minuteOf(S.cur); if (m >= 0 && m < evMin.length) evMin[m] = 1; } // a message line that was not a typed prompt
  });

  // the "at once" counts: every file adds 1 to each minute it was active
  const cnt = isSub ? subCount : sessCount;
  for (let i = 0; i < S.cspans.length; i += 2) for (let m = Math.max(0, S.cspans[i]), e = Math.min(cnt.length - 1, S.cspans[i + 1]); m <= e; m++) cnt[m]++;
  if (S.lastPrompt && S.acts > A.maxActsPerPrompt) A.maxActsPerPrompt = S.acts;
  if (isSub) { A.subagentMs += S.activeMs; return; }
  if (!S.start) return;
  // Session summary
  const sd = new Date(S.start);
  for (const k of S.days) day(k).sessions++;
  const cat = categorize(S.text);
  // the subfolder that got most of the file work; the main thread uses it when the start folder
  // turns out to be a collection folder that holds several projects
  let sub = null;
  for (const [name, w] of Object.entries(S.kids)) if (!sub || w > sub.w) sub = { name, w, total: S.kidTotal };
  A.sessions.push({
    sub, project: projectName(S.cwd) || S.project, cwd: S.cwd, start: S.start, end: S.end,
    activeMin: Math.round(S.activeMs / 60000), prompts: S.prompts, msgs: S.msgs, tokens: S.tokens,
    entry: S.entry, cat, weekday: sd.getDay(), spans: S.spans, kind: 'C', mins: [...S.mins].sort((a, b) => a - b),
  });
}

function handleLine(line, S, isSub, touch, skipSet) {
  if (!isMessageLine(line)) return;
  // Copied history (resumed or forked sessions): another file owns this line, so it is not counted here.
  if (skipSet) { const u = lineUuid(line); if (u && skipSet.has(u)) return; }
  const s = line.toString('utf8');
  // User lines that carry tool results can be huge; only their timestamp matters.
  if (s.includes('"tool_result"') && !s.includes('"type":"assistant"')) {
    const i = s.lastIndexOf('"timestamp":"');
    const ok = i !== -1 && touch(Date.parse(s.slice(i + 13, i + 37)), null) !== false;
    if (s.includes('[Request interrupted by user')) A.interrupts++;
    if (!ok) return;
    // failed actions: a key inside a JSON string would be escaped, so this only matches real is_error flags
    const res = countOf(s, '"type":"tool_result"'), err = countOf(s, '"is_error":true');
    A.toolResults += res; A.toolErrors += err;
    if (res && err >= res) { S.errRun += res; if (S.errRun > A.errorStreak) A.errorStreak = S.errRun; }
    else if (res) S.errRun = 0;
    return;
  }
  let o;
  try { o = JSON.parse(s); } catch { return; }
  if (o.type !== 'user' && o.type !== 'assistant') return;
  const ts = Date.parse(o.timestamp);
  if (!ts) return;
  if (!S.cwd && o.cwd) S.cwd = o.cwd;
  if (!S.entry && o.entrypoint) { S.entry = o.entrypoint; }
  const ok = touch(ts, o.type === 'user' ? 'prompt' : 'msg');
  if (!ok) return;
  const d = new Date(ts);
  const dk = dayKey(d);
  if (o.version && !isSub) A.versions[o.version] = 1;

  if (o.type === 'assistant') {
    const m = o.message || {};
    const model = m.model;
    if (!model || model === '<synthetic>') return;
    const id = m.id || o.uuid;
    const first = !seenMsgIds.has(id);
    if (first) {
      seenMsgIds.add(id);
      const u = m.usage || {};
      const mm = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      mm.msgs++;
      mm.input += u.input_tokens || 0;
      mm.output += u.output_tokens || 0;
      mm.cacheRead += u.cache_read_input_tokens || 0;
      mm.cacheWrite += u.cache_creation_input_tokens || 0;
      const tok = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      S.tokens += tok;
      day(dk).tokens += tok;
      A.webSearches += u.server_tool_use?.web_search_requests || 0;
      const ym = dk.slice(0, 7); (A.modelMonths[ym] ||= {})[model] = (A.modelMonths[ym][model] || 0) + (u.output_tokens || 0);
      if (!isSub) { A.assistantTurns++; S.msgs++; day(dk).msgs++; }
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'text' && typeof b.text === 'string') {
        if (!first && b.text.length < 5) continue;
        scoreReply(A, b.text);
      } else if (b.type === 'tool_use') {
        const name = b.name || 'unknown';
        const inp = b.input || {};
        if (name.startsWith('mcp__')) {
          const server = name.split('__')[1] || 'mcp';
          inc(A.mcp, server);
          inc(A.tools, 'MCP');
        } else inc(A.tools, name);
        day(dk).actions++;
        if (!isSub && S.lastPrompt) S.acts++;
        // answer buttons of the desktop app: remember their labels, so a click on one is not taken for a typed prompt
        if (!isSub && name.endsWith('__wrap_up')) {
          const acts = Array.isArray(inp.actions) ? inp.actions : [];
          S.btn = new Set(acts.map(a => String(a?.label || '').toLowerCase().trim()).filter(Boolean));
        }
        if (name === 'Skill' && inp.skill) inc(A.skills, String(inp.skill).replace(/^\//, ''));
        if ((name === 'Task' || name === 'Agent')) { A.subagentsSpawned++; inc(A.agentTypes, inp.subagent_type || 'general-purpose'); }
        if (name === 'WebFetch') A.webFetches++;
        if (name === 'WebSearch') A.webSearches++;
        if (name === 'TodoWrite') A.todoUpdates++;
        if (name === 'Bash' && typeof inp.command === 'string') {
          if (/\bgit\b[^\n]*\bcommit\b/.test(inp.command)) A.gitCommits++;
          if (/\bgit\b[^\n]*\bpush\b/.test(inp.command)) A.gitPushes++;
          if (/\bgit\b[^\n]*\breset\b[^\n]*--hard\b/.test(inp.command)) A.hardResets++;
          if (TEST_RE.test(inp.command)) A.testRuns++;
          if (BUILD_RE.test(inp.command)) A.builds++;
        }
        const fp = inp.file_path || inp.notebook_path || inp.path;
        if (typeof fp === 'string' && /^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) {
          const base = path.basename(fp).toLowerCase();
          const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
          const lang = LANGS[ext];
          if (lang) inc(A.langs, lang, name === 'Read' ? 1 : 3);
          if (name !== 'Read') fileHashes.add(inp.fh ?? fnv(fp)); // archived lines carry the hash instead of the path
          // which direct subfolder of the start folder was worked in (not for worktrees)
          if (!isSub && S.cwd && !/[\\/]\.claude[\\/]worktrees[\\/]/.test(S.cwd)) {
            const w = name === 'Read' ? 1 : 3;
            S.kidTotal += w;
            if (fp.startsWith(S.cwd + path.sep)) {
              const rest = fp.slice(S.cwd.length + 1), cut = rest.indexOf(path.sep);
              if (cut > 0 && !rest.startsWith('.')) inc(S.kids, rest.slice(0, cut), w);
            }
          }
        }
        if (name === 'Write' && typeof inp.content === 'string') A.linesWritten += inp.content.split('\n').length;
        if (name === 'Edit' && typeof inp.new_string === 'string') A.linesWritten += inp.new_string.split('\n').length;
      }
    }
    return;
  }

  // user
  if (!isSub && o.isCompactSummary) A.compactions++;
  if (isSub || o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return;
  const text = humanText(o.message?.content);
  if (text == null) return;
  const t = text.trim();
  if (!t) return;
  if (t.startsWith('[Request interrupted by user')) { A.interrupts++; return; }
  if (t.startsWith('<local-command') || t.startsWith('Caveat:') || t.startsWith('<task-notification') ||
      t.startsWith('<bash-') || t.startsWith('<user-memory')) return;
  if (t.startsWith('This session is being continued')) { A.compactions++; return; }
  const pid = o.promptId || o.uuid;
  if (pid && seenPrompts.has(pid + ':' + t.length)) return;
  if (pid) seenPrompts.add(pid + ':' + t.length);

  let prompt = t;
  const cmd = t.match(/<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/);
  if (cmd) {
    const name = cmd[1].startsWith('/') ? cmd[1] : '/' + cmd[1];
    A.slashPrompts++;
    if (!BUILTIN_SLASH.has(name)) inc(A.slash, name.slice(1));
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
    prompt = args ? args[1].trim() : '';
    if (!prompt) prompt = name;
  } else if (t.startsWith('<')) return; // other system wrappers
  // 09.12.2026: only typed messages are prompts.
  // 1. Sent by the app itself or by another session (newer logs say who sent a message).
  if (!cmd && ((o.origin?.kind && o.origin.kind !== 'human') || o.promptSource === 'system' || o.turnOrigin === 'peer' || o.turnOrigin === 'host_synthetic')) { A.autoPrompts++; return; }
  // 2. A click on an answer button: the text equals a label Claude offered just before.
  const offered = S.btn; S.btn = null;
  if (!cmd && offered && offered.has(t.toLowerCase().replace(/[.!?]+$/, ''))) {
    A.buttonReplies++;
    S.cur = 0; promptTs.push(ts); // the human was there: no unattended time across a click
    if (S.lastPrompt && S.acts > A.maxActsPerPrompt) A.maxActsPerPrompt = S.acts;
    S.acts = 0; S.lastPrompt = ts;
    return;
  }
  // a typed prompt, not an event; slash commands stay events for the unattended count, as in the reference
  if (!cmd && !o.isSidechain) { S.cur = 0; promptTs.push(ts); }

  A.prompts++; S.prompts++;
  if (S.lastPrompt && S.acts > A.maxActsPerPrompt) A.maxActsPerPrompt = S.acts;
  S.acts = 0; S.lastPrompt = ts;
  A.punch[d.getDay() * 24 + d.getHours()]++;
  day(dk).prompts++;
  A.hours[d.getHours()]++;
  A.weekdays[d.getDay()]++;
  if (o.entrypoint) inc(A.entrypoints, o.entrypoint);
  const words = scorePrompt(A, prompt);
  scoreShape(A, prompt, !!o.masked);
  
  if (S.textPrompts < 3) { S.text += ' ' + prompt.slice(0, 1500); S.textPrompts++; }
  const snippet = prompt.replace(/\s+/g, ' ').slice(0, 160);
  A.firstPrompt = betterFirst(A.firstPrompt, { ts, text: snippet, project: projectName(S.cwd), prose: !o.masked && isProse(prompt) });
  if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
}

if (mode === 'uuids') {
  // First pass: report the line ids of each file, so the main thread can give every id one owner file.
  const ids = {};
  for (const f of files) {
    const list = ids[f] = [];
    try { readLines(f, line => { if (!isMessageLine(line)) return; const u = lineUuid(line); if (u) list.push(u); }); } catch (e) { /* skip unreadable file */ }
  }
  parentPort.postMessage({ ids });
} else {
  for (const f of files) {
    try { processFile(f); } catch (e) { /* skip unreadable file */ }
    parentPort.postMessage({ progress: 1 });
  }
  A.filesTouched = fileHashes.size;
  parentPort.postMessage({ done: A, minuteMap, sessCount, subCount, evMin, promptTs: Float64Array.from(promptTs), fileHashes: [...fileHashes] });
}
