// Live test of the MCP server against a throwaway headless Chrome/Edge (never the user's browser).
// Skips when no browser is installed. Usage: node tests/mcp-live.mjs   (CHROME_PATH=... to pick one)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const candidates = [process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
const existing = process.env.CDP_LIVE_EXISTING === '1';
const exe = existing ? 'existing' : candidates.find(p => p && fs.existsSync(p));
if (!exe) { console.log('skip: no Chrome/Edge found (set CHROME_PATH)'); process.exit(0); }

// fixture site
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(fs.readFileSync(path.join(here, 'fixture.html'))); }
  if (req.url === '/report.csv') { res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' }); return res.end('a,b\n1,2\n'); }
  if (req.url.startsWith('/api/slow')) return void setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":{"offers":[{"amount":1},{"amount":12999}]},"access_token":"BODYSECRET"}'); }, 1100);
  if (req.url === '/api/fail') { res.writeHead(500); return res.end('broken'); }
  if (req.url === '/api/ok') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}'); }
  res.writeHead(404); res.end('nope');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${server.address().port}/`;

// throwaway browser
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-test-'));
const port = 9555 + Math.floor(Math.random() * 300);
const br = existing ? null : spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
let ws = existing ? 'existing' : null;
for (let i = 0; i < 60 && !ws; i++) { try { ws = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch { await sleep(250); } }
if (!ws) throw new Error('browser did not start');

// files to upload
const up = path.join(profile, 'clip.mp4'), up2 = path.join(profile, 'face.png');
fs.writeFileSync(up, 'fake video'); fs.writeFileSync(up2, 'fake png');

const mcp = spawn(process.execPath, [path.join(here, '../scripts/mcp.mjs')], { env: existing ? { ...process.env, CDP_JOBS: path.join(profile, 'jobs') } : { ...process.env, CDP_URL: ws, CDP_RELAY_PORT: '9399', CDP_JOBS: path.join(profile, 'jobs') }, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', id = 0; const waiting = new Map();
mcp.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise(r => { const n = ++id; waiting.set(n, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
const call = async (name, args = {}) => {
  const m = await rpc('tools/call', { name, arguments: args });
  const c = m.result?.content?.[0];
  return { err: !!m.result?.isError, text: c?.type === 'text' ? c.text : '', image: c?.type === 'image' ? c.data : null };
};

let pass = 0, failed = 0;
const check = async (label, name, args, test) => {
  const t0 = Date.now(), r = await call(name, args), ms = Date.now() - t0;
  let ok = false; try { ok = !!test(r); } catch {}
  ok ? pass++ : failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label} (${ms} ms)${ok ? '' : '\n     ' + (r.text || '').replace(/\n/g, '\n     ').slice(0, 900)}`);
  return r;
};

try {
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  const tools = (await rpc('tools/list', {})).result.tools.map(t => t.name);
  console.log(tools.length, 'tools:', tools.join(' '));

  await check('open', 'browser_open', { url: site }, r => !r.err && /webcdp test page/.test(r.text));
  await check('read lists elements', 'browser_read', {}, r => /button "Save"/.test(r.text) && /Shadow go/.test(r.text));
  await check('click by text reports new text', 'browser_click', { text: 'Save' }, r => /clicked button "Save"/.test(r.text) && /Saved!/.test(r.text));
  await check('exact text picks the right one', 'browser_click', { text: 'Save draft' }, r => /Draft kept/.test(r.text));
  await check('waits for a late element', 'browser_click', { text: 'Late button' }, r => /late ok/.test(r.text));
  await check('not found suggests near matches', 'browser_click', { text: 'Save changes' }, r => r.err && /Similar on the page/.test(r.text) && /"Save"/.test(r.text));
  await check('covered element is explained', 'browser_click', { text: 'Hidden under banner' }, r => r.err && /covered by/.test(r.text));
  await check('click inside the banner', 'browser_click', { text: 'Accept' }, r => !r.err && /disappeared|no visible change|new text/.test(r.text));
  await check('now the covered one works', 'browser_click', { text: 'Hidden under banner' }, r => /under clicked/.test(r.text));
  await check('dialog opens with its controls listed', 'browser_click', { text: 'Delete account' }, r => /dialog open/.test(r.text) && /Confirm/.test(r.text));
  await check('click in dialog', 'browser_click', { text: 'Cancel' }, r => /dialog closed/.test(r.text));
  await check('shadow DOM button', 'browser_click', { text: 'Shadow go' }, r => /shadow ok/.test(r.text));
  await check('button inside an iframe', 'browser_click', { text: 'Frame button' }, r => !r.err && /frame clicked/.test(r.text));
  await check('type into an iframe field', 'browser_type', { field: 'Frame note', text: 'hi frame' }, r => !r.err);
  await check('iframe field has the text', 'browser_eval', { js: 'document.getElementById("fr").contentDocument.getElementById("fn").value' }, r => r.text === 'hi frame');
  await check('find by purpose: search bar', 'browser_find', { query: 'search bar' }, r => /^\[\d+\] input:search "Search products"/.test(r.text));
  await check('find by purpose: login button', 'browser_find', { query: 'login button' }, r => /^\[\d+\] link "Sign in"/.test(r.text));
  await check('read elements only', 'browser_read', { mode: 'elements' }, r => /Interactive elements/.test(r.text) && !/First sentence/.test(r.text));
  await check('read article only', 'browser_read', { mode: 'article' }, r => /First sentence/.test(r.text) && !/Interactive elements/.test(r.text) && !/Hidden under banner/.test(r.text));
  await check('triple click selects a paragraph', 'browser_mouse', { action: 'triple', selector: '#para' }, r => /selected "First sentence/.test(r.text));
  await check('zoomed region screenshot', 'browser_screenshot', { region: [0, 0, 200, 100] }, r => !!r.image);
  await check('read lists iframe elements', 'browser_read', {}, r => /button "Frame button"/.test(r.text) && /\[frame\]/.test(r.text));
  await check('div used as a button', 'browser_click', { text: 'Next step' }, r => /went to step 2/.test(r.text));
  await check('type by label', 'browser_type', { field: 'Email', text: 'me@example.com' }, r => /typed into input:text "Email"/.test(r.text));
  await check('clear and retype', 'browser_type', { field: 'Email', text: 'new@example.com', clear: true }, r => !r.err);
  await check('typed value is right', 'browser_eval', { js: 'document.getElementById("email").value' }, r => r.text === 'new@example.com');
  await check('type into an editor whose click keeps the old focus', 'browser_type', { selector: '#sticky', text: 'sticky text' }, r => !r.err);
  await check('text went to the editor, not the old field', 'browser_eval', { js: 'document.getElementById("stickyed").innerText.trim() + "|" + document.getElementById("email").value' }, r => r.text === 'sticky text|new@example.com');
  await check('React-style input gets the value', 'browser_type', { field: 'Nickname', text: 'binay' }, r => /set directly/.test(r.text) && /nickname=binay/.test(r.text));
  await check('native select', 'browser_select', { field: 'Country', option: 'Nepal' }, r => /chose "Nepal"/.test(r.text));
  await check('select value is right', 'browser_eval', { js: 'document.getElementById("country").value' }, r => r.text === 'np');
  await check('custom dropdown', 'browser_select', { field: 'Plan', option: 'Pro yearly' }, r => /chose option "Pro yearly"/.test(r.text));
  await check('searchable dropdown', 'browser_select', { field: 'City', option: 'Pokhara' }, r => /city=Pokhara/.test(r.text));
  await check('missing option lists choices', 'browser_select', { field: 'Country', option: 'Bhutan' }, r => r.err && /India/.test(r.text));
  await check('upload via button + file picker', 'browser_upload', { text: 'Upload video', files: [up, up2] }, r => /picked clip\.mp4,face\.png/.test(r.text));
  await check('upload to a labelled field', 'browser_upload', { text: 'Avatar', files: [up2] }, r => /avatar face\.png/.test(r.text));
  await check('upload missing file is refused', 'browser_upload', { text: 'Avatar', files: [path.join(profile, 'nope.png')] }, r => r.err && /file not found/.test(r.text));
  await check('eval with top-level await', 'browser_eval', { js: 'const r = await fetch("/api/ok"); (await r.json()).ok' }, r => r.text === 'true');
  await check('eval error is plain', 'browser_eval', { js: 'nope.x' }, r => r.err && /page error: ReferenceError/.test(r.text));
  await check('wait for text', 'browser_wait', { text: 'Saved!' }, r => r.text === 'found');
  await check('wait timeout says what is there', 'browser_wait', { text: 'Never here', timeout_ms: 800 }, r => r.err && /did not appear/.test(r.text));
  await check('wait until gone', 'browser_wait', { text: 'We use cookies', gone: true, timeout_ms: 2000 }, r => r.text === 'gone');
  await check('key press reports change', 'browser_key', { key: 'Tab' }, r => !r.err && /pressed Tab/.test(r.text));
  await check('element screenshot', 'browser_screenshot', { text: 'Save', width: 400 }, r => r.image && r.image.length < 40000);
  await check('page screenshot', 'browser_screenshot', { width: 800 }, r => !!r.image);
  await check('scroll to element', 'browser_scroll', { text: 'Go to second' }, r => /scrolled to link "Go to second"/.test(r.text));
  await check('stale ref is explained', 'browser_click', { ref: 999 }, r => r.err && /gone: the page changed/.test(r.text));
  await check('bad selector is explained', 'browser_click', { selector: 'xpath=//button' }, r => r.err && /bad CSS selector/.test(r.text));

  await check('console errors captured', 'browser_logs', { kind: 'console', errors_only: true }, r => /test error message/.test(r.text) && !/page ready/.test(r.text));
  await check('failed requests captured', 'browser_logs', { kind: 'network', errors_only: true }, r => /GET 404 fetch .*missing\.json/.test(r.text));
  await check('response body', 'browser_logs', { kind: 'network', body_for: 'api/ok' }, r => /\{"ok":true\}/.test(r.text));
  await check('hover', 'browser_mouse', { action: 'hover', text: 'Hover me' }, r => /Tooltip shown/.test(r.text));
  await check('double click', 'browser_mouse', { action: 'double', text: 'Double me' }, r => /double ok/.test(r.text));
  await check('right click, custom menu', 'browser_mouse', { action: 'right', text: 'Right me' }, r => /menu ok/.test(r.text) && !/suppressed/.test(r.text));
  await check('right click, native menu suppressed', 'browser_mouse', { action: 'right', text: 'Plain text' }, r => /suppressed/.test(r.text));
  await check('drag a slider by 80 px', 'browser_mouse', { action: 'drag', selector: '#knob', by_x: 80 }, r => /slid 80/.test(r.text));
  await check('HTML5 drag and drop', 'browser_mouse', { action: 'drag', text: 'Card A', to_text: 'Drop zone' }, r => /dropped card-a/.test(r.text));
  await call('browser_scroll', { text: 'Coord target' });
  await check('screenshot at 640 px', 'browser_screenshot', { width: 640 }, r => !!r.image);
  const pos = JSON.parse((await call('browser_eval', { js: 'const b = [...document.querySelectorAll("button")].find(x => x.textContent === "Coord target").getBoundingClientRect(); JSON.stringify([(b.x + b.width / 2) * 640 / innerWidth, (b.y + b.height / 2) * 640 / innerWidth])' })).text);
  await check('click at screenshot pixel', 'browser_mouse', { action: 'click', x: pos[0], y: pos[1] }, r => /coord ok/.test(r.text));
  await check('confirm dialog is reported, not a hang', 'browser_click', { text: 'Remove item' }, r => /confirm dialog is open: "Sure to remove\?"/.test(r.text));
  await check('other tools refuse while it is open', 'browser_read', {}, r => r.err && /browser_dialog/.test(r.text));
  await check('accept the confirm', 'browser_dialog', { action: 'accept' }, r => /accepted the confirm/.test(r.text));
  await check('page continued', 'browser_wait', { text: 'confirmed' }, r => r.text === 'found');
  await check('prompt answered', 'browser_click', { text: 'Ask name' }, r => /prompt dialog/.test(r.text));
  await check('answer the prompt', 'browser_dialog', { action: 'accept', text: 'Binay' }, r => !r.err);
  await check('prompt value used', 'browser_wait', { text: 'name=Binay' }, r => r.text === 'found');
  const dl = path.join(profile, 'dl');
  await check('download a file', 'browser_download', { text: 'Download report', folder: dl }, r => /saved .*report\.csv/.test(r.text) && fs.readFileSync(path.join(dl, 'report.csv'), 'utf8') === 'a,b\n1,2\n');
  await check('download again gets a new name', 'browser_download', { text: 'Download report', folder: dl }, r => /report \(1\)\.csv/.test(r.text));
  await check('batch', 'browser_batch', { steps: [{ tool: 'browser_type', args: { field: 'Email', text: 'b@x.com', clear: true } }, { tool: 'browser_click', args: { text: 'Save draft' } }] }, r => /1\. browser_type: typed/.test(r.text) && /2\. browser_click: clicked/.test(r.text));
  await check('batch stops at an error', 'browser_batch', { steps: [{ tool: 'browser_click', args: { text: 'Nope zzz' } }, { tool: 'browser_click', args: { text: 'Save' } }] }, r => /1\. browser_click FAILED/.test(r.text) && /1 step\(s\) not run/.test(r.text));
  await check('emulate iPhone', 'browser_viewport', { device: 'iphone' }, r => /390x844 at 3x pixels, touch/.test(r.text));
  await check('iPhone user agent', 'browser_eval', { js: 'navigator.userAgent' }, r => /iPhone/.test(r.text));
  await check('reset viewport', 'browser_viewport', { device: 'reset' }, r => !/390x/.test(r.text) && /viewport now/.test(r.text));
  // without ffmpeg (GitHub's macOS runners) the frames are kept as JPEGs instead of a file: skip these two
  const hasFfmpeg = (await import('node:child_process')).spawnSync('ffmpeg', ['-version']).status === 0;
  if (!hasFfmpeg) console.log('skip record gif/mp4: ffmpeg not installed');
  for (const ext of hasFfmpeg ? ['gif', 'mp4'] : []) {
    await call('browser_record', { action: 'start' });
    await call('browser_click', { text: 'Save draft' }); await call('browser_mouse', { action: 'drag', selector: '#knob', by_x: 120 }); await sleep(500);
    await check('record ' + ext, 'browser_record', { action: 'stop', file: path.join(profile, 'rec.' + ext) }, r => new RegExp('saved .*rec\\.' + ext).test(r.text) && fs.statSync(path.join(profile, 'rec.' + ext)).size > 1000);
  }
  await check('navigate reloads', 'browser_navigate', { url: site + '?again' }, r => /\?again/.test(r.text));
  await check('read after navigate', 'browser_read', { in_view_only: true }, r => /Test page/.test(r.text));
  // browser_control
  const ev = async expr => (await call('browser_eval', { js: expr })).text;
  await check('mock an API', 'browser_control', { action: 'mock', url: '*/api/mocked*', body: '{"fake":42}' }, r => /mocking/.test(r.text));
  { const t = await ev(`(await (await fetch('/api/mocked')).json()).fake`); t === '42' ? pass++ : failed++; console.log(`${t === '42' ? 'ok  ' : 'FAIL'} mocked fetch returns the fake body${t === '42' ? '' : ': ' + t}`); }
  await check('mock off', 'browser_control', { action: 'mock', op: 'off' }, r => /cleared/.test(r.text));
  await check('block a URL', 'browser_control', { action: 'block', patterns: ['*api/ok*'] }, r => /blocking 1/.test(r.text));
  { const t = await ev(`await fetch('/api/ok').then(() => 'loaded', () => 'blocked')`); t.includes('blocked') ? pass++ : failed++; console.log(`${t.includes('blocked') ? 'ok  ' : 'FAIL'} blocked request fails${t.includes('blocked') ? '' : ': ' + t}`); }
  await check('block off', 'browser_control', { action: 'block', op: 'off' }, r => /nothing/.test(r.text));
  await check('offline', 'browser_control', { action: 'network', op: 'offline' }, r => /offline/.test(r.text));
  { const t = await ev(`await fetch('/api/ok?x=' + Math.random()).then(() => 'online', () => 'offline')`); t.includes('offline') ? pass++ : failed++; console.log(`${t.includes('offline') ? 'ok  ' : 'FAIL'} fetch fails while offline${t.includes('offline') ? '' : ': ' + t}`); }
  await check('network back', 'browser_control', { action: 'network', op: 'off' }, r => /normal/.test(r.text));
  await check('cookie set', 'browser_control', { action: 'cookies', op: 'set', name: 'cdptest', value: 'yum' }, r => /set/.test(r.text));
  await check('cookie get', 'browser_control', { action: 'cookies', name: 'cdptest' }, r => /cdptest=yum/.test(r.text));
  await check('cookie clear', 'browser_control', { action: 'cookies', op: 'clear' }, r => /deleted [1-9]/.test(r.text));
  await check('storage set', 'browser_control', { action: 'storage', op: 'set', name: 'k1', value: 'v1' }, r => /set/.test(r.text));
  await check('storage get', 'browser_control', { action: 'storage', name: 'k1' }, r => /k1 = v1/.test(r.text));
  await check('storage clear', 'browser_control', { action: 'storage', op: 'clear' }, r => /cleared/.test(r.text));
  await check('dark mode + timezone', 'browser_control', { action: 'emulate', dark: true, timezone: 'Asia/Kathmandu' }, r => /dark mode/.test(r.text));
  { const t = await ev(`matchMedia('(prefers-color-scheme: dark)').matches + ' ' + Intl.DateTimeFormat().resolvedOptions().timeZone`); const ok = /true Asia\/Kath?mandu/.test(t); ok ? pass++ : failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} page sees dark mode and timezone${ok ? '' : ': ' + t}`); }
  await check('emulate reset', 'browser_control', { action: 'emulate', op: 'reset' }, r => /reset/.test(r.text));
  await check('save as PDF', 'browser_control', { action: 'pdf', file: path.join(profile, 'page.pdf') }, r => /saved/.test(r.text) && fs.readFileSync(path.join(profile, 'page.pdf')).slice(0, 4).toString() === '%PDF');
  fs.mkdirSync(path.join(profile, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'jobs', 'hello.mjs'), "export default async ({ tabs, log }) => log('hello job, tabs: ' + (await tabs()).length);");
  await check('job list', 'browser_control', { action: 'job', op: 'list' }, r => /hello\.mjs/.test(r.text));
  await check('job run', 'browser_control', { action: 'job', file: 'hello' }, r => /finished/.test(r.text) && /hello job, tabs: \d+/.test(r.text));

  await call('browser_eval', { js: `document.body.insertAdjacentHTML('afterbegin', '<button id=slow>Save slowly</button><button id=bad>Save badly</button><p id=res></p>'); window.saveSlowly = async () => { const r = await fetch('/api/slow?item=5', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer HEADSECRET' }, body: JSON.stringify({ name: 'momo', password: 'PAYSECRET' }) }); const j = await r.json(); res.textContent = 'Slow result Rs. ' + j.data.offers[1].amount.toLocaleString('en-US'); }; slow.onclick = () => saveSlowly(); bad.onclick = async () => { await fetch('/api/fail'); throw new Error('boom after saving'); }; 1` });
  await check('click waits for the answer of a slow request', 'browser_click', { text: 'Save slowly' }, r => /Slow result Rs\. 12,999/.test(r.text) && !/request failed/.test(r.text));
  await check('click reports the failed request and page error', 'browser_click', { text: 'Save badly' }, r => /request failed: #\d+ GET 500 .*api\/fail/.test(r.text) && /page error: Uncaught Error: boom/.test(r.text));
  const src = await check('find where a value came from', 'browser_logs', { kind: 'network', find: 'Rs. 12,999' }, r => /#\d+ POST .*api\/slow/.test(r.text) && /data\.offers\[1\]\.amount = 12999/.test(r.text));
  await check('request details, secrets hidden', 'browser_logs', { kind: 'network', request: +/#(\d+) POST/.exec(src.text)?.[1] }, r => /"name": "momo"/.test(r.text) && /saveSlowly/.test(r.text) && /amount: 1/.test(r.text) && !/HEADSECRET|PAYSECRET|BODYSECRET/.test(r.text));
  await check('missing element on a quiet page fails soon', 'browser_click', { text: 'Nothing like this' }, r => r.err && /Nothing visible/.test(r.text));
  if (!existing) { // installs an extension, so never in the user's own browser
    const home = fs.realpathSync.native(profile), good = path.join(home, 'my ext'), broken = path.join(home, 'broken ext');
    for (const d of [good, broken]) fs.mkdirSync(d);
    const manifest = JSON.stringify({ manifest_version: 3, name: 'Load test', version: '1.0' });
    fs.writeFileSync(path.join(good, 'manifest.json'), manifest); fs.writeFileSync(path.join(broken, 'manifest.json'), '{ "name": }');
    await check('extension load', 'browser_extension', { action: 'load', ext: good, open: site + '?opened' }, r => !r.err && /turned developer mode on\ninstalled Load test 1\.0/.test(r.text) && /no errors/.test(r.text));
    await check('extension load opens the page', 'browser_tabs', {}, r => /\?opened/.test(r.text));
    await check('extension load again reloads', 'browser_extension', { action: 'load', ext: good }, r => /^reloaded Load test/.test(r.text));
    await check('extension load, broken manifest', 'browser_extension', { action: 'load', ext: broken }, r => /broken ext did not load: Manifest is not valid JSON/.test(r.text));
    await check('extension load, no manifest', 'browser_extension', { action: 'load', ext: path.join(profile, 'jobs') }, r => r.err && /no manifest\.json/.test(r.text));
    await check('extension load leaves no placeholder', 'browser_extension', { action: 'list' }, r => r.text.includes(good) && !/placeholder|broken/i.test(r.text) && fs.readFileSync(path.join(good, 'manifest.json'), 'utf8') === manifest);
  }
  await check('close', 'browser_close', {}, r => r.text === 'closed');
  if (!existing) { // the installed extension must still be there after the browser restarts
    const off = new Promise(r => br.once('exit', r)), w = new WebSocket(ws); await new Promise(r => { w.onopen = r; }); w.send('{"id":1,"method":"Browser.close"}'); await off;
    const again = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
    let url; for (let i = 0; i < 80 && !url; i++) { try { url = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch { await sleep(250); } }
    const out = await new Promise(r => { const c = spawn(process.execPath, [path.join(here, '../scripts/cdp.mjs'), 'ext', 'list'], { env: { ...process.env, CDP_URL: url, CDP_RELAY_PORT: '9399' } }); let t = ''; c.stdout.on('data', d => { t += d; }); c.stderr.on('data', d => { t += d; }); c.on('exit', () => r(t)); });
    const ok = /on\s+unpacked\s+Load test/.test(out) && out.includes('my ext') && !/placeholder/.test(out); ok ? pass++ : failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} extension survives a browser restart${ok ? '' : '\n' + out}`);
    const gone = new Promise(r => again.once('exit', r)); again.kill(); await gone;
  }
} finally {
  mcp.stdin.end(); await sleep(300); mcp.kill();
  if (!existing) try { const b = await fetch(`http://127.0.0.1:${port}/json/version`); if (b.ok) { const w = new WebSocket((await b.json()).webSocketDebuggerUrl); await new Promise(r => { w.onopen = r; w.onerror = r; }); w.send(JSON.stringify({ id: 1, method: 'Browser.close' })); await sleep(1500); } } catch {}
  br?.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
