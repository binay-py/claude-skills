---
name: skill-roi
description: Find out whether each installed Claude Code skill is worth its tokens or just wasting them, from the local session logs. Per skill it measures what it costs (tokens to load, tokens it rides along in context afterwards, tokens its description costs every session) against what it did (were its scripts actually run, tool errors, interruptions, whether the user's next message was a complaint or a thank-you, compared with turns that used no skill), then says WORTH IT, WASTING TOKENS, MIXED, UNUSED or TOO FEW RUNS with the reasons and example sessions. Use when the user asks if a skill is useful, effective or worth keeping, which skills to remove, whether skills waste tokens, or wants to track skill quality over time.
---

# skill-roi

`scripts/skill-roi.mjs` is zero-dependency Node 18+ and reads only local files (`~/.claude/projects/**/*.jsonl`, `~/.claude/skills`, `~/.claude/plugins/cache`). Nothing is sent anywhere.

```
node scripts/skill-roi.mjs                         # last 30 days -> skill-roi.md in the current folder
node scripts/skill-roi.mjs --days 7
node scripts/skill-roi.mjs --skill brave-cdp       # one skill
node scripts/skill-roi.mjs --project myapp         # log folders containing "myapp"
node scripts/skill-roi.mjs --out ~/roi.md --json ~/roi.json
node scripts/skill-roi.mjs --sentiment "didn;t work man"   # how a message is read (neg / pos / neutral)
```

Run it, show the console table, then walk the user through the report: verdicts first, then the reasons and the example sessions for anything marked WASTING TOKENS or MIXED. Each run is saved to `~/.claude/skill-roi/last.json`, and the next run shows `(was ...)` next to every skill whose verdict changed, so the user can track a skill after editing it.

## How it measures

- **A run** starts when a skill loads (the Skill tool, or a `/slash` command) and ends at the user's next message.
- **Cost:** load tokens (the injected SKILL.md text, ~4 chars per token), context carried afterwards (load tokens × every later API request in the session, until `/clear` or compaction) and the description listed in every session. "Total cost" is a fresh-token equivalent: loads ×1.25 (cache write), carried context and descriptions ×0.1 (cache reads).
- **Did it get used:** if the skill folder ships scripts, did any tool call after the load touch the skill's folder or a script name? Loading 2k tokens of instructions and then not running the script is the classic waste.
- **Outcome:** the user's next message is read as a complaint/correction (`wrong`, `didn't work`, `not like this`, `try again`, `why did you`, swearing, or an interruption), as thanks (`thanks`, `nice`, `perfect`, `works`), or neutral. Tool errors and rejected tool calls during the run are counted. All of it is compared with **normal turns** in the same logs that used no skill.
- **Control group:** with the skill-router hook installed, turns where it suggested the skill but Claude did not load it are compared with turns where it did.
- **Duplicates:** resumed and forked sessions copy old messages into a new log. Every message is counted once, by its uuid.

## Verdicts

| Verdict | Meaning | What to tell the user |
|---|---|---|
| WASTING TOKENS | 2+ bad signals, or 1 with nothing good, or its scripts never ran in 3+ loads | Trim SKILL.md, let scripts do the work, tighten the description, or uninstall |
| MIXED | 1 bad signal and some good ones | Open the example sessions before changing anything |
| WORTH IT | scripts used and/or fewer complaints than normal turns | Keep |
| NO CLEAR SIGNAL | used 3+ times, nothing stands out | Keep, check again later |
| TOO FEW RUNS | fewer than 3 loads | Not enough data yet |
| UNUSED | installed by the user (a folder in ~/.claude/skills or a plugin) but never loaded | Uninstall if not needed: its description costs tokens every session |
| BUILT-IN, UNUSED | ships with Claude Code or a connector | Nothing to do |

## Be honest about the limits

- These are signals, not proof. A complaint after a skill run can be about something else, and many users never say thanks. Never tell the user to delete a skill on one signal: show the example sessions.
- The complaint/thanks detector is English keyword matching (it handles the `;` apostrophe typo, e.g. `didn;t`). Check a phrase with `--sentiment` if a verdict looks wrong.
- Skills that only give guidance (no scripts) are judged by outcomes alone.
- Token counts for loads are estimates. Request counts come from the API usage records in the logs.
