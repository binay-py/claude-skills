// Offline tests for skill-roi: builds a fake ~/.claude with skills + session logs, runs the script, checks verdicts.
//   node skills/skill-roi/tests/run.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'skill-roi.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-roi-test-'));
let failed = 0, passed = 0;
const ok = (cond, msg) => { if (cond) passed++; else { failed++; console.error('FAIL:', msg); } };

// ---- installed skills on disk
const mk = (rel, body = 'x') => { const p = path.join(HOME, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
mk('skills/alpha/SKILL.md', '---\nname: alpha\n---\nRun scripts/report.py');
mk('skills/alpha/scripts/report.py', 'print(1)');
mk('skills/beta/SKILL.md', '---\nname: beta\n---\nOnly instructions.');
mk('skills/delta/SKILL.md', '---\nname: delta\n---\nRun scripts/fix.mjs');
mk('skills/delta/scripts/fix.mjs', '//');
mk('skills/gamma/SKILL.md', '---\nname: gamma\n---\nNever used.');
mk('plugins/cache/market/myplug/1.0.0/skills/omega/SKILL.md', '---\nname: omega\n---\n');
const dir = n => path.join(HOME, 'skills', n);

// ---- session log builder
let uid = 0, t0 = Date.now() - 3 * 864e5;
const L = [];
const at = () => new Date(t0 += 60e3).toISOString();
const line = o => { const d = { uuid: 'u' + (++uid), timestamp: at(), ...o }; L.push(d); return d; };
const prompt = text => line({ type: 'user', message: { role: 'user', content: text } });
const req = (content = []) => line({ type: 'assistant', message: { id: 'm' + uid + 'r', role: 'assistant', content, usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } });
const loadViaTool = name => { const id = 'toolu_' + name + uid; req([{ type: 'tool_use', id, name: 'Skill', input: { skill: name } }]); line({ type: 'user', isMeta: true, sourceToolUseID: id, message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: ${dir(name)}\n\n# ${name}\n` + 'instructions '.repeat(400) }] } }); };
const loadViaSlash = name => { prompt(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`); line({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: ${dir(name)}\n\n# ${name}\n` + 'words '.repeat(300) }] } }); };
const bash = (cmd, err = false) => { const id = 'toolu_b' + uid; req([{ type: 'tool_use', id, name: 'Bash', input: { command: cmd } }]); line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: err, content: err ? 'Error: exit 1' : 'ok' }] } }); };
const suggest = names => line({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['skill-router: installed skills that may fit this request (keyword match, not certain):\n' + names.map(n => `- ${n}: does things [matched: x]`).join('\n')] } });

line({ type: 'attachment', attachment: { type: 'skill_listing', content: ['alpha', 'beta', 'delta', 'gamma', 'myplug:omega', 'builtin-x'].map(n => `- ${n}: ${'description words '.repeat(5)}`).join('\n') } });
// baseline turns: no skill, mostly neutral
for (let i = 0; i < 12; i++) { prompt('do the next thing ' + i); bash('ls'); req(); }
// alpha: loaded 3 times by the Skill tool, its script runs, user is happy
for (let i = 0; i < 3; i++) { prompt('make the report ' + i); suggest(['alpha']); loadViaTool('alpha'); bash(`python ${dir('alpha')}/scripts/report.py`); req(); prompt(i === 2 ? 'ok next' : 'thanks, nice'); req(); }
// beta: loaded by slash command 3 times, user complains every time
for (let i = 0; i < 3; i++) { loadViaSlash('beta'); bash('echo hi'); req(); prompt(i ? 'this is wrong, try again' : "didn;t work man"); req(); }
// delta: loaded 3 times, its script is never run
for (let i = 0; i < 3; i++) { prompt('fix it ' + i); loadViaTool('delta'); bash('echo other'); req(); prompt('ok'); req(); }
// alpha suggested but not used, twice
for (let i = 0; i < 2; i++) { prompt('another report ' + i); suggest(['alpha']); bash('ls'); req(); }
prompt('[Request interrupted by user]');
line({ type: 'system', subtype: 'compact_boundary' });
prompt('final');

fs.mkdirSync(path.join(HOME, 'projects', 'proj-a'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'projects', 'proj-a', 'sess1.jsonl'), L.map(d => JSON.stringify(d)).join('\n') + '\n');
// a resumed session repeats the first 40 lines (same uuids): must not be counted twice
fs.writeFileSync(path.join(HOME, 'projects', 'proj-a', 'sess2.jsonl'), L.slice(0, 40).map(d => JSON.stringify(d)).join('\n') + '\n{not json\n');
// an old session outside the window
const old = path.join(HOME, 'projects', 'proj-a', 'old.jsonl');
fs.writeFileSync(old, JSON.stringify({ uuid: 'zz', type: 'user', timestamp: new Date(Date.now() - 90 * 864e5).toISOString(), message: { content: 'ancient' } }) + '\n');
fs.utimesSync(old, new Date(Date.now() - 90 * 864e5), new Date(Date.now() - 90 * 864e5));

// ---- run
const out = path.join(HOME, 'report.md'), js = path.join(HOME, 'report.json');
const stdout = execFileSync(process.execPath, [SCRIPT, '--home', HOME, '--days', '30', '--out', out, '--json', js], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const R = JSON.parse(fs.readFileSync(js, 'utf8'));
const S = n => R.skills.find(r => r.name === n || r.name.endsWith(':' + n));

ok(S('alpha') && S('alpha').loads === 3, `alpha loads = 3 (got ${S('alpha') && S('alpha').loads}): resumed copy must not double count`);
ok(S('alpha').verdict === 'WORTH IT', `alpha WORTH IT (got ${S('alpha').verdict}: ${S('alpha').why})`);
ok(S('alpha').scriptsUsed === 3 && S('alpha').scripted === 3, 'alpha scripts ran 3/3');
ok(S('alpha').pos === 2, `alpha thanks = 2 (got ${S('alpha').pos})`);
ok(S('alpha').control && S('alpha').control.n === 2, 'alpha suggested-but-skipped = 2');
ok(S('beta') && S('beta').loads === 3, `beta loads via slash = 3 (got ${S('beta') && S('beta').loads})`);
ok(S('beta').verdict === 'WASTING TOKENS', `beta WASTING (got ${S('beta').verdict})`);
ok(S('beta').neg === 3, `beta complaints 3 (got ${S('beta').neg})`);
ok(S('delta').verdict === 'WASTING TOKENS', `delta WASTING (got ${S('delta').verdict})`);
ok(S('delta').scriptsUsed === 0 && S('delta').scripted === 3, 'delta scripts 0/3');
ok(S('gamma').verdict === 'UNUSED', `gamma UNUSED (got ${S('gamma').verdict})`);
ok(S('omega').verdict === 'UNUSED' && /myplug/.test(S('omega').installedAs || ''), 'plugin skill found as installed');
ok(S('builtin-x').verdict === 'BUILT-IN, UNUSED', `builtin-x BUILT-IN (got ${S('builtin-x').verdict})`);
ok(S('alpha').avgTok > 900 && S('alpha').carryTok > 0, 'alpha load and carry tokens counted');
ok(R.baseline.windows >= 12, `baseline turns counted (${R.baseline.windows})`);
ok(fs.readFileSync(out, 'utf8').includes('## beta: WASTING TOKENS'), 'markdown report written');
ok(/WASTING TOKENS\s+beta/.test(stdout), 'console table lists beta');
ok(!R.skills.some(r => r.name === 'ancient'), 'old logs ignored');

// sentiment on real-world phrasing
const sent = t => execFileSync(process.execPath, [SCRIPT, '--sentiment', t], { encoding: 'utf8' }).trim();
for (const [t, want] of [["didn;t gave me sound", 'neg'], ['not like this', 'neg'], ['the ui is bullshit', 'neg'], ['try again', 'neg'], ['why so much stuff', 'neg'],
  ['thanks man', 'pos'], ['nice', 'pos'], ['post it man', 'neutral'], ['done??', 'neutral'], ["don't ask me stuff, use skill", 'neutral'], ['[Request interrupted by user]', 'neg']])
  ok(sent(t) === want, `sentiment "${t}" = ${want} (got ${sent(t)})`);

// bad input
let code = 0; try { execFileSync(process.execPath, [SCRIPT, '--home', path.join(HOME, 'nope')], { stdio: 'ignore' }); } catch (e) { code = e.status; }
ok(code === 1, 'missing logs folder exits 1');
code = 0; try { execFileSync(process.execPath, [SCRIPT, '--days', 'abc'], { stdio: 'ignore' }); } catch (e) { code = e.status; }
ok(code === 2, 'bad --days exits 2');

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
