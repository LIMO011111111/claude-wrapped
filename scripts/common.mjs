// Claude Wrapped: helpers shared by the Claude Code scanner and the claude.ai chat export reader.

export const GAP_CAP_MS = 10 * 60 * 1000; // idle gaps longer than this do not count as active time

// German word lists (09.12.2026). JavaScript's \b only knows a-z, so a word with an umlaut at
// its edge would never match. de() builds a pattern with its own word edges instead.
// In the lists, "~" stands for "any word ending" (bau~ matches baue, bauen, baust).
const DE_LETTER = '[a-zäöüß]';
const de = words => new RegExp(`(?<!${DE_LETTER})(?:${words.replace(/~/g, DE_LETTER + '*')})(?!${DE_LETTER})`, 'g');

// Use-case "genres", scored from the first prompts of each session or chat.
// Each row: name, English pattern, German pattern.
export const CATEGORIES = [
  ['Building apps & sites', /\b(build|app|website|site|landing page|component|frontend|front-end|react|next\.?js|ui|page|feature|implement|dashboard|game|prototype|mvp|extension)\b/g,
    de('bau|baue|bauen|baust|erstell~|webseite~|seite|seiten|komponente~|funktion|funktionen|umsetz~|implementier~|prototyp~|spiel|oberfläche~|startseite')],
  ['Fixing bugs', /\b(bug|bugs|error|errors|fix|fixing|broken|crash|crashing|failing|fails|doesn'?t work|not working|issue|traceback|exception|stack trace|debug)\b/g,
    de('fehler~|kaputt~|absturz|stürzt ab|funktioniert nicht|geht nicht|klappt nicht|reparier~|beheb~|behoben|problem|probleme|fixen')],
  ['Automation & agents', /\b(automate|automation|workflow|n8n|zapier|make\.com|agent|agents|cron|schedule|scheduled|webhook|integration|mcp|pipeline|bot|scrape|scraper)\b/g,
    de('automatisier~|automatisch~|zeitplan~|geplante~|schnittstelle~|agenten|ablauf|abläufe')],
  ['Writing & content', /\b(write|writing|rewrite|script|post|linkedin|email|copy|blog|article|caption|newsletter|youtube|outline|tweet|thread|hook|title|description|proposal)\b/g,
    de('schreib~|geschrieben|text|texte|entwurf|formulier~|mail|mails|brief|artikel|beitrag|beiträge|angebot~|anschreiben|überschrift~|gliederung')],
  ['Data & analysis', /\b(data|analy[sz]e|analysis|csv|spreadsheet|sheet|excel|chart|report|metrics|sql|database|numbers|stats|dashboard|forecast)\b/g,
    de('daten|auswert~|tabelle~|analysier~|analyse~|bericht~|kennzahl~|datenbank~|zahlen|statistik~|diagramm~|prognose~')],
  ['Research & learning', /\b(research|explain|what is|how does|how do|learn|compare|summari[sz]e|understand|teach|why does|find out)\b/g,
    de('recherch~|erklär~|was ist|wie funktioniert|wie geht|vergleich~|zusammenfass~|versteh~|warum|finde heraus|lern~|quellen')],
  ['Design & media', /\b(design|logo|thumbnail|image|images|video|animation|animate|color|font|style|brand|branding|figma|render|edit|photo|music)\b/g,
    de('gestalt~|bild|bilder|farbe~|schrift~|layout~|marke|folie~|präsentation~|foto~|musik|animier~|optik')],
  ['DevOps & setup', /\b(deploy|deployment|install|setup|set up|config|configure|server|docker|git|github|vercel|netlify|env|ssh|vps|aws|domain|dns|ci)\b/g,
    de('deployen|hochladen|hochgeladen|installier~|einricht~|eingerichtet|konfigurier~|hosting|hosten|veröffentlich~|pushen|committen')],
  ['Refactoring & cleanup', /\b(refactor|clean ?up|organi[sz]e|rename|simplify|restructure|reorgani[sz]e|migrate|migration|tidy)\b/g,
    de('aufräum~|aufgeräumt|umbenenn~|vereinfach~|umstrukturier~|umbau~|migrier~|sortier~')],
  ['Testing & review', /\b(test|tests|testing|review|audit|verify|check|qa|lint|coverage)\b/g,
    de('teste|testen|testest|getestet|prüf~|geprüft|überprüf~|kontrollier~|gegenlesen|durchsehen')],
];

export function categorize(text) {
  if (!text) return 'Everything else';
  const t = text.toLowerCase();
  let cat = null, best = 0;
  for (const [name, en, ger] of CATEGORIES) {
    const n = (t.match(en)?.length || 0) + (t.match(ger)?.length || 0); // English and German hits add up
    if (n > best) { best = n; cat = name; }
  }
  return cat || 'Everything else';
}

// First prompt of the year: a pasted code snippet makes a poor opening card, so a prompt that
// reads like a sentence wins over one that looks like code, and only then the earlier one wins.
export function isProse(text) {
  const t = String(text || '').trim();
  if (t.length < 12 || t.split(/\s+/).length < 4) return false;
  // a pasted document (long, or starting like a Markdown file) is not a sentence
  if (t.length > 400 || /^(---|#|```|\||>)/.test(t)) return false;
  // a shell command is not a sentence either
  if (/^(npm|npx|pnpm|yarn|bun|git|cd|ls|node|python3?|pip3?|brew|curl|sudo|docker|make|cargo|go|open|mkdir|rm|cp|mv|cat|echo|export|claude)\s/i.test(t)) return false;
  if (/^\s*(import|export|const|let|var|function|class|def|from|#include|<\w)|=>|[{};]\s*$|\w\(.*\)\s*[{;]|<\/\w+>|^\s*[\[{]/m.test(t)) return false;
  const plain = (t.match(/[a-zäöüß\s,.!?'-]/gi) || []).length;
  return plain / t.length >= 0.85;
}
export function betterFirst(cur, cand) {
  if (!cand) return cur;
  if (!cur) return cand;
  if (!!cand.prose !== !!cur.prose) return cand.prose ? cand : cur;
  return cand.ts < cur.ts ? cand : cur;
}

export const pad = n => (n < 10 ? '0' + n : '' + n);
export const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

export function wordCount(s) {
  let n = 0, inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 32 || c === 10 || c === 9 || c === 13;
    if (!ws && !inWord) { n++; inWord = true; } else if (ws) inWord = false;
  }
  return n;
}

export function newAgg() {
  return {
    files: 0, bytes: 0, subagentFiles: 0,
    models: {},               // model -> { msgs, input, output, cacheRead, cacheWrite }
    tools: {}, skills: {}, slash: {}, mcp: {}, agentTypes: {}, langs: {},
    hours: new Array(24).fill(0), weekdays: new Array(7).fill(0),
    days: {},                 // YYYY-MM-DD -> { prompts, msgs, minutes, tokens, sessions }
    sessions: [],
    prompts: 0, promptWords: 0, slashPrompts: 0,
    please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, allCaps: 0, questions: 0, wow: 0,
    interrupts: 0, absolutelyRight: 0, greatQuestion: 0, claudeWords: 0, assistantTurns: 0,
    gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, subagentsSpawned: 0, todoUpdates: 0,
    linesWritten: 0, filesTouched: 0,
    entrypoints: {}, versions: {},
    firstPrompt: null, longestPrompt: null,
    // cards template additions (04.12.2026)
    punch: new Array(168).fill(0),   // prompts per weekday (0 = Sunday) x 24 hours, index weekday*24+hour
    repeats: {},                     // short prompts (25 characters or fewer) -> how often they were sent
    longestChars: 0, shortest: null, // extremes by length; the text of the longest is never kept
    retries: 0, toolErrors: 0, toolResults: 0, errorStreak: 0, compactions: 0, hardResets: 0,
    testRuns: 0, builds: 0, subagentMs: 0, maxActsPerPrompt: 0,
    modelMonths: {},                 // 'YYYY-MM' -> model id -> output tokens
    // 09.12.2026: messages that were not typed. buttonReplies = a click on an answer button of the
    // desktop app, autoPrompts = sent by the app or by another session. Neither counts as a prompt.
    buttonReplies: 0, autoPrompts: 0,
  };
}

export const REPEAT_MAX = 25;
const RETRY = /\b(try again|retry|versuch(e|'?s| es)? (es )?(noch ?(ein)?mal|erneut)|nochmal versuchen|noch ?mal probieren)\b/;

// Extremes and repeats for one human prompt (both readers). Slash commands are left out.
// masked: the text comes from the archive and is not readable, so only its length counts.
export function scoreShape(A, prompt, masked = false) {
  const t = prompt.trim();
  if (!t || t.startsWith('/')) return;
  const n = [...t].length;
  if (n > A.longestChars) A.longestChars = n;
  if (!A.shortest || n < A.shortest.chars) A.shortest = { chars: n, count: 1, text: n <= 5 && !masked ? t : null };
  else if (n === A.shortest.chars) A.shortest.count++;
  if (n <= REPEAT_MAX && !masked) {
    const k = t.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');
    if (k) A.repeats[k] = (A.repeats[k] || 0) + 1;
  }
  if (RETRY.test(t.toLowerCase())) A.retries++;
}

// German receipts. Not global patterns, so .test() keeps no position between prompts.
const deOne = words => new RegExp(de(words).source);
const DE_PLEASE = deOne('bitte|bitteschön');
const DE_THANKS = deOne('danke|dankeschön|vielen dank|besten dank|merci');
const DE_SORRY = deOne('entschuldigung|entschuldige|tut mir leid|mein fehler|verzeihung');
const DE_SWEARS = deOne('scheiß~|scheiss~|verdammt~|kacke|mist|verflucht~|zum kotzen');
const DE_PUSHBACK = deOne('das ist falsch|das stimmt nicht|stimmt nicht|immer noch (?:nicht|kaputt|falsch)|(?:geht|funktioniert|klappt) (?:immer noch |so |leider )?nicht|nicht das,? was ich|versuch~ (?:es )?(?:noch ?(?:ein)?mal|erneut)|hast du kaputt');
const DE_WOW = deOne('perfekt|genial|mega|klasse|hammer|sehr gut|sehr schön|wunderschön|geil|krass|richtig stark|stark gemacht');

const EN_PLEASE = /\b(please|pls|plz)\b/;
const EN_THANKS = /\b(thank you|thanks|thx|ty|appreciate it)\b/;
const EN_SORRY = /\b(sorry|my bad|apologies)\b/;
const EN_SWEARS = /\b(wtf|wth|ffs|fuck\w*|shit\w*|damn\w*|goddamn|ugh+|bruh)\b/;
const EN_PUSHBACK = /\b(that'?s wrong|still (not|broken|doesn'?t|isn'?t)|not what i (asked|wanted)|doesn'?t work|try again|you broke|nope)\b/;
const EN_WOW = /\b(wow|amazing|incredible|perfect|beautiful|love it|nailed it|awesome|insane)\b/;

// Every word list the counts depend on. The archive (archive.mjs) keeps these words readable and masks the rest.
export const COUNTED_WORDS = [
  ...CATEGORIES.flatMap(([, en, ger]) => [en, ger]), RETRY,
  EN_PLEASE, EN_THANKS, EN_SORRY, EN_SWEARS, EN_PUSHBACK, EN_WOW,
  DE_PLEASE, DE_THANKS, DE_SORRY, DE_SWEARS, DE_PUSHBACK, DE_WOW,
].map(r => new RegExp(r.source, 'g'));

// Counts one human prompt into the aggregate: words, the receipts, questions, and ALL CAPS.
// Returns the prompt's word count.
export function scorePrompt(A, prompt) {
  const words = wordCount(prompt);
  A.promptWords += words;
  const low = prompt.toLowerCase();
  // English lists, then the German ones (09.12.2026)
  if (EN_PLEASE.test(low) || DE_PLEASE.test(low)) A.please++;
  if (EN_THANKS.test(low) || DE_THANKS.test(low)) A.thanks++;
  if (EN_SORRY.test(low) || DE_SORRY.test(low)) A.sorry++;
  if (EN_SWEARS.test(low) || DE_SWEARS.test(low)) A.swears++;
  if (EN_PUSHBACK.test(low) || DE_PUSHBACK.test(low)) A.pushback++;
  if (EN_WOW.test(low) || DE_WOW.test(low)) A.wow++;
  if (prompt.includes('?')) A.questions++;
  const letters = prompt.replace(/[^A-Za-zÄÖÜäöüß]/g, '');
  if (letters.length >= 12 && letters.replace(/[^A-ZÄÖÜ]/g, '').length / letters.length > 0.75) A.allCaps++;
  return words;
}

// Counts one Claude reply's text: words and the catchphrases.
export function scoreReply(A, text) {
  A.claudeWords += wordCount(text);
  if (/absolutely right/i.test(text)) A.absolutelyRight++;
  if (/great question/i.test(text)) A.greatQuestion++;
}
