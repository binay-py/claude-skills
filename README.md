# claude-skills

A collection of 29 skills for [Claude Code](https://claude.com/claude-code). Some are guardrails that stop risky commands, hallucinated packages and leaked keys. Some cut token usage. The rest are tools for shipping websites, PWAs, Chrome extensions, repos, games and media.

[![tests](https://github.com/binay-py/claude-skills/actions/workflows/test.yml/badge.svg)](https://github.com/binay-py/claude-skills/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-339933.svg)](https://nodejs.org)
[![GitHub stars](https://img.shields.io/github/stars/binay-py/claude-skills?style=social)](https://github.com/binay-py/claude-skills/stargazers)

<img src="docs/demo-hooks.gif" width="860" alt="Terminal recording: Claude runs rm -rf ~ /old-build (a stray space) and bash-checkpoint blocks it; it then tries to install stripe-node-sdk, which does not exist, and package-guard blocks it; npm install stripe succeeds.">

<sub>Real output from two of the hooks: a stray-space `rm -rf` and a hallucinated npm package, both blocked.</sub>

> **webCDP**, the browser tool in this collection, now has its own home: [binay-py/webcdp](https://github.com/binay-py/webcdp). Let Claude use your real, logged-in Brave, Chrome or Edge in background tabs.

## Contents

- [Installation](#installation)
- [Enabling the hooks](#enabling-the-hooks)
- [Skills](#skills): [Safety](#safety) · [Usage and cost](#usage-and-cost) · [Websites](#websites) · [Repositories, games and extensions](#repositories-games-and-extensions) · [Media](#media) · [Freelance and browser](#freelance-and-browser)
- [Examples](#examples)
- [Design principles](#design-principles)
- [Security](#security)
- [Contributing](#contributing)

## Installation

Install everything as a Claude Code plugin:

```
/plugin marketplace add binay-py/claude-skills
/plugin install binay-skills@binay-skills
```

Or copy a single folder from `skills/` into `~/.claude/skills/`. Each skill is a `SKILL.md` plus a script, and every script also runs on its own:

```bash
node skills/site-qa/scripts/site-qa.mjs https://example.com
```

Claude picks a skill from a normal request, so you don't need to remember the names. Some things to try first:

| Ask Claude | Skill it uses |
|---|---|
| *"Is my Claude Code setup leaking any secrets?"* | claude-safety-audit |
| *"Where are my usage limits going?"* | claude-token-audit |
| *"Which of my skills are actually worth their tokens?"* | skill-roi |
| *"Check my site before I send it to the client"* | site-qa |
| *"Why does my link show no image on WhatsApp?"* | link-preview-check |
| *"Make a GIF of this terminal demo for the README"* | gif-maker |

To remove everything: `/plugin uninstall binay-skills@binay-skills`.

### Requirements

| Needed for | Requirement |
|---|---|
| All skills | Node.js 22 or newer. No npm packages are installed. |
| site-qa, visual-diff, pwa-check, gif-maker, promo-video | Chrome, Edge, Brave or Chromium (run headless with a temporary profile) |
| gif-maker, event-recap-video, promo-video | ffmpeg |
| promo-video voiceover (optional) | Python 3 with `edge-tts` |
| thumbnail-maker, event-recap-video | Python 3 with Pillow |
| lean (`lean_check.py`) | Python 3 |
| claude-sandbox | Docker |
| cf-pages-deploy, cf-backup | A Cloudflare account (wrangler runs through `npx`) |

## Enabling the hooks

Four skills include a hook. **Installing the plugin turns them on**: the plugin ships them in `hooks/hooks.json`, so there is nothing to paste. Run `/hooks` to see them.

To turn some off and keep the skills, set `BINAY_SKILLS_HOOKS_OFF` in `~/.claude/settings.json` to a comma-separated list of hook names, or `all`:

```json
{ "env": { "BINAY_SKILLS_HOOKS_OFF": "read-guard,session-handoff" } }
```

If you copied a single skill folder instead of installing the plugin, add its hook to `~/.claude/settings.json` yourself. Each skill's `SKILL.md` has the snippet; replace `/path/to/skills` with where the folder lives:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|PowerShell",
        "hooks": [{ "type": "command", "command": "node \"/path/to/skills/bash-checkpoint/scripts/checkpoint.mjs\" hook" }] }
    ]
  }
}
```

Don't do both: with the plugin installed, a manual copy of the same hook runs twice.

| Hook | Runs on | Does |
|---|---|---|
| bash-checkpoint | Bash, PowerShell | Snapshots files before destructive commands, blocks catastrophic ones, asks before force-push |
| package-guard | Bash, PowerShell | Checks package installs against the npm and PyPI registries |
| read-guard | Read, Bash, PowerShell | Stops whole-file reads of very large files |
| session-handoff (`meter`) | Stop | Warns when the session context passes 150k tokens |

All hooks fail open: if a hook errors or times out, the command runs normally.

## Skills

Type: **Hook** runs automatically once enabled · **CLI** is a script Claude (or you) runs · **Guide** is mostly instructions for Claude.

### Safety

| Skill | Type | Description |
|---|---|---|
| [claude-safety-audit](skills/claude-safety-audit) | CLI | Finds secrets saved into permission rules by "Yes, and don't ask again", Claude settings committed to git, over-broad rules such as `Bash(*)`, and missing deny rules. Optional fixes with backups. |
| [bash-checkpoint](skills/bash-checkpoint) | Hook, CLI | Undo for shell commands: snapshots before `rm`, `mv`, `git clean` and similar, blocks `rm -rf ~`, asks before `git push --force`. |
| [package-guard](skills/package-guard) | Hook, CLI | Blocks packages that don't exist and asks about typosquats and very new packages before `npm install` or `pip install`. |
| [secret-commit-guard](skills/secret-commit-guard) | Git hook | Pre-commit hook that blocks keys and tokens from being committed, plus working-tree and history scans. |
| [claude-sandbox](skills/claude-sandbox) | CLI | Runs Claude Code in Docker with only the project folder mounted, as a non-root user with no capabilities. |
| [cf-backup](skills/cf-backup) | CLI | Backs up Cloudflare D1 databases and KV namespaces to a local folder with checksums, a `verify` command and the exact restore commands. Never writes to Cloudflare. |

### Usage and cost

| Skill | Type | Description |
|---|---|---|
| [claude-token-audit](skills/claude-token-audit) | CLI | Token usage by project, session, model and day from local logs, with the tools and sessions that cost the most. |
| [skill-roi](skills/skill-roi) | CLI | Per skill: tokens it costs vs. whether it helped (scripts run, complaints, errors, compared with turns without it). Says WORTH IT, WASTING TOKENS or UNUSED. |
| [read-guard](skills/read-guard) | Hook | Points Claude to Grep and partial reads instead of loading very large files whole. |
| [session-handoff](skills/session-handoff) | CLI, Hook | Writes a HANDOFF.md so a long session can continue in a fresh, cheaper one. |
| [mcp-audit](skills/mcp-audit) | CLI | Lists MCP servers across scopes and plugins with real usage, duplicates, failures and token cost. |
| [lean](skills/lean) | Mode, CLI | Token-lean working rules for the session (targeted reads, capped output, short answers) plus a check of what loads into every session. |
| [claude-md-doctor](skills/claude-md-doctor) | CLI | Checks CLAUDE.md, rules, imports and memory files for size limits, broken imports and stale references. |

### Websites

| Skill | Type | Description |
|---|---|---|
| [site-qa](skills/site-qa) | CLI | Crawls a site and reports JS errors, broken links and images, mobile overflow, missing SEO and Open Graph tags, with screenshots. |
| [pwa-check](skills/pwa-check) | CLI | Checks whether a web app installs as a PWA and really works offline: Chrome's own verdict plus manifest, icon and service-worker checks, with the fix for each. |
| [link-preview-check](skills/link-preview-check) | CLI | Shows how a URL previews on WhatsApp, LinkedIn, X and Facebook, and flags missing or broken tags. |
| [visual-diff](skills/visual-diff) | CLI | Before/after screenshots of a site with changed regions highlighted in an HTML report. |
| [cf-pages-deploy](skills/cf-pages-deploy) | CLI | Deploys to Cloudflare Pages from a clean copy, scans for secrets, and verifies the live files. |
| [env-doctor](skills/env-doctor) | CLI | Compares environment variables in code with `.env` files, including secrets exposed to the browser. |

### Repositories, games and extensions

| Skill | Type | Description |
|---|---|---|
| [release-notes](skills/release-notes) | CLI | Release notes and CHANGELOG entries from git history, with links and a semver suggestion. |
| [readme-upgrade](skills/readme-upgrade) | CLI | Audits a README's structure and links, and can run its commands in a temporary copy to verify them. |
| [itch-html5-package](skills/itch-html5-package) | CLI | Checks an HTML5 game against itch.io's upload rules and builds the zip. |
| [cws-extension-check](skills/cws-extension-check) | CLI | Checks a Chrome extension against the Chrome Web Store's rules (MV3 manifest, icons, exact-case files, remote code, unused permissions), builds a verified upload zip and drafts the permission justifications. |

### Media

| Skill | Type | Description |
|---|---|---|
| [gif-maker](skills/gif-maker) | CLI | GIFs from HTML animations, terminal sessions, video clips or images, sized to a file-size budget. |
| [thumbnail-maker](skills/thumbnail-maker) | CLI | YouTube and social thumbnails: a large title over a real screenshot (circled and annotated) or a cut-out photo, with readability checks. |
| [promo-video](skills/promo-video) | CLI | Promo videos of your own site: the real page recorded smoothly in a phone (9:16) and a browser window (16:9) with a hook, captions, music or voiceover, checked against a short-form video playbook. |
| [event-recap-video](skills/event-recap-video) | CLI, Guide | Turns event photos and videos into a recap video, a vertical version and a beat-synced reel. |

### Freelance and browser

| Skill | Type | Description |
|---|---|---|
| [freelance-proposal](skills/freelance-proposal) | Guide, CLI | Writes proposals from a real portfolio and scores them for generic openers, missing proof and relevance. |
| [webCDP](https://github.com/binay-py/webcdp) (formerly brave-cdp; [copy here](skills/webcdp)) | CLI + MCP | Lets Claude control your own logged-in Brave, Chrome or Edge in background tabs, over one DevTools connection. |

## Examples

<details>
<summary>link-preview-check: a page with Open Graph tags compared with one without</summary>
<br>
<img src="docs/link-preview-check.png" width="760" alt="Mock WhatsApp, LinkedIn, X and Facebook preview cards for two URLs">
</details>

<details>
<summary>thumbnail-maker: real screenshots, circled and annotated</summary>
<br>
<img src="skills/thumbnail-maker/examples/tech-dark.jpg" width="400" alt="Thumbnail: 'Claude almost deleted everything' above a terminal screenshot with the rm -rf line circled in red">
<img src="skills/thumbnail-maker/examples/tech-light.jpg" width="400" alt="Thumbnail: 'This npm package doesn't exist' above a terminal line circled in red">
</details>

<details>
<summary>webCDP: a complete browser task on one connection</summary>
<br>
<img src="docs/demo.gif" width="760" alt="Terminal running a webcdp job next to the page screenshot it produced">
</details>

## Design principles

- **No dependencies.** Each script uses only Node's standard library (Python and Pillow for the image skills).
- **Read-only by default.** Anything that changes files or settings needs an explicit flag and keeps a backup.
- **Secrets stay hidden.** Tools that look for keys never print more than the first few characters.
- **Hooks never trap you.** They fail open, and read-guard always allows a repeated request.
- **Nothing phones home.** No telemetry. The few skills that use the network only contact the service they're about (npm/PyPI, Cloudflare, the URL you gave). The full list is in [SECURITY.md](SECURITY.md#what-the-skills-send-over-the-network).
- **Tested on real projects.** Each skill was run against real repositories and sites before release. Eight skills and the plugin hooks have test suites (`node skills/<name>/tests/run.mjs`), and CI runs them on Windows, macOS and Linux on every push.

## Security

Found a way past one of the guards, or a skill leaking something it shouldn't? Report it privately under **Security → Report a vulnerability**, not in a public issue. See [SECURITY.md](SECURITY.md).

## Contributing

Bug reports and pull requests are welcome. Every push is tested on Windows, macOS and Linux. See [CONTRIBUTING.md](CONTRIBUTING.md) for the ground rules and how to run the tests, and the [code of conduct](CODE_OF_CONDUCT.md).

## Community

Share what you build with these skills, ask questions, or post your best AI fails in [r/totla](https://www.reddit.com/r/totla/), a subreddit for people building with AI coding tools.

## License

[MIT](LICENSE) © 2026 Binay Bhandari
