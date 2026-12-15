// Offline test: an HTML animation and a terminal session become small valid GIFs. Skips without a browser
// or ffmpeg.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), script = path.join(here, '../scripts/gif.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gif-maker-test-'));
const runIn = (cwd, ...a) => new Promise(res => {
  const c = spawn(process.execPath, [script, ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
  const t = setTimeout(() => c.kill(), 180000);
  // 'exit', not 'close': a helper process the script leaves behind may keep the pipes open
  c.on('exit', code => { clearTimeout(t); res({ status: code, stdout: out, stderr: '' }); });
});
const run = (...a) => runIn(dir, ...a);
const gifInfo = f => { const b = fs.readFileSync(f); return { magic: b.subarray(0, 6).toString(), w: b.readUInt16LE(6), h: b.readUInt16LE(8), frames: b.toString('latin1').split('\x21\xf9\x04').length - 1, bytes: b.length }; };
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✘'} ${m}`); };
try {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('skip: ffmpeg not installed'); process.exit(0); }
  fs.writeFileSync(path.join(dir, 'anim.html'), '<body style="margin:0;background:#111"><div style="width:60px;height:60px;background:#4ade80;animation:m 1s linear infinite"></div><style>@keyframes m{to{transform:translateX(200px)}}</style></body>');
  const h = await run('html', 'anim.html', '--dur', '1', '--size', '320x100', '--fps', '10', '--out', 'anim.gif');
  if (/no chromium|BROWSER=/i.test(h.stdout + h.stderr) && h.status) { console.log('skip: no Chromium-based browser (set BROWSER)'); process.exit(0); }
  const a = gifInfo(path.join(dir, 'anim.gif'));
  ok(a.magic.startsWith('GIF8') && a.w === 320 && a.h === 100, `html -> 320x100 GIF (${a.w}x${a.h})`);
  ok(a.frames >= 8, `html GIF has ${a.frames} frames (~10 expected)`);
  fs.writeFileSync(path.join(dir, 'session.txt'), '$ echo hello\nhello\n');
  await run('terminal', 'session.txt', '--out', 'term.gif');
  const t = gifInfo(path.join(dir, 'term.gif'));
  ok(t.magic.startsWith('GIF8') && t.frames > 5, `terminal -> GIF with ${t.frames} frames`);
  ok(t.bytes < 5 * 1024 * 1024, 'under the 5 MB budget');
} catch (e) { ok(false, 'run failed: ' + e.message); }
finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${pass}/${pass + fail} checks passed`); process.exit(fail ? 1 : 0);
