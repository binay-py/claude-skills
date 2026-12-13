#!/usr/bin/env node
// skill-roi: is each Claude Code skill worth the tokens it costs?
// Reads the local session logs in ~/.claude/projects (nothing leaves your machine) and, per skill, weighs
// what it COSTS (tokens to load, tokens it rides along in context afterwards, tokens its description costs in
// every session) against what it DID (were its scripts actually run, tool errors, interruptions, and whether your
// next message was a complaint or a thank-you, compared with turns where no skill was used).
// Zero dependencies. Node 18+.
//
//   node skill-roi.mjs                       last 30 days, every project
//   node skill-roi.mjs --days 7 --skill lean only one skill (name or part of it)
//   node skill-roi.mjs --project myapp       only log folders whose name contains "myapp"
//   node skill-roi.mjs --out report.md --json report.json
//   node skill-roi.mjs --home <dir>          read <dir>/projects instead of ~/.claude/projects (tests)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
if (flag('help') || flag('h')) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//')).slice(0, 14).map(l => l.slice(3)).join('\n'));
  process.exit(0);
}
const DAYS = Number(opt('days', 30));
if (!(DAYS > 0)) { console.error('--days must be a positive number'); process.exit(2); }
const PROJECT = (opt('project', '') || '').toLowerCase(), ONLY = (opt('skill', '') || '').toLowerCase();
const HOME = path.resolve(opt('home', path.join(os.homedir(), '.claude')));
const PROJ = path.join(HOME, 'projects');
const OUT = path.resolve(opt('out', 'skill-roi.md')), JSON_OUT = opt('json', '');
const NOW = Number(opt('now', Date.now())), since = NOW - DAYS * 864e5;
const tok = chars => Math.round(chars / 4); // ~4 characters per token, same rough rule as Anthropic's docs
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '-';
const norm = p => String(p || '').replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase();

// ---------------------------------------------------------------- what your next message says about the last turn
const AP = "['’;]?"; // apostrophe, curly apostrophe, or the common ';' typo (didn;t)
const NEG = new RegExp([
  String.raw`\b(wrong|broken|bug(gy)?|undo|revert|wtf|fuck\w*|shit\w*|bullshit|crap|sucks?|useless|terrible|awful|ugly|boring|worse|annoying|hate (it|this)|nope|no no)\b`,
  String.raw`\b(doesn${AP}t|didn${AP}t|isn${AP}t|wasn${AP}t|won${AP}t|can${AP}t|not) (work|working|play|load|show|open|fix|help|right|good|gave|give|change)`,
  String.raw`\bnot (like (this|that)|fixed|what i)`,
  String.raw`\bstill (not|broken|same|wrong|bad|failing|there|happening)`,
  String.raw`\b(that${AP}s|this is|it${AP}s) (not (it|right|what)|wrong|bad)`,
  String.raw`\bwhy (did|do|is|are|would|didn${AP}t|so|the|it|you)\b`,
  String.raw`\byou (forgot|missed|broke|ignored)\b`,
  String.raw`\b(try|do it) again\b`,
  String.raw`^\s*(no|fix|stop|again)\b`,
].join('|'), 'i');
const POS = /\b(thanks|thank you|thx|ty|nice|great|perfect|awesome|love (it|this)|works|working now|it worked|cool|amazing|exactly|well done|good job|looks good|lgtm|brilliant|excellent)\b/i;
export function sentiment(text) {
  if (text == null) return 'none';
  const t = String(text).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim().slice(0, 240);
  if (/^\[Request interrupted/i.test(t)) return 'neg';
  if (NEG.test(t)) return 'neg';
  if (POS.test(t)) return 'pos';
  return 'neutral';
}
// debugging aid (and tests): how would this message be read?  node skill-roi.mjs --sentiment "text"
if (flag('sentiment')) { console.log(sentiment(opt('sentiment', ''))); process.exit(0); }

// ---------------------------------------------------------------- skill folder on disk: does it ship scripts?
const diskCache = new Map();
function skillDisk(dir) {
  if (!dir) return { exists: false, scripts: [], resources: [] };
  if (diskCache.has(dir)) return diskCache.get(dir);
  const out = { exists: false, scripts: [], resources: [], skillChars: 0 };
  try {
    if (fs.statSync(dir).isDirectory()) {
      out.exists = true;
      const walk = (d, depth) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
          const p = path.join(d, e.name);
          if (e.isDirectory()) { if (depth < 3 && !/^(tests?|fixtures?)$/i.test(e.name)) walk(p, depth + 1); continue; }
          if (e.name === 'SKILL.md') { if (d === dir) out.skillChars = fs.statSync(p).size; continue; }
          if (/\.(mjs|cjs|js|ts|py|sh|ps1|bat|rb|go)$/i.test(e.name)) out.scripts.push(e.name);
          else if (!/^(readme|license|changelog)/i.test(e.name)) out.resources.push(e.name);
        }
      };
      walk(dir, 0);
    }
  } catch { /* deleted or not on this machine */ }
  diskCache.set(dir, out);
  return out;
}

// ---------------------------------------------------------------- which skills did YOU install (and can remove)?
// personal: ~/.claude/skills/<name>/SKILL.md ; plugin: ~/.claude/plugins/cache/<market>/<plugin>/<ver>/skills/<name>/SKILL.md
const installed = new Map(); // name (and plugin:name) -> where
function scanInstalled() {
  const add = (name, where) => { if (!installed.has(name)) installed.set(name, where); };
  try { for (const e of fs.readdirSync(path.join(HOME, 'skills'), { withFileTypes: true })) if (e.isDirectory() && fs.existsSync(path.join(HOME, 'skills', e.name, 'SKILL.md'))) add(e.name, `personal skill (${path.join(HOME, 'skills', e.name)})`); } catch { }
  const cache = path.join(HOME, 'plugins', 'cache');
  const ls = d => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };
  for (const market of ls(cache)) for (const plugin of ls(path.join(cache, market))) for (const ver of ls(path.join(cache, market, plugin))) {
    const sk = path.join(cache, market, plugin, ver, 'skills');
    for (const name of ls(sk)) if (fs.existsSync(path.join(sk, name, 'SKILL.md'))) { add(`${plugin}:${name}`, `plugin "${plugin}" (from ${market})`); add(name, `plugin "${plugin}" (from ${market})`); }
  }
}
scanInstalled();
const whereInstalled = name => installed.get(name) || installed.get(String(name).split(':').pop()) || null;

// ---------------------------------------------------------------- read one log into an ordered event list
const BUILTIN = new Set(['clear', 'compact', 'model', 'config', 'help', 'cost', 'status', 'login', 'logout', 'init', 'memory', 'permissions', 'resume', 'exit', 'quit', 'vim', 'theme', 'doctor', 'mcp', 'agents', 'hooks', 'bug', 'review', 'context', 'usage', 'fast', 'plugin', 'plugins', 'rewind', 'export', 'add-dir', 'ide', 'terminal-setup', 'output-style', 'statusline', 'upgrade', 'privacy-settings']);
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text || '').join('\n') : '';
const resultText = x => typeof x.content === 'string' ? x.content : Array.isArray(x.content) ? x.content.map(y => (y && y.text) || '').join('\n') : '';

// resumed and forked sessions copy earlier messages into the new log: count each message once
const seenUuid = new Set(), seenReq = new Set();
async function readLog(file) {
  const ev = [];
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line[0] !== '{') continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.uuid) { if (seenUuid.has(d.uuid)) continue; seenUuid.add(d.uuid); }
    const ts = d.timestamp ? Date.parse(d.timestamp) : NaN;
    if (Number.isFinite(ts) && ts < since) continue;
    const m = d.message;
    if (d.type === 'attachment' && d.attachment) {
      const a = d.attachment;
      if (a.type === 'skill_listing' && typeof a.content === 'string') ev.push({ k: 'listing', text: a.content, ts });
      if (a.type === 'hook_additional_context') {
        const parts = Array.isArray(a.content) ? a.content : [a.content];
        for (const p of parts) if (typeof p === 'string' && /skill-router/i.test(p)) ev.push({ k: 'suggest', names: [...p.matchAll(/^- ([^\s:]+(?::[^\s:]+)?):/gm)].map(x => x[1]), chars: p.length, ts });
      }
      continue;
    }
    if (d.type === 'system' && (d.subtype === 'compact_boundary' || /compact/i.test(d.subtype || ''))) { ev.push({ k: 'reset', ts }); continue; }
    if (d.type === 'assistant' && m) {
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c && c.type === 'tool_use') {
          ev.push({ k: 'tool', id: c.id, name: c.name, input: JSON.stringify(c.input || {}), ts });
          if (c.name === 'Skill' && c.input && c.input.skill) ev.push({ k: 'skillcall', id: c.id, name: String(c.input.skill).replace(/^\//, ''), ts });
        }
      }
      const id = m.id || d.requestId, u = m.usage;
      if (u && id && !seenReq.has(id)) { seenReq.add(id); ev.push({ k: 'req', out: u.output_tokens || 0, ts }); }
      continue;
    }
    if (d.type !== 'user' || !m) continue;
    if (d.isCompactSummary) { ev.push({ k: 'reset', ts }); continue; }
    if (Array.isArray(m.content)) for (const x of m.content) {
      if (x && x.type === 'tool_result' && x.is_error) {
        const t = resultText(x);
        ev.push({ k: /doesn.t want to proceed|tool use was rejected|user rejected/i.test(t) ? 'reject' : 'err', ts });
      }
    }
    const text = textOf(m.content);
    if (!text) continue;
    const base = text.match(/Base directory for this skill:\s*([^\r\n]+)/);
    if (base) { ev.push({ k: 'load', dir: base[1].trim(), chars: text.length, src: d.sourceToolUseID || null, ts }); continue; }
    if (d.isMeta) continue;
    if (/^\s*\[Request interrupted/i.test(text)) { ev.push({ k: 'interrupt', ts }); continue; }
    if (/^\s*<(task-notification|local-command|system-reminder|bash-|user-memory)/i.test(text)) continue;
    const cmd = text.match(/<command-name>\/?([\w:.-]+)<\/command-name>/);
    if (cmd) {
      const name = cmd[1];
      if (name === 'clear' || name === 'compact') { ev.push({ k: 'reset', ts }); continue; }
      if (BUILTIN.has(name)) continue;
      const args = (text.match(/<command-args>([\s\S]*?)<\/command-args>/) || [, ''])[1];
      ev.push({ k: 'prompt', text: '/' + name + (args ? ' ' + args : ''), slash: name, ts });
      continue;
    }
    ev.push({ k: 'prompt', text, ts });
  }
  return ev;
}

// ---------------------------------------------------------------- walk the events: windows, loads, outcomes
const loads = [], control = new Map(), listing = new Map(), aliases = new Map();
const baseline = { windows: 0, neg: 0, pos: 0, neutral: 0, none: 0, tools: 0, errs: 0, interrupts: 0, rejects: 0 };
let router = { prompts: 0, chars: 0 }, streams = 0, promptsTotal = 0;

function analyse(ev, meta) {
  streams++;
  const calls = new Map(); // Skill tool_use id -> requested name
  const active = []; // loads still in context (for carry cost)
  const seenListing = new Set();
  let win = null;
  const open = (prompt) => ({ prompt, loads: [], tools: [], errs: 0, rejects: 0, interrupts: 0, suggested: new Set(), out: 0, reqs: 0 });
  const close = (nextText) => {
    if (!win) return;
    const s = nextText === undefined ? 'none' : (win.interrupts ? 'neg' : sentiment(nextText));
    if (win.loads.length) {
      for (const L of win.loads) {
        const after = win.tools.slice(L.toolIndex);
        L.toolsAfter = after.length;
        L.errs = win.errs; L.rejects = win.rejects; L.interrupts = win.interrupts;
        L.next = s; L.nextText = nextText === undefined ? null : String(nextText).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim().slice(0, 90);
        L.out = win.out;
        const keys = [norm(L.dir), ...L.disk.scripts.map(f => f.toLowerCase())].filter(Boolean);
        const base = path.basename(norm(L.dir));
        if (base) keys.push('skills/' + base + '/', '/' + base + '/scripts');
        L.usedFiles = after.some(t => { const n = norm(t); return keys.some(k => k.length > 3 && n.includes(k)); });
      }
    } else if (win.prompt !== null) {
      baseline.windows++; baseline[s]++; baseline.tools += win.tools.length; baseline.errs += win.errs; baseline.interrupts += win.interrupts; baseline.rejects += win.rejects;
    }
    for (const name of win.suggested) {
      if (win.loads.some(L => sameSkill(L.key, name))) continue;
      const c = control.get(name) || { n: 0, neg: 0, pos: 0 }; c.n++; if (s === 'neg') c.neg++; if (s === 'pos') c.pos++; control.set(name, c);
    }
  };
  for (const e of ev) {
    switch (e.k) {
      case 'listing': {
        for (const mm of e.text.matchAll(/^- ([^\s:]+(?::[^\s:]+)?): ?(.*)$/gm)) {
          const name = mm[1], chars = mm[0].length;
          if (seenListing.has(name)) continue;
          seenListing.add(name);
          const o = listing.get(name) || { sessions: 0, chars: 0 }; o.sessions++; o.chars = Math.max(o.chars, chars); listing.set(name, o);
        }
        break;
      }
      case 'prompt': close(e.text); win = open(e.text); promptsTotal++; break;
      case 'suggest': if (!win) win = open(null); e.names.forEach(n => win.suggested.add(n)); router.prompts++; router.chars += e.chars; break;
      case 'skillcall': calls.set(e.id, e.name); break;
      case 'tool': if (!win) win = open(null); win.tools.push(e.input); break;
      case 'err': if (win) win.errs++; break;
      case 'reject': if (win) win.rejects++; break;
      case 'interrupt': if (win) win.interrupts++; break;
      case 'reset': active.length = 0; break;
      case 'req': for (const L of active) L.carry += L.tok; if (win) { win.out += e.out; win.reqs++; } break;
      case 'load': {
        if (!win) win = open(null);
        const base = path.basename(norm(e.dir));
        const asked = e.src && calls.get(e.src);
        const key = asked || base || 'unknown';
        aliases.set(base, key.includes(':') ? key : aliases.get(base) || key);
        const L = { key, base, dir: e.dir, tok: tok(e.chars), carry: 0, ts: e.ts, session: meta.session, project: meta.project, via: asked ? 'Skill tool' : 'slash command', toolIndex: win.tools.length, disk: skillDisk(e.dir), prompt: win.prompt ? String(win.prompt).slice(0, 90) : '' };
        loads.push(L); win.loads.push(L); active.push(L);
        if (e.src) calls.delete(e.src);
        break;
      }
    }
  }
  close(undefined);
  // Skill tool calls that never injected text (forked/subagent skills or failed loads) still count as runs
  for (const [, name] of calls) loads.push({ key: name, base: name.split(':').pop(), dir: '', tok: 0, carry: 0, ts: null, session: meta.session, project: meta.project, via: 'Skill tool (no text injected)', disk: skillDisk(''), toolsAfter: 0, errs: 0, rejects: 0, interrupts: 0, next: 'none', usedFiles: false, out: 0, prompt: '' });
}
const short = n => String(n).split(':').pop().toLowerCase();
function sameSkill(a, b) { return a === b || short(a) === short(b); }

// ---------------------------------------------------------------- main
if (!fs.existsSync(PROJ)) { console.error(`no Claude Code session logs at ${PROJ}`); process.exit(1); }
const files = [];
for (const d of fs.readdirSync(PROJ, { withFileTypes: true })) {
  if (!d.isDirectory() || (PROJECT && !d.name.toLowerCase().includes(PROJECT))) continue;
  const dir = path.join(PROJ, d.name);
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    const file = path.join(dir, f);
    try { if (fs.statSync(file).mtimeMs < since) continue; } catch { continue; }
    files.push({ file, project: d.name, session: f.slice(0, -6) });
    const subs = path.join(dir, f.slice(0, -6), 'subagents');
    try { for (const s of fs.readdirSync(subs)) if (s.endsWith('.jsonl')) files.push({ file: path.join(subs, s), project: d.name, session: f.slice(0, -6) + ' (subagent)' }); } catch { }
  }
}
files.sort((a, b) => fs.statSync(a.file).mtimeMs - fs.statSync(b.file).mtimeMs); // originals before resumed copies
process.stderr.write(`reading ${files.length} log(s) from the last ${DAYS} day(s)...\n`);
for (const f of files) {
  try { analyse(await readLog(f.file), f); } catch (e) { process.stderr.write(`  skipped ${f.file}: ${e.message}\n`); }
}

// group loads per skill; slash-command loads and Skill-tool loads of the same skill share a key
const canon = L => { const a = aliases.get(L.base); return a && sameSkill(a, L.key) ? a : L.key; };
const skills = new Map();
const get = name => { if (!skills.has(name)) skills.set(name, { name, loads: [], listed: null, suggested: 0, control: null }); return skills.get(name); };
for (const L of loads) get(canon(L)).loads.push(L);
for (const [name, o] of listing) {
  const hit = [...skills.keys()].find(k => sameSkill(k, name));
  get(hit || name).listed = o;
}
for (const [name, c] of control) { const hit = [...skills.keys()].find(k => sameSkill(k, name)); get(hit || name).control = c; }

const B = baseline, bNeg = B.windows ? B.neg / B.windows : 0, bPos = B.windows ? B.pos / B.windows : 0, bErr = B.tools ? B.errs / B.tools : 0;
const rows = [];
for (const s of skills.values()) {
  if (ONLY && !s.name.toLowerCase().includes(ONLY)) continue;
  const L = s.loads, n = L.length;
  const judged = L.filter(x => x.next && x.next !== 'none');
  const neg = judged.filter(x => x.next === 'neg').length, pos = judged.filter(x => x.next === 'pos').length;
  const withScripts = L.filter(x => x.disk && x.disk.scripts.length && x.tok > 0);
  const used = withScripts.filter(x => x.usedFiles).length;
  const tools = L.reduce((a, x) => a + (x.toolsAfter || 0), 0), errs = L.reduce((a, x) => a + (x.errs || 0), 0);
  const loadTok = L.reduce((a, x) => a + x.tok, 0), carryTok = L.reduce((a, x) => a + x.carry, 0);
  const listTok = s.listed ? tok(s.listed.chars) * s.listed.sessions : 0;
  // fresh-token equivalent: loading writes to the prompt cache (~1.25x), riding along is cache reads (~0.1x)
  const effTok = Math.round(loadTok * 1.25 + carryTok * 0.1 + listTok * 0.1);
  const r = { name: s.name, loads: n, sessions: new Set(L.map(x => x.session)).size, loadTok, avgTok: n ? Math.round(loadTok / n) : 0, carryTok, listTok, listedSessions: s.listed ? s.listed.sessions : 0, effTok,
    judged: judged.length, neg, pos, negRate: judged.length ? neg / judged.length : 0, posRate: judged.length ? pos / judged.length : 0,
    scripted: withScripts.length, scriptsUsed: used, scriptRate: withScripts.length ? used / withScripts.length : null,
    tools, errs, errRate: tools ? errs / tools : 0, interrupts: L.reduce((a, x) => a + (x.interrupts ? 1 : 0), 0), rejects: L.reduce((a, x) => a + (x.rejects || 0), 0),
    control: s.control, examples: [] };
  // verdict, with the reasons spelled out
  const why = [], good = [];
  r.installedAs = whereInstalled(s.name);
  if (n === 0 && s.listed && !r.installedAs) {
    r.verdict = 'BUILT-IN, UNUSED';
    why.push(`comes with Claude Code or a connector (not found in ${path.join(HOME, 'skills')} or your plugins), so there is nothing to uninstall`);
  } else if (n === 0) {
    r.verdict = s.listed ? 'UNUSED' : 'SUGGESTED ONLY';
    if (s.listed) why.push(`listed in ${s.listed.sessions} session(s) (~${tok(s.listed.chars)} tokens of description each time) but never loaded in ${DAYS} days`);
    if (s.control) why.push(`skill-router suggested it ${s.control.n} time(s); it was never used`);
  } else {
    if (r.scriptRate !== null && withScripts.length >= 2 && r.scriptRate < 0.34) why.push(`its scripts ran after only ${used} of ${withScripts.length} loads: the instructions were read (~${fmt(r.avgTok)} tokens each) and then not used`);
    if (judged.length >= 2 && r.negRate >= bNeg + 0.15 && neg >= 2) why.push(`your next message was a complaint or correction after ${pct(neg, judged.length)} of runs (normal: ${pct(B.neg, B.windows)})`);
    if (tools >= 6 && errs >= 3 && r.errRate >= Math.max(0.15, bErr * 2)) why.push(`tool errors after loading: ${errs} of ${tools} calls (${pct(errs, tools)}, normal: ${pct(B.errs, B.tools)})`);
    if (r.interrupts >= 2 && r.interrupts / n >= 0.3) why.push(`you interrupted ${r.interrupts} of ${n} runs`);
    if (r.scriptRate !== null && r.scriptRate >= 0.5) good.push(`its scripts were run after ${used} of ${withScripts.length} loads`);
    if (judged.length >= 2 && r.negRate <= bNeg + 0.05) good.push(`complaints after ${pct(neg, judged.length)} of runs (normal: ${pct(B.neg, B.windows)})`);
    if (pos > 0 && r.posRate > bPos) good.push(`you said thanks/nice after ${pct(pos, judged.length)} of runs (normal: ${pct(B.pos, B.windows)})`);
    if (r.scriptRate === null && n >= 3 && judged.length >= 2 && r.negRate <= bNeg) good.push('instructions-only skill with no extra complaints');
    if (s.control && s.control.n >= 3 && judged.length >= 2) {
      const cNeg = s.control.neg / s.control.n;
      if (r.negRate + 0.15 < cNeg) good.push(`when it was suggested but NOT used, complaints were ${pct(s.control.neg, s.control.n)} vs ${pct(neg, judged.length)} with it`);
      if (r.negRate > cNeg + 0.15) why.push(`with it: ${pct(neg, judged.length)} complaints; suggested but not used: ${pct(s.control.neg, s.control.n)}`);
    }
    if (n < 3) r.verdict = 'TOO FEW RUNS';
    else if (why.length >= 2 || (why.length === 1 && !good.length) || (r.scriptRate === 0 && withScripts.length >= 3)) r.verdict = 'WASTING TOKENS';
    else if (why.length === 1) r.verdict = 'MIXED';
    else r.verdict = good.length ? 'WORTH IT' : 'NO CLEAR SIGNAL';
  }
  r.why = why; r.good = good;
  r.examples = [...L].sort((a, b) => (b.next === 'neg') - (a.next === 'neg') || (b.ts || 0) - (a.ts || 0)).slice(0, 3)
    .map(x => ({ date: x.ts ? new Date(x.ts).toISOString().slice(0, 10) : '?', session: x.session, project: x.project, via: x.via, tok: x.tok, scripts: x.disk && x.disk.scripts.length ? (x.usedFiles ? 'ran' : 'NOT run') : 'none', prompt: x.prompt, next: x.next, nextText: x.nextText }));
  rows.push(r);
}
const ORDER = { 'WASTING TOKENS': 0, 'MIXED': 1, 'UNUSED': 2, 'NO CLEAR SIGNAL': 3, 'TOO FEW RUNS': 4, 'WORTH IT': 5, 'SUGGESTED ONLY': 6, 'BUILT-IN, UNUSED': 7 };
rows.sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict] || b.effTok - a.effTok);

// ---------------------------------------------------------------- report
const total = rows.reduce((a, r) => a + r.effTok, 0), wasted = rows.filter(r => r.verdict === 'WASTING TOKENS' || r.verdict === 'UNUSED').reduce((a, r) => a + r.effTok, 0);
const listedPerSession = [...listing.values()].reduce((a, o) => a + tok(o.chars), 0);
const md = [];
md.push(`# Skill ROI: last ${DAYS} day(s)`, '');
md.push(`Read ${files.length} log(s), ${promptsTotal} of your messages, ${loads.length} skill load(s). Nothing left this machine.`, '');
md.push(`- **Tokens spent on skills:** ~${fmt(total)} (fresh-token equivalent: loads x1.25 for the cache write, context carried afterwards and descriptions x0.1 for cache reads).`);
md.push(`- **On skills marked WASTING or UNUSED:** ~${fmt(wasted)} (${pct(wasted, total)}).`);
if (listedPerSession) md.push(`- **Every session starts with ~${fmt(listedPerSession)} tokens of skill descriptions** (${listing.size} skills listed). Uninstalling unused skills shrinks this.`);
if (router.prompts) md.push(`- **skill-router hints:** ${router.prompts} prompt(s), ~${fmt(tok(router.chars))} tokens in total.`);
md.push(`- **Normal turns (no skill):** ${B.windows} turns, complaints after ${pct(B.neg, B.windows)}, thanks after ${pct(B.pos, B.windows)}, tool errors ${pct(B.errs, B.tools)}.`, '');
md.push('| Verdict | Skill | Runs | Tokens/load | Total cost | Scripts run | Complaints next | Thanks next | Tool errors | Suggested, not used |', '|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) md.push(`| ${r.verdict} | ${r.name} | ${r.loads} | ${r.loads ? fmt(r.avgTok) : '-'} | ${fmt(r.effTok)} | ${r.scriptRate === null ? '-' : `${r.scriptsUsed}/${r.scripted}`} | ${r.judged ? `${r.neg}/${r.judged}` : '-'} | ${r.judged ? `${r.pos}/${r.judged}` : '-'} | ${r.tools ? `${r.errs}/${r.tools}` : '-'} | ${r.control ? r.control.n : '-'} |`);
md.push('');
const DO = {
  'WASTING TOKENS': 'Trim SKILL.md to what Claude actually needs, make the scripts do the work, tighten the description so it only loads when it fits, or uninstall it.',
  'MIXED': 'Read the example sessions below before changing anything.',
  'UNUSED': 'Uninstall or disable it if you do not need it: its description still costs tokens in every session.',
  'NO CLEAR SIGNAL': 'Used, nothing bad or good stands out. Keep it and check again after more runs.',
  'TOO FEW RUNS': 'Fewer than 3 runs: run this report again later.',
  'WORTH IT': 'Keep it.',
  'SUGGESTED ONLY': 'skill-router keeps suggesting it but it is not listed in your sessions any more.',
  'BUILT-IN, UNUSED': 'Nothing: it ships with Claude Code or a connector.',
};
for (const r of rows) {
  if (r.verdict === 'BUILT-IN, UNUSED' || (r.verdict === 'UNUSED' && rows.length > 40)) continue; // they are in the table
  md.push(`## ${r.name}: ${r.verdict}`, '');
  if (r.loads) md.push(`${r.loads} run(s) in ${r.sessions} session(s). ~${fmt(r.avgTok)} tokens per load, ~${fmt(r.carryTok)} tokens carried in context afterwards${r.listTok ? `, ~${fmt(r.listTok)} tokens of description across ${r.listedSessions} sessions` : ''}.`, '');
  for (const w of r.why) md.push(`- ✗ ${w}`);
  for (const g of r.good) md.push(`- ✓ ${g}`);
  if (r.why.length || r.good.length) md.push('');
  if (r.installedAs) md.push(`Installed as: ${r.installedAs}.`, '');
  md.push(`**What to do:** ${DO[r.verdict]}`, '');
  if (r.examples.length) {
    md.push('Example runs:', '');
    for (const x of r.examples) md.push(`- ${x.date} \`${x.session.slice(0, 8)}\` (${x.via}, ~${fmt(x.tok)} tok, scripts ${x.scripts}): "${x.prompt.replace(/\s+/g, ' ')}" → next: ${x.next}${x.nextText ? ` "${x.nextText.replace(/\s+/g, ' ')}"` : ''}`);
    md.push('');
  }
}
md.push('---', 'How it judges: a skill "run" lasts from the moment it loads until your next message. "Complaints next" means that message read as a correction or frustration (or you interrupted); "Thanks next" means it read as positive. These are signals, not proof: open the example sessions before deleting anything.');
fs.writeFileSync(OUT, md.join('\n') + '\n');
if (JSON_OUT) fs.writeFileSync(path.resolve(JSON_OUT), JSON.stringify({ days: DAYS, logs: files.length, prompts: promptsTotal, baseline: B, router, listedPerSession, skills: rows }, null, 1));

// history: compare with the previous run
let prev = null;
const histDir = path.join(HOME, 'skill-roi'), histFile = path.join(histDir, 'last.json');
if (!flag('no-history') && !ONLY && !PROJECT) {
  try { prev = JSON.parse(fs.readFileSync(histFile, 'utf8')); } catch { }
  try { fs.mkdirSync(histDir, { recursive: true }); fs.writeFileSync(histFile, JSON.stringify({ at: NOW, days: DAYS, skills: Object.fromEntries(rows.map(r => [r.name, { verdict: r.verdict, loads: r.loads, effTok: r.effTok }])) })); } catch { }
}

const w = (s, n) => String(s).slice(0, n).padEnd(n);
console.log(`\nSkill ROI, last ${DAYS} day(s): ${loads.length} skill load(s) in ${files.length} log(s). Tokens on skills ~${fmt(total)}, on WASTING/UNUSED ~${fmt(wasted)}.`);
console.log(w('VERDICT', 16) + w('SKILL', 34) + w('RUNS', 6) + w('TOK/LOAD', 10) + w('SCRIPTS', 9) + 'COMPLAINTS');
for (const r of rows.filter(r => r.loads)) {
  const ch = prev && prev.skills && prev.skills[r.name] && prev.skills[r.name].verdict !== r.verdict ? `  (was ${prev.skills[r.name].verdict})` : '';
  console.log(w(r.verdict, 16) + w(r.name, 34) + w(r.loads, 6) + w(fmt(r.avgTok), 10) + w(r.scriptRate === null ? '-' : `${r.scriptsUsed}/${r.scripted}`, 9) + (r.judged ? `${r.neg}/${r.judged}` : '-') + ch);
}
const unusedRows = rows.filter(r => r.verdict === 'UNUSED').sort((a, b) => b.listTok - a.listTok);
if (unusedRows.length) {
  const perSession = unusedRows.reduce((a, r) => a + tok((listing.get(r.name) || { chars: 0 }).chars), 0);
  console.log(`\nUNUSED: ${unusedRows.length} skill(s) listed in your sessions but never loaded in ${DAYS} days (~${fmt(perSession)} tokens of descriptions in every session).`);
  console.log(`  costliest: ${unusedRows.slice(0, 8).map(r => r.name).join(', ')}`);
}
const builtin = rows.filter(r => r.verdict === 'BUILT-IN, UNUSED').length;
if (builtin) console.log(`BUILT-IN, UNUSED: ${builtin} skill(s) that ship with Claude Code or a connector (nothing to uninstall).`);
console.log(`\nfull report: ${OUT}${JSON_OUT ? `\njson: ${path.resolve(JSON_OUT)}` : ''}`);
