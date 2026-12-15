#!/usr/bin/env node
// gif-maker — sharp, small, smooth GIFs (and MP4/WebP) from HTML animations, terminal sessions, video clips
// or images. Needs ffmpeg on PATH; html/terminal modes also need Chrome, Edge, Brave or Chromium (headless,
// temporary profile). Zero npm dependencies. Node 22+.
//
//   node gif.mjs html <file.html|url> --dur 4 [--size 800x450] [--fps 24] --out anim.gif
//   node gif.mjs terminal <session.txt> [--size 900x520] [--theme dark|light] --out demo.gif
//   node gif.mjs video <clip.mp4> [--start 3 --dur 5] [--width 720] [--crop W:H:X:Y] [--speed 1.5] [--text "Caption"] --out clip.gif
//   node gif.mjs images <a.png> <b.png> ... [--hold 1.6] [--fade 0.4] [--size 1000x600] [--text "Caption"] --out slides.gif
//   node gif.mjs optimize <in.gif|in.mp4> --max-mb 3 --out small.gif
// Common: --max-mb N (default 5: shrinks fps → colors → width until it fits), --fps, --colors 256,
//         --loop 0 (forever) | -1 (once), --mp4 / --webp (also write those), --keep (keep frames)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2), mode = argv[0];
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = n => argv.includes('--' + n);
const positional = []; for (let i = 1; i < argv.length; i++) { if (argv[i].startsWith('--')) { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') && !['mp4', 'webp', 'keep', 'pingpong', 'light'].includes(argv[i].slice(2))) i++; continue; } positional.push(argv[i]); }
const OUT = path.resolve(opt('out', 'out.gif'));
const MAX_MB = Number(opt('max-mb', 5)), LOOP = opt('loop', '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const die = m => { console.error('✘ ' + m); process.exit(1); };
const ff = (args, label) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }); if (r.status) die(`ffmpeg failed (${label}): ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`); };
const probe = f => { const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,nb_frames:stream_side_data=rotation:format=duration', '-of', 'json', f], { encoding: 'utf8' }); try { return JSON.parse(r.stdout); } catch { return null; } };
if (spawnSync('ffmpeg', ['-version']).status !== 0) die('ffmpeg not found on PATH (install it: winget install ffmpeg / brew install ffmpeg / apt install ffmpeg)');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gif-maker-'));
process.on('exit', () => { if (!flag('keep')) fs.rmSync(work, { recursive: true, force: true }); else console.log('frames kept in ' + work); });

// ---------- encoder with size budget ----------
// input: { args: [...ffmpeg input args], filter: 'scale=..' (pre-palette chain), fps, width }
function encode({ inputArgs, chain = '', fps, width, colors = Number(opt('colors', 256)) }) {
  const attempt = (fps, width, colors) => {
    const base = [chain, fps ? `fps=${fps}` : '', width ? `scale=${width}:-2:flags=lanczos` : ''].filter(Boolean).join(',') || 'null';
    const dither = colors >= 128 ? 'sierra2_4a' : 'bayer:bayer_scale=3';
    ff([...inputArgs, '-filter_complex', `[0:v]${base},split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff:reserve_transparent=0[p];[b][p]paletteuse=dither=${dither}:diff_mode=rectangle`, '-loop', LOOP, OUT], 'gif');
    return fs.statSync(OUT).size;
  };
  let size = attempt(fps, width, colors), steps = 0;
  const limit = MAX_MB * 1024 * 1024;
  while (size > limit && steps < 10) {
    steps++;
    if (fps && fps > 12) fps = Math.max(12, Math.round(fps * 0.75));
    else if (colors > 64) colors = Math.max(64, colors / 2);
    else if (width && width > 320) width = Math.round(width * 0.85 / 2) * 2;
    else break;
    console.log(`  ${(size / 1048576).toFixed(2)} MB > ${MAX_MB} MB: retrying at ${fps || 'src'} fps, ${colors} colors, ${width || 'src'} px`);
    size = attempt(fps, width, colors);
  }
  if (flag('mp4')) ff([...inputArgs, '-vf', [chain, fps ? `fps=${fps}` : '', width ? `scale=${width}:-2:flags=lanczos` : 'scale=trunc(iw/2)*2:trunc(ih/2)*2'].filter(Boolean).join(','), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-an', '-movflags', '+faststart', OUT.replace(/\.gif$/i, '') + '.mp4'], 'mp4');
  if (flag('webp')) ff([...inputArgs, '-vf', [chain, fps ? `fps=${fps}` : '', width ? `scale=${width}:-2:flags=lanczos` : ''].filter(Boolean).join(',') || 'null', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', '-loop', LOOP === '-1' ? '1' : '0', '-an', OUT.replace(/\.gif$/i, '') + '.webp'], 'webp');
  const p = probe(OUT), st = p?.streams?.[0] || {};
  console.log(`✓ ${OUT}  ${st.width}x${st.height} · ${(size / 1048576).toFixed(2)} MB · ${fps || 'src'} fps · ${colors} colors${size > limit ? `  (still over ${MAX_MB} MB: shorten it or lower --width)` : ''}`);
  if (flag('mp4')) console.log('  + ' + OUT.replace(/\.gif$/i, '') + '.mp4');
  if (flag('webp')) console.log('  + ' + OUT.replace(/\.gif$/i, '') + '.webp');
}

// ---------- headless browser with a virtual clock ----------
function findBrowser(soft) {
  if (process.env.BROWSER) return process.env.BROWSER;
  const P = process.env.PROGRAMFILES || 'C:/Program Files', P86 = process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', L = process.env.LOCALAPPDATA || '';
  const c = process.platform === 'win32' ? [`${P}/Google/Chrome/Application/chrome.exe`, `${L}/Google/Chrome/Application/chrome.exe`, `${P86}/Microsoft/Edge/Application/msedge.exe`, `${P}/Microsoft/Edge/Application/msedge.exe`, `${P}/BraveSoftware/Brave-Browser/Application/brave.exe`, `${L}/BraveSoftware/Brave-Browser/Application/brave.exe`]
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/chromium-freeworld', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/brave-browser', '/usr/bin/brave-browser-stable', '/opt/brave.com/brave/brave', '/opt/google/chrome/chrome', '/snap/bin/chromium',
      ...(process.env.PATH || '').split(':').filter(Boolean).flatMap(d => ['google-chrome', 'chromium', 'chromium-browser', 'brave-browser', 'brave', 'microsoft-edge'].map(n => d + '/' + n))];
  return c.find(p => fs.existsSync(p)) || (soft ? null : die('no Chromium-based browser found; set BROWSER=/path/to/chrome'));
}
// Replaces the page's clock: requestAnimationFrame, performance.now, Date.now, setTimeout/setInterval and all
// CSS/Web Animations advance only when we say so, so every frame is exact and the GIF loops cleanly.
const CLOCK = `(() => {
  let now = 0; const start = 1700000000000; let rafs = []; let timers = []; let tid = 1; const seen = new Map();
  performance.now = () => now; Date.now = () => start + now;
  window.requestAnimationFrame = cb => { rafs.push(cb); return rafs.length; };
  window.cancelAnimationFrame = () => {};
  window.setTimeout = (fn, ms = 0, ...a) => { const id = tid++; timers.push({ id, at: now + Math.max(0, ms), fn, a }); return id; };
  window.setInterval = (fn, ms = 0, ...a) => { const id = tid++; timers.push({ id, at: now + Math.max(1, ms), fn, a, every: Math.max(1, ms) }); return id; };
  window.clearTimeout = window.clearInterval = id => { timers = timers.filter(t => t.id !== id); };
  const syncAnims = () => { for (const an of document.getAnimations()) { if (!seen.has(an)) seen.set(an, now - (an.currentTime || 0)); an.pause(); an.currentTime = now - seen.get(an); } };
  window.__gif = { advance(ms) { const end = now + ms;
      for (;;) { timers.sort((x, y) => x.at - y.at); const t = timers[0]; if (!t || t.at > end) break; now = t.at; if (t.every) t.at += t.every; else timers.shift(); try { typeof t.fn === 'function' ? t.fn(...t.a) : 0; } catch (e) {} }
      now = end; const run = rafs; rafs = []; for (const cb of run) { try { cb(now); } catch (e) {} } syncAnims(); },
    get now() { return now; } };
  document.addEventListener('DOMContentLoaded', syncAnims);
})();`;
// ---------- headless browser lifecycle ----------
// On Windows, --headless=new still creates real (hidden) browser windows, and a browser that gets force-killed
// leaves its pages stuck in Alt+Tab (blank entries titled after the pages, until Explorer restarts). Hidden
// windows ignore a normal "taskkill" close, so the only clean way out is Browser.close over the DevTools
// connection. Every exit path uses it and waits up to 15 s (Edge can take ~13 s): normal close, Ctrl+C, crashes
// (via a short synchronous helper process), and browsers that earlier runs left behind when they were killed
// outright (closed on the next start). A force-kill is only the last resort when the browser ignores that.
const alivePid = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const rmDir = dir => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} };
const GRACE_MS = 15000;
// Run in a child process so it also works synchronously from the 'exit' handler: Browser.close, then wait for the pid.
const CLOSER = `const [f, pid, ms] = process.argv.slice(1), t0 = Date.now();
const alive = () => { if (!+pid) return Date.now() - t0 < 1500; try { process.kill(+pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
try { const [port, p] = require('fs').readFileSync(f, 'utf8').trim().split(/\\r?\\n/);
  const ws = new WebSocket('ws://127.0.0.1:' + port + p); ws.onerror = () => {};
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); } catch {}
setInterval(() => { if (!alive() || Date.now() - t0 > +ms) process.exit(0); }, 150);`;
// Watchdog, started detached next to the browser: if this script is killed outright (a timeout, a closed
// terminal), Windows would otherwise force-kill the browser with it (Node's job object), which is exactly what
// leaves the stuck Alt+Tab entries. The watchdog closes it cleanly instead, then exits.
const GUARD = `const [f, parent, child] = process.argv.slice(1), cp = require('child_process');
const alive = p => { try { process.kill(+p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const iv = setInterval(() => {
  if (!alive(child)) process.exit(0);
  if (alive(parent)) return;
  clearInterval(iv);
  cp.spawnSync(process.execPath, ['-e', ${JSON.stringify(CLOSER)}, f, child, '${GRACE_MS}'], { stdio: 'ignore', windowsHide: true });
  try { if (alive(child)) process.platform === 'win32' ? cp.spawnSync('taskkill', ['/PID', child, '/T', '/F'], { stdio: 'ignore', windowsHide: true }) : process.kill(+child, 'SIGKILL'); } catch {}
  process.exit(0);
}, 500);`;
function closeSync(dir, pid) {
  try { spawnSync(process.execPath, ['-e', CLOSER, path.join(dir, 'DevToolsActivePort'), String(pid), String(GRACE_MS)], { stdio: 'ignore', windowsHide: true, timeout: GRACE_MS + 5000 }); } catch {}
}
function killTree(pid) { // last resort only
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(pid, 'SIGKILL');
  } catch {}
}
async function sweepStale(prefix) {
  let names = []; try { names = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith(prefix)); } catch {}
  for (const n of names) {
    const dir = path.join(os.tmpdir(), n);
    let owner = null; try { owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')); } catch {}
    let age = 0; try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch { continue; }
    if (owner ? alivePid(owner.node) : age < 30 * 60e3) continue; // another run may still be using it
    // Browser.close reaches only the exact instance that wrote this profile (the ws path is unique per instance);
    // its pid is unknown here, so wait on the profile folder instead: it can be removed once the browser is gone.
    closeSync(dir, '');
    for (let t = 0; t < GRACE_MS && fs.existsSync(dir); t += 500) { rmDir(dir); if (fs.existsSync(dir)) await sleep(500); }
  }
}
// Throwaway headless browser. stop() is synchronous so it also works from the 'exit' handler.
async function startBrowser(prefix, args = []) {
  await sweepStale(prefix);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(profile, 'owner.json'), JSON.stringify({ node: process.pid }));
  const proc = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--mute-audio', ...args, 'about:blank'],
    { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' }); // detached: not killed along with this script (see GUARD)
  const running = () => proc.exitCode === null && proc.signalCode === null;
  const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let stopped = false;
  const stop = () => {
    if (stopped) return; stopped = true;
    if (running() && alivePid(proc.pid)) closeSync(profile, proc.pid);
    if (running() && alivePid(proc.pid)) killTree(proc.pid);
    rmDir(profile);
    process.off('exit', stop); for (const s of SIGNALS) process.off(s, onSignal);
  };
  const onSignal = () => { stop(); process.exit(130); };
  process.on('exit', stop); for (const s of SIGNALS) process.on(s, onSignal);
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile) && running(); i++) await sleep(100);
  if (!fs.existsSync(portFile)) { stop(); throw new Error('browser did not start'); }
  await sleep(200);
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  try { spawn(process.execPath, ['-e', GUARD, portFile, String(process.pid), String(proc.pid)], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
  const waitExit = ms => Promise.race([running() ? new Promise(r => proc.once('exit', r)) : null, sleep(ms)]);
  // Graceful shutdown: Browser.close over the page's own connection, wait for the process to go, then make sure.
  const close = async (send, ws) => {
    try { await Promise.race([send('Browser.close'), sleep(1500)]); } catch {}
    try { ws.close(); } catch {}
    await waitExit(GRACE_MS); stop();
  };
  return { wsUrl: `ws://127.0.0.1:${port}${wsPath}`, close, stop };
}

async function recordPage(url, { width, height, fps, dur, scale = 1 }) {
  const br = await startBrowser('gif-maker-browser-', ['--force-color-profile=srgb', '--font-render-hinting=none']);
  let ws = null, send = null;
  try {
    ws = new WebSocket(br.wsUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pending = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } };
    // if the browser dies mid-recording, fail with a message instead of hanging on a reply that never comes
    let lost = null;
    ws.onclose = () => { lost = new Error('lost the connection to the browser (did it crash?)'); for (const { rej } of pending.values()) rej(lost); pending.clear(); };
    send = (method, params = {}, sessionId) => { if (lost) return Promise.reject(lost); const i = ++id; ws.send(JSON.stringify({ id: i, method, params, sessionId })); return new Promise((res, rej) => pending.set(i, { res, rej })); };
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = (m, p) => send(m, p, sessionId);
    await s('Page.enable');
    await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
    await s('Page.addScriptToEvaluateOnNewDocument', { source: CLOCK });
    await s('Page.navigate', { url });
    const ev = async e => (await s('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result.value;
    for (let i = 0; i < 200; i++) { await sleep(100); try { if (await ev(`document.readyState === 'complete' && !!window.__gif`)) break; } catch {} }
    await ev(`document.fonts ? document.fonts.ready.then(() => 1) : 1`);
    await ev(`Promise.all([...document.images].map(i => i.complete ? 1 : new Promise(r => { i.onload = i.onerror = r; })))`);
    const n = Math.max(1, Math.round(dur * fps)), step = 1000 / fps;
    process.stdout.write(`  recording ${n} frames at ${fps} fps…`);
    for (let f = 0; f < n; f++) {
      await ev(`window.__gif.advance(${f === 0 ? 0 : step})`);
      const { data } = await s('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      fs.writeFileSync(path.join(work, `f${String(f).padStart(5, '0')}.png`), Buffer.from(data, 'base64'));
    }
    process.stdout.write(' done\n');
  } finally { send ? await br.close(send, ws) : br.stop(); }
}
const parseSize = (s, d) => { const m = String(s || d).match(/^(\d+)x(\d+)$/); return m ? [Number(m[1]), Number(m[2])] : die('bad --size, use WIDTHxHEIGHT'); };
const framesInput = fps => ['-framerate', String(fps), '-i', path.join(work, 'f%05d.png')];

// ---------- captions (video / images --text) ----------
// drawtext shapes a whole line in the script of its first letter ("Day 1 दिन" breaks) and has no font fallback (emoji
// draw as boxes), so a caption with another script or emoji is drawn by the headless browser and overlaid as a PNG.
const BROWSER_TEXT = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]|\p{Emoji_Presentation}|\uFE0F/u;
async function captionPng(text, maxW, size, file) {
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = esc(text).replace(/(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*)/gu, '<span class="e">$1</span>');
  const page = path.join(work, 'caption.html');
  fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}
#c{position:absolute;left:0;top:0;white-space:nowrap;line-height:1.3;color:#fff;font-weight:900;paint-order:stroke fill;
font-family:"Segoe UI","Arial Black",Arial,"Nirmala UI",Mangal,"Noto Sans Devanagari","DejaVu Sans",sans-serif}
.e{-webkit-text-stroke:0}</style><div id="c">${html}</div>`);
  const br = await startBrowser('gif-maker-browser-', ['--force-color-profile=srgb', '--font-render-hinting=none']);
  let ws = null, send = null;
  try {
    ws = new WebSocket(br.wsUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pending = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } };
    send = (method, params = {}, sessionId) => { const i = ++id; ws.send(JSON.stringify({ id: i, method, params, sessionId })); return new Promise((res, rej) => pending.set(i, { res, rej })); };
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = (m, p) => send(m, p, sessionId);
    await s('Page.enable');
    await s('Emulation.setDeviceMetricsOverride', { width: maxW + 200, height: size * 3, deviceScaleFactor: 1, mobile: false });
    await s('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    await s('Page.navigate', { url: 'file:///' + page.split(path.sep).join('/') });
    const ev = async e => (await s('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result.value;
    for (let i = 0; i < 100; i++) { await sleep(100); try { if (await ev(`document.readyState === 'complete' && !!document.getElementById('c')`)) break; } catch {} }
    await ev(`document.fonts.ready.then(() => 1)`);
    // the drawtext look: heavy white text, outline ~size/8 in 85 % black, shrunk until it fits the width
    const r = await ev(`(() => { const c = document.getElementById('c'); let s = ${size}, b;
      const set = () => { b = Math.max(2, Math.round(s / 8)); c.style.fontSize = s + 'px'; c.style.webkitTextStroke = 2 * b + 'px rgba(0,0,0,.85)'; c.style.padding = b + 2 + 'px'; };
      set(); for (let i = 0; i < 6 && c.getBoundingClientRect().width > ${maxW}; i++) { s = Math.floor(s * ${maxW} / c.getBoundingClientRect().width); set(); }
      const r = c.getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height), pad: b + 2 }; })()`);
    const { data } = await s('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: r.w, height: r.h, scale: 1 }, captureBeyondViewport: true });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return r;
  } finally { send ? await br.close(send, ws) : br.stop(); }
}
// The caption as a filter-chain piece for a cw x ch frame: the browser's PNG overlaid, or drawtext.
async function captionFilter(text, cw, ch) {
  const e = p => p.replace(/\\/g, '/').replace(/:/g, '\\:');
  if (BROWSER_TEXT.test(text) && findBrowser(true)) {
    const png = path.join(work, 'caption.png'), { pad } = await captionPng(text, Math.round(cw * 0.92), Math.round(ch / 11), png);
    return `null[cap0];movie='${e(png)}'[cap1];[cap0][cap1]overlay=x=(W-w)/2:y=H-h-H/14+${pad}`;
  }
  if (BROWSER_TEXT.test(text)) console.log('  note: no browser found, so ffmpeg draws the caption (mixed scripts may shape wrongly)');
  // drawtext has no font fallback: emoji always draw as boxes, and Devanagari needs a font that has it
  const noEmoji = text.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, '').replace(/\s+/g, ' ').trim();
  if (noEmoji !== text.trim()) { console.log('  note: emoji removed from --text (ffmpeg draws them as boxes; use html mode for emoji)'); text = noEmoji; }
  const deva = /[\u0900-\u097F]/.test(text) ? ['C:/Windows/Fonts/mangalb.ttf', 'C:/Windows/Fonts/Nirmala.ttc', '/System/Library/Fonts/Supplemental/Devanagari Sangam MN.ttc', '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf', '/usr/share/fonts/opentype/noto/NotoSansDevanagari-Bold.ttf', '/usr/share/fonts/truetype/lohit-devanagari/Lohit-Devanagari.ttf'] : [];
  const font = [...deva, 'C:/Windows/Fonts/seguibl.ttf', 'C:/Windows/Fonts/arialbd.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'].find(f => fs.existsSync(f));
  const tf = path.join(work, 'caption.txt'); fs.writeFileSync(tf, text);
  // h/11, but long captions shrink to fit the width (they ran off both edges of portrait clips)
  const fsz = Math.round(Math.min(ch / 11, 1.4 * cw / Math.max(1, [...text].length)));
  return `drawtext=${font ? `fontfile='${e(font)}':` : ''}textfile='${e(tf)}':fontcolor=white:fontsize=${fsz}:borderw=${Math.max(2, Math.round(fsz / 8))}:bordercolor=black@0.85:x=(w-text_w)/2:y=h-text_h-h/14`;
}

// ---------- terminal session → HTML ----------
// Format: "$ cmd" typed; other lines printed; "@pause 800"; "@clear"; "@title text"; "@speed 35" (ms/char);
// "@prompt ❯"; colors auto (✓/✔ green, ✘/✗/error red, !/warn yellow, #/dim comment grey) or [green]..[/].
function terminalHtml(src, theme) {
  const T = theme === 'light' ? { bg: '#dcdcdc', win: '#ffffff', fg: '#1f2328', dim: '#6e7781', green: '#1a7f37', red: '#cf222e', yellow: '#9a6700', blue: '#0969da', bar: '#ececec', shadow: '0 2px 8px rgba(0,0,0,.18),0 0 0 1px rgba(0,0,0,.12)' }
    : { bg: '#0d1117', win: '#161b22', fg: '#e6edf3', dim: '#8b949e', green: '#3fb950', red: '#ff7b72', yellow: '#d29922', blue: '#79c0ff', bar: '#21262d', shadow: '0 18px 50px rgba(0,0,0,.45),0 0 0 1px rgba(127,127,127,.18)' };
  // strip a UTF-8 BOM (Notepad / PowerShell 5 write one; it hid "@title" on line 1) and the final newline
  const lines = src.replace(/^\uFEFF/, '').replace(/\r/g, '').replace(/\n$/, '').split('\n');
  const ev = []; let t = 400, speed = 38, title = '', prompt = '$';
  for (const raw of lines) {
    if (/^@title\s+/.test(raw)) { title = raw.replace(/^@title\s+/, ''); continue; }
    if (/^@speed\s+\d+/.test(raw)) { speed = Number(raw.split(/\s+/)[1]); continue; }
    if (/^@prompt\s+/.test(raw)) { prompt = raw.replace(/^@prompt\s+/, ''); continue; }
    if (/^@pause\s+\d+/.test(raw)) { t += Number(raw.split(/\s+/)[1]); continue; }
    if (/^@clear/.test(raw)) { ev.push({ t, clear: true }); t += 150; continue; }
    if (raw.startsWith('$ ')) { const cmd = raw.slice(2); ev.push({ t, cmd, typed: speed }); t += cmd.length * speed + 350; continue; }
    ev.push({ t, out: raw }); t += raw.trim() ? 90 : 40;
  }
  const total = t + 1800;
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const color = s => {
    let h = esc(s).replace(/\[(green|red|yellow|blue|dim|bold)\]([\s\S]*?)\[\/\]/g, (_, c, x) => `<span class="${c}">${x}</span>`);
    if (!/class=/.test(h)) {
      if (/^\s*(✓|✔|PASS|ALLOW|ok\b)/.test(s)) h = `<span class="green">${h}</span>`;
      else if (/^\s*(✘|✗|✖|ERROR|FAIL|BLOCK)/i.test(s)) h = `<span class="red">${h}</span>`;
      else if (/^\s*(!|⚠|WARN|ASK)/i.test(s)) h = `<span class="yellow">${h}</span>`;
      else if (/^\s*(#|·|\.\.\.)/.test(s)) h = `<span class="dim">${h}</span>`;
    }
    return h.replace(/(https?:\/\/[^\s<]+)/g, '<span class="blue">$1</span>');
  };
  const data = JSON.stringify(ev.map(e => e.cmd !== undefined ? { ...e, html: esc(e.cmd) } : e.out !== undefined ? { t: e.t, html: color(e.out) } : e));
  return { total, html: `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:${T.bg};}
.win{position:absolute;inset:18px;background:${T.win};border-radius:10px;box-shadow:${T.shadow};overflow:hidden;display:flex;flex-direction:column}
.bar{height:38px;background:${T.bar};display:flex;align-items:center;padding:0 14px;gap:8px;flex:none}
.dot{width:12px;height:12px;border-radius:50%}.t{flex:1;text-align:center;color:${T.dim};font:600 13px system-ui,-apple-system,"Segoe UI",sans-serif;margin-right:52px}
.term{flex:1;padding:16px 20px;font:15px/1.55 "Cascadia Mono","Cascadia Code",Consolas,"SF Mono",Menlo,"DejaVu Sans Mono",monospace;color:${T.fg};white-space:pre-wrap;word-break:break-word;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end}
.p{color:${T.green};font-weight:700}.green{color:${T.green}}.red{color:${T.red}}.yellow{color:${T.yellow}}.blue{color:${T.blue}}.dim{color:${T.dim}}.bold{font-weight:700}
.cur{display:inline-block;width:9px;height:1.15em;vertical-align:-3px;background:${T.fg};margin-left:1px}
</style><div class="win"><div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span><div class="t">${esc(title)}</div></div><div class="term"><div id="o"></div></div></div>
<script>
const EV=${data}, P=${JSON.stringify(esc(prompt))}, o=document.getElementById('o');
function render(now){let rows=[],typing=false;for(const e of EV){if(e.t>now)break;if(e.clear){rows=[];continue}
 if(e.typed!==undefined){const n=Math.min(e.html.length,Math.floor((now-e.t)/e.typed));const done=n>=e.html.length;typing=!done;rows.push('<span class="p">'+P+'</span> '+e.html.slice(0,n)+(done?'':'<span class="cur"></span>'))}
 else rows.push(e.html||' ')}
 if(!typing){const blink=Math.floor(now/530)%2===0;rows.push('<span class="p">'+P+'</span> '+(blink?'<span class="cur"></span>':''))}
 o.innerHTML=rows.join('\\n')}
function loop(){render(performance.now());requestAnimationFrame(loop)}requestAnimationFrame(loop);render(0);
</script>` };
}

// ---------- modes ----------
const main = async () => {
  if (mode === 'html' || mode === 'terminal') {
    const [W, H] = parseSize(opt('size'), mode === 'terminal' ? '900x520' : '800x450');
    const fps = Number(opt('fps', mode === 'terminal' ? 15 : 24));
    let url, dur = Number(opt('dur', 0));
    if (mode === 'terminal') {
      const src = positional[0] && fs.existsSync(positional[0]) ? fs.readFileSync(positional[0], 'utf8') : die('give a session .txt file');
      const { html, total } = terminalHtml(src, flag('light') ? 'light' : opt('theme', 'dark'));
      const f = path.join(work, 'terminal.html'); fs.writeFileSync(f, html); url = 'file:///' + f.split(path.sep).join('/');
      if (!dur) dur = Math.min(60, total / 1000);
    } else {
      const src = positional[0] || die('give an .html file or URL');
      url = /^https?:|^file:/.test(src) ? src : 'file:///' + path.resolve(src).split(path.sep).join('/');
      if (!dur) dur = 4;
    }
    const scale = Number(opt('scale', 1));
    await recordPage(url, { width: W, height: H, fps, dur, scale });
    let chain = '';
    if (flag('pingpong')) { ff([...framesInput(fps), '-filter_complex', '[0:v]split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1', path.join(work, 'pp.mp4')], 'pingpong'); return encode({ inputArgs: ['-i', path.join(work, 'pp.mp4')], fps, width: Number(opt('width', W)) }); }
    return encode({ inputArgs: framesInput(fps), chain, fps, width: Number(opt('width', W)) });
  }
  if (mode === 'video') {
    const src = positional[0] && fs.existsSync(positional[0]) ? path.resolve(positional[0]) : die('give a video file');
    const fps = Number(opt('fps', 15)), width = Number(opt('width', 720)), speed = Number(opt('speed', 1));
    const inputArgs = [...(opt('start') ? ['-ss', opt('start')] : []), ...(opt('dur') ? ['-t', String(Number(opt('dur')) * speed)] : []), '-i', src];
    const parts = [];
    if (opt('crop')) parts.push(`crop=${opt('crop')}`);
    if (speed !== 1) parts.push(`setpts=PTS/${speed}`);
    if (opt('text')) {
      // size from the frame drawtext sees: displayed (rotation-aware) size, or the crop
      const st = probe(src)?.streams?.[0] || {}, turned = Math.abs(Number(st.side_data_list?.[0]?.rotation) || 0) % 180 === 90;
      const vw = Number(turned ? st.height : st.width) || 1280, vh = Number(turned ? st.width : st.height) || 720;
      const c = opt('crop') ? opt('crop').split(':') : [], cw = Number(c[0]) || vw, ch = Number(c[1]) || vh;
      parts.push(await captionFilter(opt('text'), cw, ch));
    }
    return encode({ inputArgs, chain: parts.join(','), fps, width });
  }
  if (mode === 'images') {
    const missing = positional.filter(f => !fs.existsSync(f)); if (missing.length) die('image not found: ' + missing.join(', '));
    const imgs = positional; if (imgs.length < 1) die('give one or more image files');
    const [W, H] = parseSize(opt('size'), '1000x600'), hold = Number(opt('hold', 1.6)), fade = Math.min(Number(opt('fade', 0.4)), hold / 2), fps = Number(opt('fps', 20));
    const bg = opt('bg', 'black');
    const inputs = imgs.flatMap(f => ['-loop', '1', '-t', String(hold + fade), '-i', path.resolve(f)]);
    const norm = imgs.map((_, i) => `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${bg},setsar=1,fps=${fps},format=yuv420p[v${i}]`);
    let chain = norm.join(';'), last = 'v0';
    for (let i = 1; i < imgs.length; i++) { chain += `;[${last}][v${i}]xfade=transition=${opt('transition', 'fade')}:duration=${fade}:offset=${(hold * i).toFixed(3)}[x${i}]`; last = `x${i}`; }
    const mid = path.join(work, 'slides.mp4');
    ff([...inputs, '-filter_complex', chain, '-map', `[${last}]`, '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', mid], 'slides');
    return encode({ inputArgs: ['-i', mid], chain: opt('text') ? await captionFilter(opt('text'), W, H) : '', fps, width: Number(opt('width', W)) });
  }
  if (mode === 'optimize') {
    const src = positional[0] && fs.existsSync(positional[0]) ? path.resolve(positional[0]) : die('give a .gif or video');
    if (path.resolve(src) === OUT) die('--out must differ from the input');
    const p = probe(src)?.streams?.[0] || {}; const [a, b] = String(p.r_frame_rate || '15/1').split('/').map(Number);
    return encode({ inputArgs: ['-i', src], fps: Math.min(Number(opt('fps', 30)), Math.round(a / (b || 1)) || 15), width: Number(opt('width', p.width || 720)) });
  }
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 14).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(1);
};
main().catch(e => die(e.message));
