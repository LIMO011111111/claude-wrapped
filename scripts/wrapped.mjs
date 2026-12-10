#!/usr/bin/env node
// Claude Wrapped: reads your local Claude Code history and builds a
// Wrapped-style story page. Everything stays on this computer.
//
//   node wrapped.mjs [--year 2026] [--name Alex] [--chat <claude.ai export .zip or folder>] [--out <dir>] [--template cards|classic] [--archive <dir>] [--no-open]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { scanChatExport } from './chat-export.mjs';
import { isProse, betterFirst } from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const CHAT = (v => (v && v !== true ? String(v) : null))(arg('chat', null));
const OUT_DIR = path.resolve(String(arg('out', path.join(os.homedir(), 'claude-wrapped'))));
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
// archive.mjs keeps slim copies of sessions that Claude Code deletes; they are read when the original is gone
const ARCHIVE_DIR = path.resolve(String(arg('archive', path.join(os.homedir(), 'claude-wrapped', 'archive'))), 'projects');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');
// cards: one scrolling column of story cards (default). classic: the original tap-through story with music.
const TEMPLATE = String(arg('template', 'cards'));
if (!['cards', 'classic'].includes(TEMPLATE)) { log(`Unknown --template ${TEMPLATE}. Use cards or classic.`); process.exit(2); }

// ---------- find transcripts ----------
const projectsDir = path.join(CLAUDE_DIR, 'projects');
if (!fs.existsSync(projectsDir) && !fs.existsSync(ARCHIVE_DIR) && !CHAT) {
  log(`No Claude Code history found at ${projectsDir}. Run some Claude Code sessions first, or pass --chat <your claude.ai export zip>.`);
  process.exit(2);
}
function walk(dir, out) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.gz')) {
      try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() >= YEAR) out.push({ p, size: st.size }); } catch {}
    }
  }
  return out;
}
const groups = [];
const projectFolders = new Set([projectsDir, ARCHIVE_DIR].flatMap(r => fs.existsSync(r) ? fs.readdirSync(r, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) : []));
let archivedFiles = 0;
for (const name of projectFolders) {
  const files = walk(path.join(projectsDir, name), []);
  for (const f of walk(path.join(ARCHIVE_DIR, name), [])) {
    if (fs.existsSync(path.join(projectsDir, path.relative(ARCHIVE_DIR, f.p).replace(/\.gz$/, '')))) continue; // the original is still here
    files.push(f); archivedFiles++;
  }
  if (files.length) groups.push({ files, size: files.reduce((a, f) => a + f.size, 0) });
}
const totalFiles = groups.reduce((a, g) => a + g.files.length, 0);
const totalBytes = groups.reduce((a, g) => a + g.size, 0);
if (totalFiles) log(`Claude Wrapped ${YEAR}: reading ${totalFiles} session files (${(totalBytes / 1e9).toFixed(2)} GB) from ${projectsDir}${archivedFiles ? `, ${archivedFiles} of them from the archive` : ''}`);
const noHistory = () => {
  log(`\nNo Claude Code sessions from ${YEAR} were found on this computer, so there's nothing to wrap yet.`);
  log(`Use Claude Code for a few days and run this again. Older years: add --year ${YEAR - 1}. Claude app user? Export your data from claude.ai (Settings > Privacy > Export data) and add --chat <the zip>.`);
  process.exit(2);
};
if (!totalFiles && !CHAT) noHistory();

// ---------- scan in parallel (one project folder never splits across workers) ----------
const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, groups.length));
const buckets = Array.from({ length: nWorkers }, () => ({ files: [], size: 0 }));
groups.sort((a, b) => b.size - a.size);
for (const g of groups) { const b = buckets.reduce((m, x) => (x.size < m.size ? x : m)); b.files.push(...g.files.map(f => f.p)); b.size += g.size; }

const t0 = Date.now();
// Pass 1: every line id (uuid) gets one owner file, the first in sorted path order. A resumed or
// forked session copies the old history into a new file; only the owner counts those lines.
const allFiles = groups.flatMap(g => g.files.map(f => f.p)).sort();
const rank = new Map(allFiles.map((f, i) => [f, i]));
const idParts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
  const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year: YEAR, mode: 'uuids' } });
  w.on('message', m => { if (m.ids) resolve(m.ids); });
  w.on('error', reject);
})));
const idsByFile = Object.assign({}, ...idParts);
const owner = new Map(); // uuid -> rank of the owning file
for (const f of allFiles) for (const u of idsByFile[f] || []) if (!owner.has(u)) owner.set(u, rank.get(f));
const skipByFile = {}; let copiedLines = 0;
for (const f of allFiles) { const r = rank.get(f), sk = (idsByFile[f] || []).filter(u => owner.get(u) !== r); if (sk.length) { skipByFile[f] = sk; copiedLines += sk.length; } }
owner.clear();
if (totalFiles) log(`  ${copiedLines.toLocaleString()} copied lines from resumed or forked sessions are counted once (${((Date.now() - t0) / 1000).toFixed(1)}s)`);

let doneFiles = 0, lastPct = 0;
const wall = new Uint8Array(367 * 1440);
const sessAt = new Uint16Array(wall.length), subAt = new Uint16Array(wall.length), evAt = new Uint8Array(wall.length), fileHashes = new Set();
const promptStamps = []; // Float64Arrays of typed prompt times, from the workers and the chat export
const parts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
  const skip = {}; for (const f of b.files) if (skipByFile[f]) skip[f] = skipByFile[f];
  const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year: YEAR, skip } });
  w.on('message', m => {
    if (m.progress) {
      doneFiles++;
      const pct = Math.floor((doneFiles / totalFiles) * 10) * 10;
      if (pct > lastPct) { lastPct = pct; log(`  ${pct}%`); }
    } else if (m.done) {
      for (let i = 0; i < wall.length; i++) { wall[i] |= m.minuteMap[i]; sessAt[i] += m.sessCount[i]; subAt[i] += m.subCount[i]; evAt[i] |= m.evMin[i]; }
      promptStamps.push(m.promptTs);
      for (const h of m.fileHashes) fileHashes.add(h);
      resolve(m.done);
    }
  });
  w.on('error', reject);
})));
if (totalFiles) log(`  scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---------- merge ----------
const MAX_KEYS = new Set(['longestChars', 'errorStreak', 'maxActsPerPrompt']);
function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (MAX_KEYS.has(k)) acc[k] = Math.max(acc[k] || 0, v || 0);
    else if (k === 'shortest') { if (v && (!acc[k] || v.chars < acc[k].chars)) acc[k] = { ...v }; else if (v && v.chars === acc[k].chars) acc[k].count += v.count; }
    else if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') acc[k] = betterFirst(acc[k], v);
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else { const t = (acc[k][kk] ||= {}); for (const [a, b] of Object.entries(vv)) t[a] = (t[a] || 0) + b; }
      }
    }
  }
  return acc;
}
const A = parts.reduce(mergeAgg, {});
if (fileHashes.size) A.filesTouched = fileHashes.size; // distinct across workers, not summed
A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {};

// ---------- older activity Claude Code keeps outside transcripts ----------
// history.jsonl (typed prompts) and stats-cache.json (/stats daily totals) often reach further back.
const pad = n => (n < 10 ? '0' + n : '' + n);
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const transcriptDays = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
let extraDays = 0, extraPrompts = 0;
try {
  const lines = fs.readFileSync(path.join(CLAUDE_DIR, 'history.jsonl'), 'utf8').split('\n');
  for (const l of lines) {
    if (!l) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const d = new Date(o.timestamp);
    if (d.getFullYear() !== YEAR) continue;
    const k = dayKey(d);
    if (transcriptDays.has(k)) continue;
    const t = String(o.display || '').trim();
    if (!t) continue;
    const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    dd.prompts++; A.prompts++; extraPrompts++;
    A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
    (A.punch ||= new Array(168).fill(0))[d.getDay() * 24 + d.getHours()]++;
    A.firstPrompt = betterFirst(A.firstPrompt, { ts: d.getTime(), text: t.replace(/\s+/g, ' ').slice(0, 160), project: o.project ? path.basename(o.project) : null, prose: isProse(t) });
  }
} catch {}
try {
  const sc = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'stats-cache.json'), 'utf8'));
  for (const a of sc.dailyActivity || []) {
    if (!a.date?.startsWith(String(YEAR)) || transcriptDays.has(a.date)) continue;
    const dd = (A.days[a.date] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    if (!dd.sessions && a.sessionCount) { dd.sessions = a.sessionCount; A.extraSessions = (A.extraSessions || 0) + a.sessionCount; }
    if (!dd.msgs && a.messageCount) dd.msgs = Math.round(a.messageCount / 2);
  }
} catch {}
for (const k of Object.keys(A.days)) if (!transcriptDays.has(k)) extraDays++;
// Claude Code coverage, before chats fill in the rest of the year.
const codeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();

// Claude Code prompts per month, taken before the chat export is merged in.
const monthsCode = new Array(12).fill(0);
for (const [k, v] of Object.entries(A.days)) if (k.startsWith(String(YEAR))) monthsCode[Number(k.slice(5, 7)) - 1] += v.prompts || 0;
let monthsChat = new Array(12).fill(0), monthsCowork = new Array(12).fill(0);

// ---------- claude.ai chat export (optional) ----------
let codeWallMin = 0; for (let i = 0; i < wall.length; i++) codeWallMin += wall[i]; // Claude Code only, before chats join
const hoursBySource = { code: Math.round(codeWallMin / 60) }; // active hours per product, same rule as the total
let chat = null, cowork = null;
if (CHAT) {
  try {
    const t1 = Date.now();
    const r = scanChatExport(CHAT, YEAR);
    if (!r.chat.conversations && !r.cowork) {
      // The file was read but nothing in it was usable: say why instead of building an empty chat slide.
      const sn = r.seen, yrs = Object.keys(sn.years).sort().reverse();
      if (!sn.conversations) log(`\nThe chat export has no conversations in it.`);
      else if (!sn.inYear && yrs.length) log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats, but none from ${YEAR}. It has chats from ${yrs.join(', ')}. Try --year ${yrs[0]}.`);
      else {
        log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats and ${sn.messages.toLocaleString()} messages, but none could be read as your prompts. The export format may have changed.`);
        log(`  chat fields: ${(sn.convKeys || []).join(', ') || 'none'}`);
        log(`  message fields: ${(sn.msgKeys || []).join(', ') || 'none'}`);
      }
      throw new Error('nothing to add from it');
    }
    mergeAgg(A, r.agg);
    for (let i = 0; i < wall.length; i++) wall[i] |= r.minuteMap[i];
    promptStamps.push(Float64Array.from(r.promptTs));
    hoursBySource.chat = r.chatHours; hoursBySource.cowork = r.cowork ? r.cowork.activeHours : 0;
    chat = r.chat.conversations ? r.chat : null; cowork = r.cowork; // a Cowork-only export has no chat block
    monthsChat = r.months.chat; monthsCowork = r.months.cowork;
    log(`  chat export: ${r.chat.conversations.toLocaleString()} chats${cowork ? ` and ${cowork.sessions.toLocaleString()} Cowork sessions` : ''} from ${YEAR} read in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  } catch (e) {
    log(`\nCouldn't read the chat export: ${e.message}`);
    if (!totalFiles) process.exit(2);
    log('Continuing with your Claude Code history only.');
  }
}
if (!A.prompts) noHistory();

// ---------- unattended time (rule of the reference script solo.py) ----------
const Y0 = new Date(YEAR, 0, 1).getTime();
const joinSorted = list => { let n = 0; for (const a of list) n += a.length; const out = new Float64Array(n); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out.sort(); };
// Unattended: a minute counts when Claude Code has an event in it (any session or helper agent, typed prompts aside)
// and the last typed prompt in any product, chat export included, is more than 10 minutes before that minute.
// The longest stretch strings together minutes more than 30 minutes after the last prompt, across gaps of 5 minutes or less.
let unattMin = 0, unattRun = null;
{
  const ps = joinSorted(promptStamps);
  let j = 0, lp = -Infinity, st = -1, prev = -1;
  for (let i = 0; i < evAt.length; i++) {
    if (!evAt[i]) continue;
    const t0 = Y0 + i * 60000;
    while (j < ps.length && ps[j] < t0 + 60000) lp = ps[j++];
    const gap = t0 - lp;
    if (gap > 10 * 60000) unattMin++;
    if (gap > 30 * 60000) {
      if (st < 0 || i - prev > 5) st = i;
      prev = i;
      if (!unattRun || i - st + 1 > unattRun.minutes) unattRun = { minutes: i - st + 1, startMin: st };
    }
  }
}

// ---------- models & value ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function prettyModel(id) {
  const s = id.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
  let m = s.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (m) return { family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}` };
  m = s.match(/^(\d+)(?:-(\d))?-(opus|sonnet|haiku)/);
  if (m) return { family: m[3], ver: Number(m[1] + '.' + (m[2] || 0)), name: `${cap(m[3])} ${m[1]}${m[2] ? '.' + m[2] : ''}` };
  return { family: 'other', ver: 0, name: id };
}
// USD per million tokens: [input, output, cache read]. Cache writes are billed at 1.25x input.
function price(family, v) {
  switch (family) {
    case 'fable': case 'mythos': return v >= 5.2 ? [8, 40, 0.2] : v >= 5.1 ? [10, 50, 0.25] : [10, 50, 1];
    case 'opus': return v >= 5.5 ? [4, 20, 0.2] : v >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return v >= 5.5 ? [2, 10, 0.1] : v >= 5 ? [2, 10, 0.2] : [3, 15, 0.3];
    case 'haiku': return v >= 5.5 ? [0.1, 0.5, 0.01] : v >= 4.5 ? [1, 5, 0.1] : v >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03];
    default: return [3, 15, 0.3];
  }
}
const modelRows = {};
let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0;
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const [pi, po, pr] = price(pm.family, pm.ver);
  const cost = (m.input * pi + m.output * po + m.cacheRead * pr + m.cacheWrite * pi * 1.25) / 1e6;
  usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead; tokCW += m.cacheWrite;
  const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs; r.tokens += m.input + m.output + m.cacheRead + m.cacheWrite; r.output += m.output; r.usd += cost;
}
const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows).sort((a, b) => b.msgs - a.msgs)
  .map(r => ({ ...r, share: r.msgs / totalMsgs, usd: Math.round(r.usd) }));

// ---------- days, streaks, time ----------
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, run = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const d = new Date(k + 'T12:00:00');
  run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
  if (run > longest) { longest = run; longestEnd = k; }
  prev = d;
}
const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0); // Claude-time, parallel sessions add up
let wallMinutes = 0; const wallByDay = {};
for (let i = 0; i < wall.length; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
const tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
const longestSession = sessionsMain.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

// ---------- projects, use cases, tools ----------
const projMap = {};
// 09.12.2026: a collection folder is a start folder that has other start folders inside it
// (e.g. ~/Documents/ClaudeCode with one project per subfolder). A session started there is
// credited to the subfolder where at least half of its file work happened.
const startFolders = [...new Set(sessionsMain.map(s => s.cwd).filter(Boolean))];
const isCollection = dir => startFolders.some(f => f.startsWith(dir + path.sep));
const collectionCache = {};
for (const s of sessionsMain) {
  let name = s.project || 'unknown';
  if (s.cwd && s.sub && s.sub.w >= 6 && s.sub.w / s.sub.total >= 0.5 && (collectionCache[s.cwd] ??= isCollection(s.cwd))) name = s.sub.name;
  const p = (projMap[name] ||= { name, minutes: 0, summedMinutes: 0, sessions: 0, prompts: 0, map: new Uint8Array(wall.length) });
  p.summedMinutes += s.activeMin; p.sessions++; p.prompts += s.prompts;
  // local change: project hours are wall-clock, like the yearly total. Sessions running side
  // by side in one project count once. The original added every session up, so one project
  // could show more hours than the whole year.
  const sp = s.spans || [];
  if (!sp.length) p.extra = (p.extra || 0) + s.activeMin; // e.g. chats from an export
  for (let i = 0; i < sp.length; i += 2) for (let m = Math.max(0, sp[i]); m <= Math.min(wall.length - 1, sp[i + 1]); m++) p.map[m] = 1;
}
for (const p of Object.values(projMap)) { let n = 0; for (let i = 0; i < p.map.length; i++) n += p.map[i]; p.minutes = n + (p.extra || 0); delete p.map; }
const projects = Object.values(projMap).sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);
const caseMap = {};
for (const s of sessionsMain) { const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
// 09.12.2026: the top lists leave out what the desktop app does on its own: its ccd_* servers
// (task list, session and window control) and the hand-back event of a helper agent.
// The totals above still count them, like TodoWrite counts for terminal users.
const INTERNAL_MCP = /^ccd_/;
const mcpShown = Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !INTERNAL_MCP.test(k) && !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k)));
const internalMcpCalls = Object.entries(A.mcp || {}).filter(([k]) => INTERNAL_MCP.test(k)).reduce((a, [, n]) => a + n, 0);
const toolsShown = { ...(A.tools || {}) };
delete toolsShown.SubagentHandback;
if (toolsShown.MCP) { toolsShown.MCP -= internalMcpCalls; if (toolsShown.MCP <= 0) delete toolsShown.MCP; }
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

// ---------- percentile (estimate) ----------
// Benchmark: Anthropic's Claude Code cost docs say the average is about $13 per developer per
// active day, under $30 for 90% of users. Modeled as a log-normal with median $8.33, sigma 1.0.
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const perDay = usd / tokenDays;
const topRaw = perDay > 0 ? (1 - phi((Math.log(perDay) - Math.log(8.33)) / 1.0)) * 100 : 100;
const BUCKETS = [0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const topPct = BUCKETS.find(b => topRaw <= b) ?? null;

// ---------- personality ----------
const T = A.tools || {};
const builds = (T.Edit || 0) + (T.Write || 0) + (T.MultiEdit || 0) + (T.NotebookEdit || 0);
const reads = (T.Read || 0) + (T.Grep || 0) + (T.Glob || 0) + (T.WebFetch || 0) + (T.WebSearch || 0) + (T.LS || 0);
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length);
const activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => (caseMap[name]?.prompts || 0) / caseTotal;
const traits = {
  build: builds / Math.max(1, builds + reads),
  night: share(21, 4),
  early: share(5, 10),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 3),
  marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  toolsmith: clamp((((T.Skill || 0) + (T.MCP || 0)) / Math.max(1, toolTotal)) / 0.08 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
  shipper: clamp((A.gitCommits || 0) / activeDaysN / 3),
  research: reads / Math.max(1, builds + reads),
  variety: clamp(projects.length / 25),
  speed: clamp(sessionsN / activeDaysN / 8),
};
const ARCHETYPES = [
  { key: 'architect', name: 'The Architect', score: traits.build * 0.6 + traits.marathon * 0.4, colors: ['#FF6B35', '#FFD23F'],
    tagline: 'You came to build, and you built a lot.', desc: 'Most of your Claude time went into making things: new files, big edits, whole systems. You think in blueprints and let Claude lay the bricks.' },
  { key: 'owl', name: 'The Night Owl', score: traits.night * 1.6, colors: ['#5B2EFF', '#00E5FF'],
    tagline: 'Your best ideas show up after dark.', desc: 'A big share of your prompts landed after 9 PM. While everyone else slept, you and Claude were shipping.' },
  { key: 'lark', name: 'The Early Bird', score: traits.early * 1.4, colors: ['#FFB703', '#FF5D8F'],
    tagline: 'Coffee, then Claude.', desc: 'You get your best work done before most people open their laptops. Your mornings are where the magic happens.' },
  { key: 'delegator', name: 'The Delegator', score: traits.delegate * 1.1, colors: ['#00C2A8', '#B4FF39'],
    tagline: 'Why do it alone when you can run a team?', desc: 'You spun up subagents like a manager with an unlimited hiring budget. You run Claude like a team, not a chat.' },
  { key: 'shipper', name: 'The Shipper', score: traits.shipper, colors: ['#FF3D71', '#FFC93C'],
    tagline: 'If it is not committed, it did not happen.', desc: 'Your sessions end in commits. You treat Claude as a teammate who has to get things out the door.' },
  { key: 'toolsmith', name: 'The Toolsmith', score: traits.toolsmith * 0.9, colors: ['#7B2FF7', '#F72585'],
    tagline: 'You built the tools that build the things.', desc: 'Skills, slash commands, and connectors run your workflow. You have turned Claude into your own custom machine.' },
  { key: 'marathoner', name: 'The Marathoner', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'You do not start a session. You move in.', desc: 'Your sessions run long and deep. Once you pick up a problem, you stay with it until it is done.' },
  { key: 'speedrunner', name: 'The Speedrunner', score: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, colors: ['#FF006E', '#3A86FF'],
    tagline: 'In, done, next.', desc: 'Lots of short, sharp sessions. You know exactly what you want, you ask for it, and you move on.' },
  { key: 'wordsmith', name: 'The Wordsmith', score: caseShare('Writing & content') * 1.8, colors: ['#E63946', '#F1FAEE'],
    tagline: 'Your keyboard has a voice.', desc: 'Scripts, posts, emails, and outlines. Claude was your writing partner more than your coding partner.' },
  { key: 'detective', name: 'The Detective', score: caseShare('Fixing bugs') * 1.8 + traits.research * 0.15, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'No bug survives you.', desc: 'You spent the year hunting down what was broken and why. Error messages do not scare you. They tell you where to look.' },
  { key: 'explorer', name: 'The Explorer', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'A new project every time you blink.', desc: 'You bounced across more projects than most people touch in a career. Curiosity is your operating system.' },
  { key: 'diplomat', name: 'The Diplomat', score: traits.polite * 0.8, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Manners, even with machines.', desc: 'You said please and thank you more than almost anyone. When the AI takes over, you are on the safe list.' },
];
const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'B' : 'R',
  (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'O' : 'L',
  medianSession >= 20 ? 'M' : 'Q',
].join('');
const codeLegend = {
  B: ['Builder', 'You write more than you read.'], R: ['Reader', 'You explore before you touch anything.'],
  D: ['Delegator', 'You hand work to subagents.'], S: ['Solo', 'You and Claude, one on one.'],
  O: ['Owl', 'You peak late.'], L: ['Lark', 'You peak early.'],
  M: ['Marathon', 'Long, deep sessions.'], Q: ['Quick', 'Short, sharp sessions.'],
};

// ---------- name ----------
let name = arg('name', null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const firstDay = activeDayKeys[0] || null;
const yearStart = `${YEAR}-01-01`;
const codeFirstDay = codeDayKeys[0] || null;
const coverageGap = codeFirstDay ? Math.round((new Date(codeFirstDay) - new Date(yearStart)) / 864e5) : 0;

// ---------- skills (local change, 04.12.2026) ----------
// A skill reaches the log two ways: Claude calls the Skill tool, or the user types it as a
// slash command. The original counted only the first, so typed skills never showed up.
// Both are added here. Skills of a plugin that repeats its own name ("egm:egm-review",
// "egm:egm-draft") are grouped as one family ("egm"), together with "<family>-…" commands.
const NOT_A_SKILL = new Set(['reload-plugins', 'autocompact', 'mods', 'agent-list']);
const famOf = n => { const m = /^([\w-]+):\1-/.exec(n); return m ? m[1] : null; };
const skillSources = [A.skills || {}, A.slash || {}];
const families = new Set();
for (const src of skillSources) for (const n of Object.keys(src)) { const f = famOf(n); if (f) families.add(f); }
const skillAll = {}, skillParts = {};
for (const src of skillSources) for (const [n, c] of Object.entries(src)) {
  if (NOT_A_SKILL.has(n)) continue;
  let f = famOf(n);
  if (!f) for (const fam of families) if (n.startsWith(fam + '-')) f = fam;
  const key = f || n;
  skillAll[key] = (skillAll[key] || 0) + c;
  if (f) { (skillParts[f] ||= {}); skillParts[f][n] = (skillParts[f][n] || 0) + c; }
}

// ---------- cards template additions (04.12.2026) ----------
// Everything here is counts and minute positions. Times are local wall-clock, written as "YYYY-MM-DDTHH:MM".
const at = i => { const d = new Date(Y0 + i * 60000); return `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const peakOf = arr => { let best = 0, idx = -1; for (let i = 0; i < arr.length; i++) if (arr[i] > best) { best = arr[i]; idx = i; } return best ? { count: best, at: at(idx) } : null; };
const hoursByMonth = new Array(12).fill(0);
for (const [k, v] of Object.entries(wallByDay)) if (k.startsWith(String(YEAR))) hoursByMonth[Number(k.slice(5, 7)) - 1] += v;
const dayHours = Object.entries(wallByDay).map(([k, v]) => [k, v / 60]).sort((a, b) => b[1] - a[1]);
// busiest day, minute by minute: one row per session, runs of active minutes, gaps under 5 minutes closed
let dayTimeline = null;
if (biggest) {
  const [y, mo, dd] = biggest.split('-').map(Number);
  const off = Math.round((new Date(y, mo - 1, dd).getTime() - Y0) / 60000);
  const rows = [];
  for (const s of A.sessions) {
    const mins = (s.mins || []).filter(m => m >= off && m < off + 1440).map(m => m - off);
    if (!mins.length) continue;
    const runs = [];
    for (const m of mins) { const r = runs.at(-1); if (r && m - (r[0] + r[1] - 1) < 5) r[1] = m - r[0] + 1; else runs.push([m, 1]); }
    rows.push({ kind: s.kind || 'C', runs });
  }
  rows.sort((a, b) => a.runs[0][0] - b.runs[0][0]);
  dayTimeline = { date: biggest, actions: A.days[biggest].actions || 0, rows: rows.slice(0, 60), more: Math.max(0, rows.length - 60) };
}
for (const s of A.sessions) delete s.mins;
// model eras: the model that wrote the most output tokens, month by month (Claude Code only)
const modelEras = Object.keys(A.modelMonths || {}).filter(k => k.startsWith(String(YEAR))).sort().map(ym => {
  const by = {};
  for (const [id, out] of Object.entries(A.modelMonths[ym])) { const n = prettyModel(id).name; by[n] = (by[n] || 0) + out; }
  const tot = Object.values(by).reduce((a, b) => a + b, 0);
  const [name, out] = Object.entries(by).sort((a, b) => b[1] - a[1])[0] || [null, 0];
  return tot && name ? { month: ym, model: name, share: Math.round(out / tot * 100) } : null;
}).filter(Boolean);
const shortest = A.shortest || null;
const hrsArr = A.hours || [];
const nightShare = Math.round([23, 0, 1, 2, 3, 4].reduce((a, h) => a + (hrsArr[h] || 0), 0) / (hrsArr.reduce((a, b) => a + b, 0) || 1) * 100);

const data = {
  version: 1, year: YEAR, name, generatedAt: new Date().toISOString(),
  coverage: { firstDay, lastDay: activeDayKeys.at(-1) || null, codeFirstDay, partial: coverageGap > 20, fromHistoryDays: extraDays, files: totalFiles, chat: !!chat },
  totals: {
    sessions: sessionsMain.length + (A.extraSessions || 0), prompts: A.prompts || 0, replies: A.assistantTurns || 0,
    activeHours: Math.round(wallMinutes / 60), minutes: Math.round(wallMinutes), claudeHours: Math.round(activeMinutes / 60), activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR + tokCW, input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW,
    claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0, linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0, subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0, webFetches: A.webFetches || 0, toolCalls: toolTotal, projects: projects.length,
    versions: Object.keys(A.versions || {}).length, medianSessionMin: medianSession,
    buttonReplies: A.buttonReplies || 0, autoPrompts: A.autoPrompts || 0,
    chats: chat?.conversations || 0, codeSessions: sessionsMain.filter(s => s.entry !== 'claude.ai').length,
  },
  chat,
  cowork,
  value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6),
  projects: projects.slice(0, 5).map(p => ({ name: p.name, hours: Math.round(p.minutes / 6) / 10, summedHours: Math.round(p.summedMinutes / 6) / 10, sessions: p.sessions, prompts: p.prompts })),
  skills: top(skillAll, 5), skillParts, skillsToolOnly: top(A.skills, 5), slash: top(A.slash, 5), tools: top(toolsShown, 8),
  mcp: top(mcpShown, 5), agentTypes: top(A.agentTypes, 5),
  langs, useCases: useCases.slice(0, 8),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
  longestSession: longestSession ? { project: longestSession.project, minutes: longestSession.activeMin, date: dayKey(new Date(longestSession.start)), prompts: longestSession.prompts } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0, greatQuestion: A.greatQuestion || 0, please: A.please || 0, thanks: A.thanks || 0,
    sorry: A.sorry || 0, swears: A.swears || 0, pushback: A.pushback || 0, interrupts: A.interrupts || 0, allCaps: A.allCaps || 0,
    questions: A.questions || 0, wow: A.wow || 0,
  },
  firstPrompt: A.firstPrompt ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: A.firstPrompt.project } : null,
  entrypoints: A.entrypoints || {},
  // cards template additions
  months: { code: monthsCode, cowork: monthsCowork, chat: monthsChat, hours: hoursByMonth.map(m => Math.round(m / 6) / 10) },
  punch: A.punch || new Array(168).fill(0), // prompts per weekday (0 = Sunday) times 24 + hour
  days: { longest: dayHours[0] ? { date: dayHours[0][0], hours: Math.round(dayHours[0][1] * 10) / 10 } : null, over8h: dayHours.filter(d => d[1] > 8).length },
  parallel: { sessions: peakOf(sessAt), subagents: peakOf(subAt) },
  hoursBySource, // active hours per product, same rule as totals.activeHours; chat and cowork only with --chat
  dayTimeline,
  modelEras,
  repeats: Object.entries(A.repeats || {}).filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([text, count]) => ({ text, count })),
  extremes: { longestChars: A.longestChars || 0, shortestChars: shortest?.chars || 0, shortestCount: shortest?.count || 0, shortestText: shortest?.text || null },
  autonomy: {
    subagentHours: Math.round((A.subagentMs || 0) / 36e5), filesWritten: A.filesTouched || 0, testRuns: A.testRuns || 0, builds: A.builds || 0,
    maxActionsPerPrompt: A.maxActsPerPrompt || 0, unattendedHours: Math.round(unattMin / 6) / 10,
    longestUnattended: unattRun ? { minutes: unattRun.minutes, start: at(unattRun.startMin) } : null,
  },
  failures: { toolErrors: A.toolErrors || 0, toolResults: A.toolResults || 0, longestErrorStreak: A.errorStreak || 0, compactions: A.compactions || 0, hardResets: A.hardResets || 0, retries: A.retries || 0 },
  nightShare,
  bashCommands: (A.tools || {}).Bash || 0,
  personality: { key: persona.key, name: persona.name, tagline: persona.tagline, desc: persona.desc, colors: persona.colors, runnerUp: runnerUp.name,
    code, legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Builder', value: traits.build }, { label: 'Night owl', value: traits.night },
      { label: 'Delegator', value: traits.delegate }, { label: 'Marathoner', value: traits.marathon },
    ] },
};

// Duel code: a short, share-safe summary (numbers and a first name, no prompts, no project names) that friends can paste
// into a duel page to compare. Format: "CW1:" + base64url(JSON) with one-letter keys. Key z (24 hourly prompt counts) feeds the night-shift league.
{
  const hrs = A.hours || [], hrSum = hrs.reduce((a, b) => a + b, 0) || 1;
  const late = [23, 0, 1, 2, 3, 4].reduce((a, h) => a + (hrs[h] || 0), 0);
  const duel = {
    n: String(name || 'Anon').slice(0, 18), h: data.totals.activeHours, p: data.totals.prompts, a: data.totals.toolCalls,
    l: data.totals.linesWritten, g: data.totals.subagents, d: data.totals.activeDays, k: data.totals.longestStreak || 0,
    b: data.biggestDay?.prompts || 0, i: data.receipts.interrupts, o: Math.round(late / hrSum * 100), u: data.value.usd, c: code,
    // night-shift league: prompts per local hour of the day, 0 to 23. Counts only, no times of day of any single prompt.
    z: Array.from({ length: 24 }, (_, h) => hrs[h] || 0),
  };
  data.duelCode = 'CW1:' + Buffer.from(JSON.stringify(duel), 'utf8').toString('base64url');
}

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const inline = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
let html;
if (TEMPLATE === 'cards') {
  // The cards page carries no logos; only the data is inlined.
  html = fs.readFileSync(path.join(SKILL, 'assets', 'template-cards.html'), 'utf8').replace('/*__WRAPPED_DATA__*/null', () => inline);
} else {
  const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
  const b64 = f => fs.readFileSync(path.join(SKILL, 'assets', f)).toString('base64');
  html = tpl
    .replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'))
    .replaceAll('__AIS_LOGO_DARK__', 'data:image/png;base64,' + b64('ais-logo-on-dark.png'))
    .replaceAll('__AIS_LOGO_LIGHT__', 'data:image/png;base64,' + b64('ais-logo-on-light.png'));
}
const htmlPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Done. ${t.prompts.toLocaleString()} prompts, ${t.activeHours.toLocaleString()} hours, ${t.activeDays} active days, top model ${models[0]?.name || 'n/a'}, personality ${persona.name}.`);
if (cowork) log(`Cowork: ${cowork.sessions.toLocaleString()} sessions, ${cowork.prompts.toLocaleString()} prompts, ${cowork.toolCalls.toLocaleString()} tool calls, ${cowork.activeHours} hours.`);
if (chat) log(`Claude app: ${chat.conversations.toLocaleString()} chats, ${chat.messages.toLocaleString()} messages, ${chat.artifacts} artifacts.`);
log(`Duel code (numbers only, safe to share): ${data.duelCode}`);
if (data.coverage.partial) log(`Note: your Claude Code history starts ${codeFirstDay}. Claude Code deletes transcripts after 30 days unless cleanupPeriodDays is raised.`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
