// Offline test: a local two-page site with planted problems. Skips if no Chromium-based browser is installed.
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), script = path.join(here, '../scripts/site-qa.mjs');
const pages = {
  '/': '<!doctype html><html><head><title>Home</title><meta name="viewport" content="width=device-width"><meta name="description" content="test"></head><body><h1>Home</h1><img src="/missing.png" alt=""><img src="/ok.svg"><a href="/two">two</a> <a href="/gone">gone</a><script>console.error("planted error")</script></body></html>',
  '/two': '<!doctype html><html><head><title>Two</title><meta name="viewport" content="width=device-width"></head><body><h1>Two</h1><div style="width:2000px">wide</div></body></html>',
  '/ok.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
};
const srv = http.createServer((q, r) => { const b = pages[q.url.split('?')[0]]; if (!b) { r.writeHead(404); return r.end('nope'); } r.writeHead(200, { 'content-type': q.url.endsWith('.svg') ? 'image/svg+xml' : 'text/html' }); r.end(b); });
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const runIn = (cwd, ...a) => new Promise(res => {
  const c = spawn(process.execPath, [script, ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
  const t = setTimeout(() => c.kill(), 180000);
  // 'exit', not 'close': a helper process the script leaves behind may keep the pipes open
  c.on('exit', code => { clearTimeout(t); res({ status: code, stdout: out, stderr: '' }); });
});
const url = `http://127.0.0.1:${srv.address().port}/`, out = fs.mkdtempSync(path.join(os.tmpdir(), 'site-qa-test-'));
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✘'} ${m}`); };
try {
  const r = await runIn(process.cwd(), url, '--no-external', '--max-pages', '5', '--out', out);
  const all = (r.stdout || '') + (r.stderr || '');
  if (/no chromium|no chrome|BROWSER=/i.test(all) && !fs.existsSync(path.join(out, 'report.json'))) { console.log('skip: no Chromium-based browser (set BROWSER)'); process.exit(0); }
  const rep = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  const text = JSON.stringify(rep.issues).toLowerCase();
  ok(rep.pages.length >= 2, `crawled ${rep.pages.length} pages`);
  ok(/gone/.test(text) && /404/.test(text), 'broken link /gone (404) reported');
  ok(/missing\.png/.test(text), 'broken image reported');
  ok(/planted error/.test(text), 'console error reported');
  ok(/alt/.test(text), 'image without alt reported');
  ok(/scroll|wide|overflow/.test(text), 'sideways scroll on mobile reported');
  ok(fs.existsSync(path.join(out, 'desktop.png')) && fs.existsSync(path.join(out, 'mobile.png')), 'desktop and mobile screenshots written');
} catch (e) { ok(false, 'run failed: ' + e.message); }
finally { srv.close(); fs.rmSync(out, { recursive: true, force: true }); }
console.log(`\n${pass}/${pass + fail} checks passed`); process.exit(fail ? 1 : 0);
