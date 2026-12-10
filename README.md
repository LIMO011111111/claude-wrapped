# Claude Wrapped

Your year with Claude, told like Spotify Wrapped. One command turns the history already on your computer into a story: your hours, top model, most-played skills, your biggest day, the receipts, your Claude personality, and a duel against your friends.

An unofficial fan project, not affiliated with Anthropic or Spotify. This is a fork of [claude-wrapped by Nate Herk](https://github.com/nateherkai/claude-wrapped) (MIT). The classic look is presented by AIS.

![Claude Wrapped slides: cover, hours, top model, receipts, personality, and the share card](docs/hero.jpg)

## What the classic look gives you

Up to 23 full-screen slides you tap through like a story, with a soundtrack that builds as the reveals get bigger. These screenshots use sample data from a made-up user, so yours will show your own numbers.

| | | | |
|:---:|:---:|:---:|:---:|
| <img src="docs/cover.jpg" width="180" alt="Cover slide"> | <img src="docs/first-prompt.jpg" width="180" alt="Your first prompt of the year"> | <img src="docs/days.jpg" width="180" alt="Days active as twelve calendars"> | <img src="docs/hours.jpg" width="180" alt="Hours with Claude"> |
| Cover | First prompt | Days active | Hours (after a quiz) |
| <img src="docs/top-model.jpg" width="180" alt="Top model reveal"> | <img src="docs/skills.jpg" width="180" alt="Most-played skills"> | <img src="docs/receipts.jpg" width="180" alt="The receipts"> | <img src="docs/personality.jpg" width="180" alt="Claude personality"> |
| Top model | Top skills | The receipts | Your personality |

Along the way it also covers your top projects, Claude's toolbox, your genres, languages, your Claude clock, your biggest day, what your year would have cost at API prices, and roughly where you rank.

At the end you get a 1080x1920 share card in four colors. It leaves out your prompts and project names, so it's safe to post.

| | | | |
|:---:|:---:|:---:|:---:|
| <img src="docs/card-1.jpg" width="180" alt="Share card, orange"> | <img src="docs/card-2.jpg" width="180" alt="Share card, purple"> | <img src="docs/card-3.jpg" width="180" alt="Share card, dark"> | <img src="docs/card-4.jpg" width="180" alt="Share card, pink"> |

## Three ways to run it

You need Node 18 or newer (`node --version`; get it at [nodejs.org](https://nodejs.org)). No other installs, no API key, no account.

**1. As a Claude Code skill (paste one sentence).** Open [Claude Code](https://claude.com/claude-code) and paste:

```
Install the skill from https://github.com/LIMO011111111/claude-wrapped into my ~/.claude/skills/claude-wrapped folder
```

Then start a new chat and type `/claude-wrapped`. Claude scans your history, builds the page and opens it in your browser.

**2. With npx (one line, nothing to keep).**

```bash
npx github:LIMO011111111/claude-wrapped
```

npx downloads this repository into its cache and runs it. Add options after it, for example `npx github:LIMO011111111/claude-wrapped --chat ~/Downloads/data-2026-12-01.zip`.

**3. With git clone.**

```bash
git clone https://github.com/LIMO011111111/claude-wrapped ~/.claude/skills/claude-wrapped
```

```bash
node ~/.claude/skills/claude-wrapped/scripts/wrapped.mjs
```

The clone also works as the skill from way 1. On Windows, clone into `"$env:USERPROFILE\.claude\skills\claude-wrapped"` instead.

Options for every way: `--template cards|classic` (default `cards`), `--year 2025`, `--name Alex`, `--chat <export zip>`, `--out <folder>`, `--no-open`.

The page is saved to `~/claude-wrapped/claude-wrapped-<year>.html`, next to `claude-wrapped-<year>.json` with all the numbers. It's one file, so you can open it again any time.

## Two looks

- **cards** (default): one scrolling column of story cards. Cover, first message, hours with a guess first, your busiest day minute by minute, messages per month and a day calendar, your clock and a weekday by hour grid, the short messages you sent on repeat, your longest and shortest message, top projects, the fails, a badge pack with rare pulls, models and model eras, the receipt, how Claude worked, Claude on its own, Cowork, your personality, the duel and the totals. A card only appears when there is data for it.
- **classic** (`--template classic`): the original tap-through story with music and a share card, shown in the screenshots below.

## The duel

Every run prints a line that starts with `CW1:` and puts the same code on the duel card. Send your code to friends and paste theirs into the duel card: whoever leads a category takes the point. From three players on, the card names your Claude twin (the player whose numbers look most like yours) and adds a group summary.

**What a code contains:** your first name and a handful of numbers: hours, messages typed, actions, lines written, helper agents, active days, longest streak, biggest day, times you cut Claude off, share of messages after 23:00, list price, your four letters and your messages per hour of the day (24 counts). No prompts, no project names, no chat titles. It is base64url text, so anyone can decode it and see exactly that.

**Duel link:** the duel card has a "Copy duel link" button. The link is the page address followed by `#` and all codes in the duel, separated by commas. When a friend opens their own page with your codes after the `#`, the codes are added to their duel. Browsers never send the part after `#` to a server. The base address is the constant `DUEL_BASE_URL` at the top of the script in `assets/template-cards.html`; it is empty by default, which means the page's own file address. Set it to a hosted duel page later and the links point there.

Codes you add are kept in your browser's local storage and nowhere else.

## Run

Start a new Claude Code chat and type:

```
/claude-wrapped
```

Claude scans your history, builds the page, and opens it in your browser. With the classic look, turn the sound on and tap through; at the end, pick a color and save your card.

## Use the Claude app too?

Your Claude Code history is on your computer, but your Claude app chats live on claude.ai. To add them:

1. On claude.ai or Claude Desktop, go to Settings > Privacy and click "Export data". It can't be done from the phone apps.
2. Anthropic emails you a download link. Download the zip right away, because the link expires after 24 hours.
3. Run `/claude-wrapped` and tell Claude where the zip is, for example "use my export at ~/Downloads/data-2026-12-01.zip".

You don't need to unzip it. On Team and Enterprise plans an owner may need to allow exports first. If you only use the Claude app, you still run this from Claude Code.

The export format isn't published, so if your export reads as zero chats, the script prints what it found. Please open an issue with that output (not your chats).

## Privacy

Everything runs on your computer and nothing is uploaded. The scripts make no network calls. The page loads its fonts from Google Fonts when you are online (no data goes with that request) and falls back to system fonts offline. The page shows your first prompt of the year, your project folder names, the short messages you sent most often, your longest chat's title and your Cowork folder names, so keep the page itself to yourself. The duel code and the classic share card leave all of those out, so they're safe to share.

## Want a full year next time?

Claude Code deletes sessions older than 30 days by default. To keep a whole year, add this to `~/.claude/settings.json`:

```json
{ "cleanupPeriodDays": 400 }
```

## What this fork changes

- **Resumed and forked sessions count once.** Claude Code copies the old history into a new `.jsonl` file when you resume or fork a session, so the original tool counted those lines again. Every line carries a `uuid`. A first pass gives each `uuid` to one owner file (the first in sorted path order), and the scan skips lines a file does not own. This covers prompts, replies, tool calls, lines written, commits, pushes, subagents, skills, slash commands, receipts, tokens, active time, the heat map and per-project numbers. Lines without a `uuid` count as before. On one machine the files held 94,561 `tool_use` blocks but only 80,578 distinct ids; after the change the tool calls total about 80,600 (the exact figure moves a little because live sessions keep growing). The first pass adds a few seconds.
- **Cowork gets its own block.** In the claude.ai export, a conversation with a non-empty `computer_folders` list is a Cowork session. Cowork still feeds the shared totals (prompts, hours, heat map), but it is no longer counted as a chat. The JSON has a new `cowork` object next to `chat` (sessions, prompts, tool calls, active hours, first and last day, busiest day, top five folder names, last path segment only; `null` without Cowork). `chat` counts only normal chats and now also has `prompts` and `toolCalls`. A Cowork slide is shown only when there are Cowork sessions; the share card is unchanged.
- **Typed slash commands count as skills, and plugin families are grouped.** A skill reaches the log either as a `Skill` tool call or as a command you typed. Both are counted. Skills of a plugin that repeats its own name (`egm:egm-review`, `egm:egm-draft`) are grouped as one family (`egm`), together with `egm-...` commands. The JSON keeps the breakdown in `skillParts` and the tool-only list in `skillsToolOnly`.
- **Project hours are clock time.** A project's hours are the minutes in which any of its sessions was active, so sessions running side by side count once, the same way as the yearly total. The summed Claude time is still in the JSON as `summedHours`.
- **Duel code.** Every run prints a line starting with `CW1:` and stores it as `duelCode` in the JSON. It is a base64url-encoded JSON object with one-letter keys: first name, hours, prompts, tool calls, lines written, subagents, active days, longest streak, biggest day, interruptions, share of prompts between 23:00 and 05:00, list-price value, the four-letter code and, under `z`, your prompts per hour of the day (24 counts, for the night-shift league). It holds no prompts, no project names and no chat titles, so friends can swap codes and compare.

- **Cards template and new numbers.** `--template cards` (now the default) builds the scrolling card page from `assets/template-cards.html`; `--template classic` builds the original story unchanged. The JSON has new keys for it, all counted after the copied-history dedupe: `months` (messages per month for Claude Code, Cowork and chat, and active hours per month), `punch` (messages per weekday times 24 plus hour, Sunday first), `days` (longest day and days over 8 hours), `parallel` (most Claude Code sessions and most subagents active in the same minute, with the minute), `dayTimeline` (the busiest day, one row of active minute runs per session, gaps under 5 minutes closed), `modelEras` (the model with the most output tokens per month), `repeats` (top five messages of 25 characters or fewer that were sent more than once), `extremes` (longest and shortest message by characters; the text of the longest is never stored, the shortest only when it has 5 characters or fewer), `hoursBySource` (active hours for Claude Code, and with `--chat` also for chat and Cowork, same rule as the total), `autonomy` (helper agent hours, distinct files written, test runs, builds, most actions after one prompt, unattended hours and the longest unattended stretch), `failures` (tool results with `is_error`, the longest run of failed results in a row, sessions continued from a summary, `git reset --hard`, retry prompts), `nightShare` and `bashCommands`. Active time: a minute counts when something happened in it, and pauses of up to 10 minutes between two events count too; longer pauses count as zero, and sessions or chats running side by side count once. This applies to the total, the hours per month and per day, the biggest day, Cowork and `hoursBySource`. Helper agent hours use the same rule per agent and add the agents up; the peak is the most helper agents active in the same minute under that rule. Unattended means: a minute in which Claude Code did something (any session or helper agent) while your last typed message, in any product including the export, was more than 10 minutes old. The longest unattended stretch uses minutes more than 30 minutes after your last message and allows gaps of up to 5 minutes. The cards page embeds no logos.

- **Archive for a full year.** `node scripts/archive.mjs` keeps a slim, compressed copy of every session in `~/claude-wrapped/archive`, about 3 MB per GB of history. Run it weekly and the next Wrapped reads the copy for every session Claude Code has deleted. Prompts and replies are masked (letters become x, digits become 0). Readable stay folder names, generic words the counts need, short messages sent at least three times, answer buttons, slash command names and the first prompt of each year. Use `--archive <dir>` on both scripts for another place.

## License

MIT, see `LICENSE`. Original tool by Nate Herk. The AIS logo in `assets/` is a trademark of AI Automation Society and isn't covered by the license.
