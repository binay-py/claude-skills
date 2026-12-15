// Offline test: capture a local page twice (same, then changed) and compare. Skips without a browser.
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), script = path.join(here, '../scripts/visual-diff.mjs');
let color = '#2563eb';
const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(`<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0;font:16px sans-serif"><h1>Pricing</h1><div style="height:300px;background:${color}"></div><p>Static text</p></body>`); });
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-test-'));
const runIn = (cwd, ...a) => new Promise(res => {
  const c = spawn(process.execPath, [script, ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
  const t = setTimeout(() => c.kill(), 180000);
  // 'exit', not 'close': a helper process the script leaves behind may keep the pipes open
  c.on('exit', code => { clearTimeout(t); res({ status: code, stdout: out, stderr: '' }); });
});
const run = (...a) => runIn(process.cwd(), ...a);
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✘'} ${m}`); };
try {
  const a = await run('capture', url, '/', '--out', path.join(dir, 'a'));
  if (/no chromium|no chrome|BROWSER=/i.test(a.stdout + a.stderr) && a.status) { console.log('skip: no Chromium-based browser (set BROWSER)'); process.exit(0); }
  ok(a.status === 0 && fs.readdirSync(path.join(dir, 'a')).filter(f => f.endsWith('.png')).length >= 2, 'captured desktop + mobile');
  await run('capture', url, '/', '--out', path.join(dir, 'b'));
  const same = await run('compare', path.join(dir, 'a'), path.join(dir, 'b'), '--out', path.join(dir, 'r1'));
  ok(same.status === 0, 'identical captures: exit 0');
  color = '#dc2626';
  await run('capture', url, '/', '--out', path.join(dir, 'c'));
  const diff = await run('compare', path.join(dir, 'a'), path.join(dir, 'c'), '--out', path.join(dir, 'r2'));
  ok(diff.status === 1, 'changed colour: exit 1');
  const rep = JSON.parse(fs.readFileSync(path.join(dir, 'r2', 'report.json'), 'utf8'));
  ok(JSON.stringify(rep).includes('%') || JSON.stringify(rep).match(/"(pct|percent|changed)[^"]*":\s*[1-9]/), 'report records how much changed');
  ok(fs.existsSync(path.join(dir, 'r2', 'index.html')), 'HTML report written');
} catch (e) { ok(false, 'run failed: ' + e.message); }
finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${pass}/${pass + fail} checks passed`); process.exit(fail ? 1 : 0);
