#!/usr/bin/env node
// webcdp as an MCP server (stdio, zero dependencies). Gives Claude browser tools that work in the
// user's own logged-in Brave/Chrome/Edge over ONE DevTools connection, in the hidden background window
// by default. Register:  claude mcp add webcdp -- node /path/to/skills/webcdp/scripts/mcp.mjs
// The browser connection is opened on the first tool call, not at start-up, so starting Claude Code
// never pops the browser's "Allow remote debugging?" prompt. A running relay (cdp.mjs relay) is reused.
import { details, findText, findValue, payloadText, safeUrl } from './net.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, page, tabs, waitEvent } from './cdp.mjs';
import { extensions, formatErrors } from './ext.mjs';

const VERSION = '1.4.0';
let cdp = null;
const pages = new Map();     // short id -> page object (tabs this server opened or attached to)
const owned = new Set();     // short ids of tabs this server opened (closed, not just detached, by browser_close)
let current = null;          // short id used when a tool call gives no tab
let acted = false;           // set once a tool has touched the page, so a failed action is never retried
const sid = targetId => targetId.slice(0, 6).toLowerCase();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => process.stderr.write('[webcdp] ' + a.join(' ') + '\n');

async function browser() {
  if (cdp && !cdp.closed) return cdp;
  cdp = await connect();
  const onclose = cdp.onclose; cdp.onclose = () => { cdp.closed = true; pages.clear(); onclose?.(); };
  return cdp;
}
async function getPage(tab) {
  const id = (tab || current || '').toLowerCase();
  if (!id) throw new Error('no tab yet: call browser_open first (or pass a tab id from browser_tabs)');
  if (pages.has(id)) return pages.get(id);
  const c = await browser();
  const hit = (await tabs(c)).find(t => sid(t.targetId) === id || t.targetId === tab);
  if (!hit) throw new Error(`no tab "${id}" (it was closed?). Use browser_tabs to list tabs, or browser_open.`);
  const p = await page(c, { targetId: hit.targetId });
  p.attached = true; pages.set(id, p); current = id;
  await capture(p);
  return p;
}

// ---------- per-tab capture: console, network, JS dialogs, screencast frames ----------
// Starts when the server attaches to a tab, so it covers everything from then on (reload for earlier output).
const bySession = new Map();  // sessionId -> capture state
let listeningOn = null;
function listen(c) {
  if (listeningOn === c) return;
  listeningOn = c;
  c.on(m => {
    const s = bySession.get(m.sessionId); if (!s) return;
    const P = m.params || {};
    const push = (list, item, cap) => { list.push(item); if (list.length > cap) list.shift(); };
    switch (m.method) {
      case 'Runtime.consoleAPICalled': {
        const text = (P.args || []).map(a => a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description || a.unserializableValue || a.type).join(' ');
        const f = P.stackTrace?.callFrames?.[0];
        push(s.console, { level: P.type === 'warning' ? 'warn' : P.type, text, where: f ? `${f.url.split('/').pop()}:${f.lineNumber + 1}` : '', t: Date.now() }, 500); break;
      }
      case 'Runtime.exceptionThrown': {
        const d = P.exceptionDetails || {};
        push(s.console, { level: 'error', text: 'Uncaught ' + (d.exception?.description || d.text || '').split('\n')[0], where: d.url ? `${d.url.split('/').pop()}:${(d.lineNumber || 0) + 1}` : '', t: Date.now() }, 500); break;
      }
      case 'Log.entryAdded': {
        const e = P.entry || {};
        push(s.console, { level: e.level === 'warning' ? 'warn' : e.level, text: e.text, where: e.url ? e.url.slice(0, 120) : e.source, t: Date.now() }, 500); break;
      }
      case 'Network.requestWillBeSent': {
        const from = []; for (let k = P.initiator?.stack; k && from.length < 5; k = k.parent) for (const f of k.callFrames) if (from.length < 5) from.push(`${f.functionName || '(anonymous)'} ${f.url}:${f.lineNumber + 1}`);
        const r = { n: s.seq = (s.seq || 0) + 1, id: P.requestId, method: P.request.method, url: P.request.url, type: (P.type || '').toLowerCase(), t: Date.now(), ts: P.timestamp, headers: P.request.headers, payload: P.request.postData?.slice(0, 65536), from };
        s.net.set(P.requestId, r); if (s.net.size > 1000) s.net.delete(s.net.keys().next().value); break;
      }
      case 'Network.responseReceived': { const r = s.net.get(P.requestId); if (r) { r.status = P.response.status; r.mime = P.response.mimeType; r.resHeaders = P.response.headers; } break; }
      case 'Network.loadingFinished': { const r = s.net.get(P.requestId); if (r) { r.size = P.encodedDataLength; r.done = true; r.ms = Math.round((P.timestamp - r.ts) * 1000); } break; }
      case 'Network.webSocketCreated': s.net.set(P.requestId, { n: s.seq = (s.seq || 0) + 1, id: P.requestId, method: 'WS', url: P.url, type: 'websocket', t: Date.now(), frames: [] }); break;
      case 'Network.webSocketFrameSent': case 'Network.webSocketFrameReceived': {
        const r = s.net.get(P.requestId); if (r?.frames) push(r.frames, { out: m.method.endsWith('Sent'), data: P.response.opcode === 1 ? P.response.payloadData.slice(0, 20000) : '[binary]' }, 200); break;
      }
      case 'Network.webSocketClosed': { const r = s.net.get(P.requestId); if (r) r.done = true; break; }
      case 'Network.loadingFailed': { const r = s.net.get(P.requestId); if (r) { r.failed = P.canceled ? 'canceled' : P.errorText; r.done = true; } break; }
      case 'Fetch.requestPaused': { // browser_control mock: answer matching requests, let the rest through
        const mk = (s.mocks || []).find(x => x.re.test(P.request.url));
        if (mk) {
          mk.hits++;
          c.send('Fetch.fulfillRequest', { requestId: P.requestId, responseCode: mk.status, body: Buffer.from(mk.body).toString('base64'),
            responseHeaders: [{ name: 'content-type', value: mk.type }, { name: 'access-control-allow-origin', value: '*' }] }, m.sessionId).catch(() => {});
        } else c.send('Fetch.continueRequest', { requestId: P.requestId }, m.sessionId).catch(() => {});
        break;
      }
      case 'Page.javascriptDialogOpening': s.dialog = { type: P.type, message: P.message, defaultPrompt: P.defaultPrompt }; break;
      case 'Page.javascriptDialogClosed': s.dialog = null; break;
      case 'Page.screencastFrame': {
        c.send('Page.screencastFrameAck', { sessionId: P.sessionId }, m.sessionId).catch(() => {});
        const r = s.rec; if (!r || r.frames.length >= 3000) break;
        const f = path.join(r.dir, `f${String(r.frames.length).padStart(5, '0')}.jpg`);
        fs.writeFileSync(f, Buffer.from(P.data, 'base64'));
        r.frames.push({ f, t: P.metadata?.timestamp ? P.metadata.timestamp * 1000 : Date.now() });
        break;
      }
    }
  });
}
async function capture(p) {
  if (p.state) return;
  p.state = { console: [], net: new Map(), dialog: null, rec: null, since: Date.now() };
  bySession.set(p.sessionId, p.state);
  listen(await browser());
  await Promise.all(['Runtime.enable', 'Log.enable', 'Network.enable', 'Page.enable'].map(m => p.send(m, m === 'Network.enable' ? { maxPostDataSize: 65536 } : undefined).catch(() => {})));
}
// A JS alert/confirm/prompt pauses the page: every command sent to it would hang. So actions race the
// dialog: when one opens, the tool returns at once and says so.
const dialogNote = p => `A ${p.state.dialog.type} dialog is open: "${String(p.state.dialog.message).slice(0, 200)}". The page is paused until it is answered: use browser_dialog (accept or dismiss).`;
async function guarded(p, promise) {
  promise.catch?.(() => {});
  let iv;
  const opened = new Promise(r => { iv = setInterval(() => { if (p.state?.dialog) r('DIALOG'); }, 100); });
  try { return await Promise.race([promise, opened]); } finally { clearInterval(iv); }
}

// ---------- in-page helpers (installed once per document as window.__cdp) ----------
// Written as a real function and sent as its source text, so it is checked by node --check like any code.
function installLib() {
  if (window.__cdp && window.__cdp.v === 6) return;
  const INTER = 'a[href],button,input:not([type=hidden]),textarea,select,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick],[draggable=true]';
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[\s:*]+$/, '');
  // same-origin frames' documents (LinkedIn's composer, many editors and checkout forms live in one)
  const frameDoc = f => { try { const d = f.contentDocument; return d && d.documentElement ? d : null; } catch { return null; } };
  // querySelectorAll that also looks inside open shadow roots (YouTube, Reddit, many web components) and
  // same-origin iframes
  const all = (sel, root = document) => {
    const out = [];
    const walk = r => {
      out.push(...r.querySelectorAll(sel));
      for (const e of r.querySelectorAll('*')) {
        if (e.shadowRoot) walk(e.shadowRoot);
        if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') { const d = frameDoc(e); if (d) walk(d); }
      }
    };
    walk(root); return out;
  };
  // the element's box in the top page's viewport (adds the offsets of the frames it sits in), which is
  // where real mouse events have to go
  const box = el => {
    const b = el.getBoundingClientRect(); let x = b.x, y = b.y, w = el.ownerDocument.defaultView;
    while (w && w !== window && w.frameElement) { const f = w.frameElement, fb = f.getBoundingClientRect(); x += fb.x + f.clientLeft; y += fb.y + f.clientTop; w = w.parent; }
    return { x, y, width: b.width, height: b.height, top: y, bottom: y + b.height };
  };
  const shown = el => {
    const b = el.getBoundingClientRect(); if (!b.width || !b.height) return false;
    const st = (el.ownerDocument.defaultView || window).getComputedStyle(el); return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };
  // visible itself, and so is every frame it sits in (a 0x0 or hidden iframe hides everything inside)
  const visible = el => {
    if (!shown(el)) return false;
    for (let w = el.ownerDocument.defaultView; w && w !== window && w.frameElement; w = w.parent) if (!shown(w.frameElement)) return false;
    return true;
  };
  const nameOf = el => {
    const by = el.getAttribute('aria-labelledby');
    const byText = by ? by.split(/\s+/).map(i => (el.ownerDocument.getElementById(i) || {}).innerText || '').join(' ') : '';
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    const lab = field && el.labels && el.labels[0] ? el.labels[0].innerText : '';
    const n = el.getAttribute('aria-label') || byText || (field
      ? lab || el.placeholder || (el.type === 'submit' || el.type === 'button' ? el.value : '') || el.title || el.name
      : el.innerText || el.value || el.title || el.getAttribute('alt') || el.placeholder);
    return String(n || '').replace(/\s+/g, ' ').trim();
  };
  const describe = el => {
    if (!el || !el.tagName) return 'element';
    const t = el.tagName.toLowerCase(), role = el.getAttribute('role');
    const n = nameOf(el).slice(0, 60);
    return (role || (t === 'input' ? 'input:' + (el.type || 'text') : t === 'a' ? 'link' : t)) + (n ? ' "' + n + '"' : '');
  };
  const dialogs = () => all('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]').filter(visible);
  const deepActive = () => {
    let a = document.activeElement;
    for (let i = 0; a && i < 20; i++) {
      if (a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      else if ((a.tagName === 'IFRAME' || a.tagName === 'FRAME') && frameDoc(a) && frameDoc(a).activeElement) a = frameDoc(a).activeElement;
      else break;
    }
    return a;
  };
  // best visible element whose name matches `text`: exact > starts with > contains; then inside an open
  // dialog, on screen, shortest name, smallest box
  const findText = (text, exact, pool) => {
    const t = norm(text); if (!t) return null;
    const ds = dialogs();
    let best = null, bestKey = -Infinity;
    for (const el of pool || all(INTER)) {
      if (!visible(el)) continue;
      const n = norm(nameOf(el)); if (!n) continue;
      const s = n === t ? 4 : exact ? 0 : n.startsWith(t) ? 3 : n.includes(t) ? 2 : 0;
      if (!s) continue;
      const b = box(el);
      const key = s * 1e7 + (ds.some(d => d.contains(el)) ? 4e6 : 0) + (b.bottom > 0 && b.top < innerHeight ? 2e6 : 0)
        - Math.min(n.length, 1000) * 100 - Math.min(b.width * b.height / 1000, 99);
      if (key > bestKey) { best = el; bestKey = key; }
    }
    if (best || pool) return best;
    // a plain div/span used as a button: the element whose own text matches best (exact first, then shortest)
    let pick = null, pickKey = Infinity;
    for (const el of all('body *')) {
      if (el.children.length > 3 || !visible(el)) continue;
      const own = norm(el.innerText);
      if (!(own === t || (!exact && own.length < t.length + 20 && own.includes(t)))) continue;
      const key = (own === t ? 0 : 1e6) + own.length * 100 + el.children.length;
      if (key < pickKey) { pick = el; pickKey = key; }
    }
    return pick ? pick.closest(INTER) || pick : null;
  };
  const near = text => {
    const t = norm(text), words = t.split(' ').filter(w => w.length > 2), seen = new Set(), out = [];
    for (const el of all(INTER)) {
      if (!visible(el)) continue;
      const n = nameOf(el), nn = norm(n);
      if (!nn || nn.length > 80 || seen.has(nn)) continue; seen.add(nn);
      let s = 0; for (const w of words) if (nn.includes(w)) s++;
      if (nn.length > 2 && t.includes(nn)) s++;
      if (s) out.push([s, n]);
    }
    return out.sort((a, b) => b[0] - a[0]).slice(0, 6).map(x => x[1]);
  };
  const find = spec => {
    if (spec.ref != null) return all('[data-cdp-ref="' + String(spec.ref).replace(/\D/g, '') + '"]')[0] || null;
    if (spec.selector) {
      try { return document.querySelector(spec.selector) || all(spec.selector)[0] || null; }
      catch { throw new Error('bad CSS selector: ' + spec.selector); }
    }
    if (spec.text != null) return findText(spec.text, spec.exact);
    return null;
  };
  // find by purpose ("search bar", "login button", "email field"): words + synonyms against the element's
  // name, placeholder, type, role, id, name, class, title and href; "button"/"link"/"field" prefer that kind
  const SYN = { login: ['log in', 'sign in', 'signin', 'login'], signup: ['sign up', 'register', 'create account', 'join'], search: ['search', 'find', 'query'],
    cart: ['cart', 'basket', 'bag'], menu: ['menu', 'hamburger', 'navigation', 'nav'], close: ['close', 'dismiss', '×', 'cancel'], submit: ['submit', 'send', 'continue', 'next', 'save', 'ok'],
    email: ['email', 'e-mail', 'mail'], password: ['password', 'passcode', 'pwd'], buy: ['buy', 'add to cart', 'checkout', 'purchase', 'order'], profile: ['profile', 'account', 'avatar'],
    settings: ['settings', 'preferences', 'options'], upload: ['upload', 'attach', 'choose file'], comment: ['comment', 'reply'], like: ['like', 'upvote', 'favorite', 'heart'],
    previous: ['previous', 'prev', 'back'], name: ['name', 'full name'], phone: ['phone', 'mobile', 'tel'], message: ['message', 'comment', 'description'] };
  SYN.log = SYN.login; SYN.signin = SYN.login; SYN.sign = SYN.login; SYN.register = SYN.signup; SYN.next = ['next', 'continue', 'forward']; SYN.send = SYN.submit;
  const KIND = { button: 'button,[role=button],input[type=submit],input[type=button]', link: 'a[href],[role=link]', field: 'input,textarea,select,[contenteditable=true],[role=textbox],[role=combobox],[role=searchbox]',
    box: 'input,textarea,select,[role=textbox],[role=combobox],[role=searchbox]', bar: 'input,[role=searchbox],[role=combobox],nav,[role=navigation]', input: 'input,textarea', checkbox: 'input[type=checkbox],[role=checkbox]', dropdown: 'select,[role=combobox],[role=listbox]', tab: '[role=tab]' };
  const STOP = new Set(['the', 'a', 'an', 'on', 'in', 'at', 'of', 'for', 'to', 'with', 'page', 'element', 'icon', 'this', 'that', 'my', 'top', 'main']);
  const findPurpose = query => {
    const words = norm(query).split(/[^a-z0-9×@.+-]+/).filter(w => w && !STOP.has(w));
    const kinds = words.filter(w => KIND[w]).map(w => KIND[w]);
    const terms = words.filter(w => !KIND[w]).map(w => [w, ...(SYN[w] || [])]);
    const out = [];
    for (const el of all(INTER + ',input[type=search],[role=searchbox]')) {
      if (!visible(el)) continue;
      const nm = norm(nameOf(el));
      const attrs = norm([el.getAttribute('placeholder'), el.getAttribute('type'), el.getAttribute('role'), el.id, el.getAttribute('name'), typeof el.className === 'string' ? el.className : '', el.getAttribute('title'), el.getAttribute('autocomplete'), el.tagName === 'A' ? el.getAttribute('href') : ''].filter(Boolean).join(' ').replace(/[-_]/g, ' '));
      let score = 0;
      for (const alts of terms) {
        let best = 0;
        for (const t of alts) { if (nm === t) best = Math.max(best, 6); else if (nm.includes(t)) best = Math.max(best, 4); else if (attrs.includes(t)) best = Math.max(best, 2); }
        if (alts[0] === 'search' && (el.type === 'search' || el.getAttribute('role') === 'searchbox' || el.getAttribute('name') === 'q')) best = Math.max(best, 5);
        if (alts[0] === 'email' && el.type === 'email') best = Math.max(best, 5);
        if (alts[0] === 'password' && el.type === 'password') best = Math.max(best, 6);
        score += best;
      }
      if (terms.length && !score) continue;
      if (kinds.length) { if (kinds.some(k => el.matches(k))) score += 3; else if (!terms.length) continue; else score -= 1; }
      const b = box(el); if (b.bottom > 0 && b.top < innerHeight) score += 0.5;
      out.push([score, el]);
    }
    return out.sort((x, y) => y[0] - x[0]).slice(0, 20).map(x => x[1]);
  };
  const L = window.__cdp = {
    v: 6, all, box, visible, nameOf, findPurpose, describe, dialogs, deepActive, find, findText, near, last: null,
    // locate an element; for clicks also scroll it into view and check nothing covers its centre
    target(spec, forClick) {
      const el = find(spec); if (!el) return { missing: true };
      L.last = el;
      if (!forClick) return { ok: true, desc: describe(el) };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const lb = el.getBoundingClientRect(), b = box(el);
      if (!b.width || !b.height) return { hidden: true, desc: describe(el) };
      // covered check in the element's own document (frame-local coordinates); the click goes to top-level ones
      const x = b.x + b.width / 2, y = b.y + b.height / 2, hit = el.ownerDocument.elementFromPoint(lb.x + lb.width / 2, lb.y + lb.height / 2);
      let covered = null;
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        const host = el.getRootNode().host;
        if (!(host && (hit === host || hit.contains(host)))) covered = describe(hit);
      }
      return { x, y, desc: describe(el), covered };
    },
    snap() {
      const lines = [], seen = new Set();
      for (const l of (document.body ? document.body.innerText : '').split('\n')) {
        const s = l.replace(/\s+/g, ' ').trim();
        if (s && !seen.has(s)) { seen.add(s); lines.push(s); if (lines.length >= 3000) break; }
      }
      return { url: location.href, title: document.title, lines, dialogs: dialogs().map(d => (d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200)) };
    },
    // resolves once the DOM has been still for `ms` (or after `max`)
    quiet(ms, max) {
      return new Promise(res => {
        let t; const done = () => { mo.disconnect(); clearTimeout(t); clearTimeout(cap); res(true); };
        const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, ms); });
        mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        t = setTimeout(done, ms); const cap = setTimeout(done, max);
      });
    },
    // the field to type into: whatever has focus after the click, else the target (or the input inside it).
    // If the click left focus where it was before (an editor that cancels mousedown, say) and that is not
    // the target, focus the target's own field: otherwise the text lands in the previous field.
    markActive() { L.prev = deepActive(); },
    focusField(targeted) {
      let a = deepActive();
      const t = L.last, edit = 'input,textarea,select,[contenteditable],[role=textbox]';
      const blank = !a || a === a.ownerDocument.body || a === a.ownerDocument.documentElement;
      const stale = !blank && targeted && t && a === L.prev && a !== t && !t.contains(a) && !a.contains(t) && t.control !== a;
      L.prev = null;
      if (blank || stale) {
        let e = t;
        if (e && !e.matches(edit))
          e = (e.control) || e.querySelector('input:not([type=hidden]),textarea,[contenteditable=true],[contenteditable=""],[role=textbox]') || (stale ? null : e);
        if (e) { if (e.focus) e.focus(); a = e; }
      }
      L.last = a; return describe(a);
    },
    clearField() {
      const el = L.last; if (!el) return;
      if ('value' in el && typeof el.value === 'string') { try { el.select(); } catch { L.setValue('', true); } }
      else { const d = el.ownerDocument, r = d.createRange(); r.selectNodeContents(el); d.getSelection().removeAllRanges(); d.getSelection().addRange(r); }
    },
    value() { const el = L.last; return !el ? '' : 'value' in el && typeof el.value === 'string' ? el.value : el.innerText || ''; },
    // React/Vue inputs ignore a plain value change; the native setter plus input/change events reach them
    setValue(text, replace) {
      const el = L.last; if (!el) return '';
      if ('value' in el && typeof el.value === 'string') {
        const W = el.ownerDocument.defaultView || window; // an element in a frame has that frame's prototypes
        const proto = el instanceof W.HTMLTextAreaElement ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, replace ? text : el.value + text);
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      } else { el.focus(); el.ownerDocument.execCommand('insertText', false, text); }
      return L.value();
    },
    selectNative(option) {
      const el = L.last;
      const s = el && (el.tagName === 'SELECT' ? el : el.control && el.control.tagName === 'SELECT' ? el.control : el.querySelector && el.querySelector('select'));
      if (!s) return { custom: true };
      const opts = [...s.options], t = norm(option);
      const o = opts.find(o => norm(o.text) === t) || opts.find(o => o.value === option) || opts.find(o => norm(o.text).includes(t));
      if (!o) return { error: true, options: opts.slice(0, 20).map(o => o.text.trim()) };
      s.value = o.value; o.selected = true;
      s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true }));
      return { chosen: o.text.trim() };
    },
    option(text) {
      const pool = all('[role=option],[role=menuitem],[role=menuitemradio],[role=treeitem],li,[class*=option],[class*=Option],[class*=menu-item],[class*=MenuItem]').filter(visible);
      const el = findText(text, false, pool);
      if (!el) return { missing: true, seen: [...new Set(pool.map(nameOf).filter(n => n && n.length < 60))].slice(0, 12) };
      el.scrollIntoView({ block: 'center' });
      const b = box(el);
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, desc: describe(el) };
    },
    fileInput(spec) {
      const ins = all('input[type=file]');
      if (spec) {
        const el = find(spec); if (!el) return { missing: true };
        const f = el.matches('input[type=file]') ? el : el.control && el.control.type === 'file' ? el.control : el.querySelector && el.querySelector('input[type=file]');
        if (f) { L.last = f; return { direct: true, desc: describe(el), multiple: f.multiple }; }
        return { click: true, desc: describe(el) };
      }
      if (ins.length === 1) { L.last = ins[0]; return { direct: true, desc: 'the file field', multiple: ins[0].multiple }; }
      return { none: !ins.length, many: ins.length, list: ins.slice(0, 5).map(i => (i.name || i.id || 'unnamed') + (i.accept ? ' accept=' + i.accept : '')) };
    },
  };
}
const LIB = `(${installLib})();`;
const inPage = expr => LIB + expr;

// Text of the page (or one element / the open dialog) plus numbered interactive elements. Refs are stored on
// the elements as data-cdp-ref, so click/type/select/upload can target "[12]".
function readPage(max, sel, onlyView, dialogOnly) {
  const L = window.__cdp;
  const root = dialogOnly ? L.dialogs().pop() : sel ? (document.querySelector(sel) || L.all(sel)[0]) : document.body;
  if (!root) return { error: 'no element matches ' + sel };
  L.all('[data-cdp-ref]').forEach(e => e.removeAttribute('data-cdp-ref'));
  const q = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[contenteditable=""],[contenteditable=true]';
  const items = []; let n = 0, skipped = 0;
  for (const el of L.all(q, root)) {
    if (!L.visible(el) && !(el.matches('input[type=file]'))) continue;
    const b = L.box(el), inView = b.bottom > 0 && b.top < innerHeight;
    if (onlyView && !inView) { skipped++; continue; }
    if (n >= (dialogOnly ? 30 : 200)) { skipped++; continue; }
    el.setAttribute('data-cdp-ref', ++n);
    const tag = el.tagName.toLowerCase();
    const kind = tag === 'a' ? 'link' : tag === 'input' ? 'input:' + (el.type || 'text') : ['textarea', 'select', 'summary'].includes(tag) ? tag : (el.getAttribute('role') || (el.isContentEditable ? 'editable' : tag));
    const extra = tag === 'a' ? ' -> ' + (el.getAttribute('href') || '').slice(0, 90) : el.checked ? ' (checked)' : el.disabled ? ' (disabled)' : tag === 'select' && el.selectedOptions[0] ? ' = ' + el.selectedOptions[0].text.trim().slice(0, 40) : '';
    items.push('[' + n + '] ' + kind + ' "' + L.nameOf(el).slice(0, 80) + '"' + extra + (inView ? '' : ' (scroll)'));
  }
  // text of visible same-origin frames too, when reading the whole page
  const frames = sel || dialogOnly ? '' : L.all('iframe,frame').filter(L.visible).map(f => { try { return f.contentDocument.body.innerText; } catch { return ''; } }).filter(t => t && t.trim()).map(t => '\n[frame]\n' + t).join('');
  const text = ((root.innerText || '') + frames).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const ds = dialogOnly ? [] : L.dialogs();
  return { title: document.title, url: location.href, text: text.slice(0, max), cut: text.length > max ? text.length : 0, items, skipped,
    dialog: ds.length ? (ds[ds.length - 1].innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '' };
}
const READ = (max, sel, onlyView, dialogOnly = false) => inPage(`(${readPage})(${JSON.stringify(max)}, ${JSON.stringify(sel || null)}, ${!!onlyView}, ${!!dialogOnly})`);

// ---------- acting on the page ----------
// One spec from the tool arguments: a ref number, a CSS selector, or visible text (label, name, placeholder)
const specOf = (ref, selector, text, exact) => ref != null ? { ref } : selector ? { selector } : text != null && text !== '' ? { text, exact: !!exact } : null;

async function notFound(p, spec, r) {
  if (r?.covered) return `${r.desc} is covered by ${r.covered} (a dialog, banner or overlay is on top). Close that first, or click something inside it.`;
  if (r?.hidden) return `${r.desc} is there but has no size (hidden or collapsed). Open its menu or section first.`;
  if (spec.ref != null) return `[${spec.ref}] is gone: the page changed since browser_read. Run browser_read again for new numbers.`;
  const what = spec.text != null ? `text "${spec.text}"` : `selector ${spec.selector}`;
  const near = spec.text != null ? await p.eval(inPage(`window.__cdp.near(${JSON.stringify(spec.text)})`)).catch(() => []) : [];
  return `Nothing visible matches ${what}.` + (near.length ? ` Similar on the page: ${near.map(n => `"${n}"`).join(', ')}.` : '') + ' Run browser_read to see what is there.';
}
// find the element, retrying while the page is still rendering or an overlay is animating away
async function locate(p, spec, { timeout = 4000, allowCovered = false } = {}) {
  const t0 = Date.now(), end = t0 + (spec.ref != null ? Math.min(timeout, 800) : timeout); let r, seen, moved = t0; // refs never come back
  for (;;) {
    try { r = await p.eval(inPage(`window.__cdp.target(${JSON.stringify(spec)}, true)`)); }
    catch (e) { if (/bad CSS selector/.test(e.message)) throw new Error(e.message.replace(/^page eval: (Error: )?/, '')); r = null; }
    if (r && r.x != null && (!r.covered || allowCovered)) return r;
    const now = Date.now(); if (now > end) break;
    // still loading, fetching or changing: keep waiting. A page where nothing has happened for 1.5 s won't grow the element.
    const size = await p.eval('document.readyState + document.getElementsByTagName("*").length').catch(() => now);
    if (size !== seen || !String(size).startsWith('complete') || fetching(p, 0)) { seen = size; moved = now; }
    if (now - t0 > 2000 && now - moved > 1500) break; // not there, or covered by something that stays
    await sleep(100);
  }
  throw new Error(await notFound(p, spec, r));
}
// requests for data started since `since` that have no answer yet (analytics don't count)
const NOISE = /google-analytics|googletagmanager|doubleclick|googlesyndication|facebook\.com\/tr|hotjar|clarity\.ms|segment\.io|sentry|mixpanel|amplitude|datadoghq|newrelic|nr-data|\/(collect|beacon|telemetry|metrics)\b/i;
const fetching = (p, since) => [...(p.state?.net.values() || [])].some(r => r.t >= since && Date.now() - r.t < 8000 && !r.done && /^(xhr|fetch)$/.test(r.type) && !NOISE.test(r.url));
// wait until the page has loaded, the data it asked for has arrived (max `net` ms) and its DOM has stopped changing (max `max` ms)
async function settle(p, max = 6000, { since = Date.now(), net = 3000 } = {}) {
  const t0 = Date.now(), end = t0 + max;
  await sleep(120);
  while (Date.now() < end) {
    try {
      if (await p.eval('document.readyState') === 'loading') { await sleep(200); continue; }
      let waited = false;
      while (!p.state?.dialog && Date.now() - t0 < Math.min(net, max) && fetching(p, since)) { waited = true; await sleep(50); }
      await p.eval(inPage(`window.__cdp.quiet(${waited ? 350 : 250}, ${Math.max(300, end - Date.now())})`));
      if (Date.now() - t0 < Math.min(net, max) && fetching(p, since)) continue; // the answer led to another request
      return;
    } catch { await sleep(200); } // navigating: the old document is gone, try again on the new one
  }
}
const snap = p => p.eval(inPage('window.__cdp.snap()')).catch(() => null);
function changes(before, after) {
  if (!after) return 'page is still loading or was closed';
  const out = [];
  if (before && after.url !== before.url) out.push(`URL now ${after.url}`);
  if (before && after.title && after.title !== before.title) out.push(`title now "${after.title}"`);
  const opened = after.dialogs.filter(d => !(before?.dialogs || []).includes(d));
  if (opened.length) out.push(`dialog open: "${opened[0].slice(0, 160)}"`);
  else if (before?.dialogs.length && !after.dialogs.length) out.push('dialog closed');
  const had = new Set(before?.lines || []), now = new Set(after.lines);
  const fresh = after.lines.filter(l => !had.has(l));
  if (fresh.length) {
    let s = '', n = 0;
    for (const l of fresh) { if (s.length > 700 || n >= 10) break; s += '\n  ' + l.slice(0, 140); n++; }
    out.push(`new text (${fresh.length} line${fresh.length > 1 ? 's' : ''}):${s}`);
  } else {
    const gone = (before?.lines || []).filter(l => !now.has(l)).length;
    if (gone) out.push(`${gone} line${gone > 1 ? 's' : ''} of text disappeared`);
  }
  return out.length ? out.join('\n') : 'no visible change';
}
// what went wrong because of an action, so nobody has to go and ask for the logs
function trouble(p, since) {
  const s = p.state; if (!s) return '';
  const bad = [...s.net.values()].filter(r => r.t >= since && /^(xhr|fetch|document)$/.test(r.type) && !NOISE.test(r.url) && (r.status >= 400 || (r.failed && r.failed !== 'canceled')));
  const err = s.console.filter(e => e.t >= since && e.text.startsWith('Uncaught'));
  return [...bad.slice(-3).map(r => `\nrequest failed: #${r.n} ${r.method} ${r.failed || r.status} ${safeUrl(r.url).slice(0, 140)}`), ...err.slice(-2).map(e => `\npage error: ${e.text.slice(0, 200)}${e.where ? ` (${e.where})` : ''}`)].join('');
}
// run an action, wait for the page to settle, and report what changed (plus the controls of a new dialog)
async function act(p, fn) {
  const before = await snap(p), since = Date.now();
  acted = true;
  const result = await guarded(p, fn());
  if (result === 'DIALOG') return `The action opened a dialog. ${dialogNote(p)}`;
  if (await guarded(p, settle(p, 6000, { since })) === 'DIALOG') return `${result}\n${dialogNote(p)}`;
  const after = await guarded(p, snap(p));
  if (after === 'DIALOG') return `${result}\n${dialogNote(p)}`;
  let report = changes(before, after);
  if (after?.dialogs.some(d => !(before?.dialogs || []).includes(d))) {
    const d = await p.eval(READ(0, null, false, true)).catch(() => null);
    if (d?.items?.length) report += `\nin the dialog (refs renumbered):\n${d.items.join('\n')}${d.skipped ? `\n(${d.skipped} more)` : ''}`;
  }
  return `${result}\n${report}${trouble(p, since)}`;
}
async function setFiles(p, files) {
  const { result } = await p.send('Runtime.evaluate', { expression: 'window.__cdp.last' });
  await p.send('DOM.setFileInputFiles', { files, objectId: result.objectId });
  return p.eval('window.__cdp.last.files.length').catch(() => null);
}
async function load(p, url) {
  const r = await guarded(p, p.send('Page.navigate', { url }));
  if (r === 'DIALOG') return `\n${dialogNote(p)}`; // e.g. "Leave site? Changes you made may not be saved."
  if (r?.errorText) throw new Error(`could not load ${url}: ${r.errorText}`);
  if (await guarded(p, settle(p, 15000, { net: 2000 })) === 'DIALOG') return `\n${dialogNote(p)}`;
  const state = await p.eval('document.readyState').catch(() => 'loading');
  return state === 'loading' ? ' (still loading)' : '';
}
async function describe(p) {
  return `tab ${sid(p.targetId)}: ${await p.eval('document.title').catch(() => '')}\n${await p.eval('location.href').catch(() => '')}`;
}
// Saved job scripts (node cdp.mjs record ... --out <file>): run one in a child process through the same
// relay/browser, so a whole multi-step task costs one tool call. Default folder ~/.webcdp/jobs (CDP_JOBS).
const JOBS = process.env.CDP_JOBS || [path.join(os.homedir(), '.webcdp', 'jobs'), path.join(os.homedir(), '.brave-cdp', 'jobs')].find(d => fs.existsSync(d)) || path.join(os.homedir(), '.webcdp', 'jobs'); // the old name still works
async function runJob(a, op) {
  if (op === 'list' || !a.file) {
    const l = fs.existsSync(JOBS) ? fs.readdirSync(JOBS).filter(f => f.endsWith('.mjs')) : [];
    return l.length ? `jobs in ${JOBS}:\n` + l.join('\n') : `no jobs in ${JOBS} yet (save them there with: node cdp.mjs record <url> --out ${JOBS}/name.mjs)`;
  }
  const f = [a.file, path.join(JOBS, a.file), path.join(JOBS, a.file + '.mjs')].map(x => path.resolve(x)).find(x => fs.existsSync(x));
  if (!f) throw new Error(`no job "${a.file}" (looked in ${JOBS})`);
  acted = true;
  const { spawn } = await import('node:child_process');
  const cdpScript = path.join(path.dirname((await import('node:url')).fileURLToPath(import.meta.url)), 'cdp.mjs'); // fileURLToPath: right on Windows too
  return new Promise(res => {
    const ch = spawn(process.execPath, [cdpScript, 'run', f, ...(a.args || [])], { env: process.env });
    let out = ''; ch.stdout.on('data', d => out += d); ch.stderr.on('data', d => out += d);
    const t = setTimeout(() => ch.kill(), 10 * 60000);
    ch.on('close', code => { clearTimeout(t); out = out.trim(); res(`job ${path.basename(f)} ${code === 0 ? 'finished' : 'FAILED (exit ' + code + ')'}\n` + (out.length > 4000 ? '…' + out.slice(-4000) : out)); });
  });
}
const tgt = { ref: { type: 'number', description: 'element number from browser_read' }, selector: { type: 'string', description: 'CSS selector' } };

const TOOLS = {
  browser_open: {
    retry: false,
    description: "Open a URL in a new tab of the user's own browser (logged-in sessions). Runs hidden by default (no window on screen) so the user can keep working; visible:true opens it as a normal tab. Returns the tab id. Then use browser_read to see the page.",
    schema: { url: { type: 'string' }, visible: { type: 'boolean' } }, required: ['url'],
    async run({ url, visible }) {
      const p = await page(await browser(), { visible: !!visible });
      const id = sid(p.targetId); pages.set(id, p); owned.add(id); current = id;
      await capture(p);
      const note = await load(p, url);
      return (await describe(p)) + note;
    },
  },
  browser_tabs: {
    retry: true,
    description: 'List open tabs (id, title, url). Tabs opened by this server are marked *. Any id can be passed as `tab` to the other tools to work in the user\'s own tabs.',
    schema: {},
    async run() {
      return (await tabs(await browser())).filter(t => !t.url.startsWith('data:text/html,<title>Claude'))
        .map(t => `${owned.has(sid(t.targetId)) ? '*' : ' '} ${sid(t.targetId)}  ${t.title.slice(0, 60)}  ${t.url.slice(0, 100)}`).join('\n') || 'no tabs';
    },
  },
  browser_navigate: {
    retry: true,
    description: 'Load a URL in a tab (default: the current tab).',
    schema: { url: { type: 'string' }, tab: { type: 'string' } }, required: ['url'],
    async run({ url, tab }) {
      const p = await getPage(tab);
      const note = await load(p, url);
      return (await describe(p)) + note;
    },
  },
  browser_read: {
    retry: true,
    description: 'Read the page: visible text (capped) and numbered interactive elements like [12] button "Save" (shadow DOM and same-origin frames included). Use the numbers as `ref` in other tools. mode: elements (no text, cheapest), text (no elements), article (main content text only). Cheaper than a screenshot; prefer it.',
    schema: { tab: { type: 'string' }, mode: { type: 'string', enum: ['all', 'elements', 'text', 'article'] }, selector: { type: 'string', description: 'only read inside this element' }, max_chars: { type: 'number', description: 'text cap, default 6000' }, in_view_only: { type: 'boolean', description: 'only list elements currently on screen' } },
    async run({ tab, selector, max_chars = 6000, in_view_only = false, mode = 'all' }) {
      const p = await getPage(tab);
      const max = Math.max(200, Math.min(+max_chars || 6000, 50000));
      if (mode === 'article' && !selector) { // the biggest <article>/<main>/[role=main], else the whole page
        selector = await p.eval(`(() => { document.querySelectorAll('[data-cdp-article]').forEach(e => e.removeAttribute('data-cdp-article')); const c = [...document.querySelectorAll('article,main,[role=main]')].sort((a, b) => b.innerText.length - a.innerText.length)[0]; if (!c || c.innerText.length < 200) return null; c.setAttribute('data-cdp-article', ''); return '[data-cdp-article]'; })()`);
      }
      const r = await p.eval(READ(max, selector, in_view_only));
      if (r.error) throw new Error(r.error);
      const head = `${r.title}\n${r.url}\n${r.dialog ? `[dialog open: "${r.dialog}"]\n` : ''}`;
      const text = `${r.text}${r.cut ? `\n[text cut at ${max} of ${r.cut} chars; raise max_chars or pass a selector]` : ''}`;
      const items = `Interactive elements:\n${r.items.join('\n') || '(none)'}${r.skipped ? `\n(${r.skipped} more not listed)` : ''}`;
      if (mode === 'elements') return `${head}\n${items}`;
      if (mode === 'text' || mode === 'article') return `${head}\n${text}`;
      return `${head}\n${text}\n\n${items}`;
    },
  },
  browser_find: {
    retry: true,
    description: 'Find elements by purpose, e.g. "search bar", "login button", "email field", "add to cart". Returns up to 20 numbered matches, best first, usable as `ref`. Cheaper than browser_read on big pages.',
    schema: { query: { type: 'string' }, tab: { type: 'string' } }, required: ['query'],
    async run({ query, tab }) {
      const p = await getPage(tab);
      const r = await p.eval(inPage(`(() => { const L = window.__cdp; let n = Math.max(0, ...L.all('[data-cdp-ref]').map(e => +e.getAttribute('data-cdp-ref'))); return L.findPurpose(${JSON.stringify(query)}).map(el => { let id = el.getAttribute('data-cdp-ref'); if (!id) { id = ++n; el.setAttribute('data-cdp-ref', id); } return '[' + id + '] ' + L.describe(el); }); })()`));
      return r.length ? r.join('\n') : `nothing matches "${query}". Try other words, or browser_read.`;
    },
  },
  browser_click: {
    description: 'Click an element with a real mouse event. Target it by `text` (its visible label, e.g. "Save"), `ref` (number from browser_read) or CSS `selector`. Waits for the page to settle and returns what changed (URL, dialog, new text).',
    schema: { text: { type: 'string', description: 'visible label of the element' }, exact: { type: 'boolean', description: 'text must match exactly' }, ...tgt, tab: { type: 'string' } },
    async run(a) {
      const spec = specOf(a.ref, a.selector, a.text, a.exact);
      if (!spec) throw new Error('give text, ref or selector');
      const p = await getPage(a.tab);
      return act(p, async () => { const t = await locate(p, spec); await p.mouse(t.x, t.y); return `clicked ${t.desc}`; });
    },
  },
  browser_type: {
    description: 'Type text into a field, picked by `field` (its label, placeholder or name), `ref` or `selector`; without one it types where the focus is. clear:true replaces what is there; submit:true presses Enter after. Works on React/Vue inputs. Returns what changed (e.g. suggestions).',
    schema: { text: { type: 'string' }, field: { type: 'string', description: 'label, placeholder or name of the field' }, ...tgt, clear: { type: 'boolean' }, submit: { type: 'boolean' }, tab: { type: 'string' } }, required: ['text'],
    async run(a) {
      const spec = specOf(a.ref, a.selector, a.field);
      const p = await getPage(a.tab);
      return act(p, async () => {
        if (spec) { const t = await locate(p, spec); await p.eval(inPage('window.__cdp.markActive()')); await p.mouse(t.x, t.y); await sleep(80); }
        const desc = await p.eval(inPage(`window.__cdp.focusField(${!!spec})`));
        if (a.clear) await p.eval(inPage('window.__cdp.clearField()'));
        await p.type(a.text);
        let how = '';
        const v = await p.eval('window.__cdp.value()').catch(() => null);
        if (v != null && !v.includes(a.text)) { await p.eval(`window.__cdp.setValue(${JSON.stringify(a.text)}, ${!!a.clear})`); how = ' (set directly: the field ignored typed input)'; }
        if (a.submit) { await p.key('Enter'); return `typed into ${desc} and pressed Enter${how}`; }
        return `typed into ${desc}${how}`;
      });
    },
  },
  browser_select: {
    description: 'Choose an option in a dropdown: native <select> or a custom one (combobox, react-select, menu). Pick the dropdown by `field` (its label), `ref` or `selector`; `option` is the visible option text (or value).',
    schema: { option: { type: 'string' }, field: { type: 'string', description: 'label of the dropdown' }, ...tgt, tab: { type: 'string' } }, required: ['option'],
    async run(a) {
      const spec = specOf(a.ref, a.selector, a.field);
      if (!spec) throw new Error('give field, ref or selector of the dropdown');
      const p = await getPage(a.tab);
      const findOption = async () => {
        let o; const end = Date.now() + 1500;
        do { o = await p.eval(inPage(`window.__cdp.option(${JSON.stringify(a.option)})`)).catch(() => ({ missing: true })); if (o.x != null) return o; await sleep(250); } while (Date.now() < end);
        return o;
      };
      return act(p, async () => {
        const t = await locate(p, spec);
        const n = await p.eval(`window.__cdp.selectNative(${JSON.stringify(a.option)})`);
        if (n.chosen) return `chose "${n.chosen}" in ${t.desc}`;
        if (n.error) throw new Error(`No option "${a.option}" in ${t.desc}. Options: ${n.options.map(o => `"${o}"`).join(', ')}`);
        await p.mouse(t.x, t.y); await settle(p, 2500);
        let o = await p.eval(inPage(`window.__cdp.option(${JSON.stringify(a.option)})`)).catch(() => ({ missing: true }));
        if (o.x == null && await p.eval(inPage(`(() => { const a = window.__cdp.deepActive(); return !!a && a.matches('input,[contenteditable=true],[contenteditable=""],[role=combobox]'); })()`))) {
          await p.type(a.option); await settle(p, 2500); o = await findOption(); // a searchable dropdown: filter first
        } else if (o.x == null) o = await findOption();
        if (o.x == null) throw new Error(`Opened ${t.desc} but found no option "${a.option}".` + (o.seen?.length ? ` Options shown: ${o.seen.map(x => `"${x}"`).join(', ')}.` : ' No option list appeared; try browser_click on it, then browser_read.'));
        await p.mouse(o.x, o.y);
        return `chose ${o.desc} in ${t.desc}`;
      });
    },
  },
  browser_upload: {
    description: 'Upload local files into the page. Give the upload button or file field by `text`, `ref` or `selector` (it answers the file picker without showing it); with none it uses the page\'s only file field. `files` are absolute paths.',
    schema: { files: { type: 'array', items: { type: 'string' } }, text: { type: 'string', description: 'visible label of the upload button or field' }, ...tgt, tab: { type: 'string' } }, required: ['files'],
    async run(a) {
      const files = [].concat(a.files || []).map(f => path.resolve(String(f)));
      if (!files.length) throw new Error('give files');
      const missing = files.filter(f => !fs.existsSync(f));
      if (missing.length) throw new Error(`file not found: ${missing.join(', ')}`);
      const names = files.map(f => path.basename(f)).join(', ');
      const spec = specOf(a.ref, a.selector, a.text);
      const p = await getPage(a.tab);
      const direct = async (desc, multiple) => {
        const n = await setFiles(p, files);
        return `attached ${names} to ${desc}${n != null ? ` (${n} file${n === 1 ? '' : 's'} on the field)` : ''}${files.length > 1 && multiple === false ? ' (warning: the field takes one file)' : ''}`;
      };
      return act(p, async () => {
        const info = await p.eval(inPage(`window.__cdp.fileInput(${JSON.stringify(spec)})`));
        if (info.missing) throw new Error(await notFound(p, spec, null));
        if (info.direct) return direct(info.desc, info.multiple);
        if (info.click) {
          const t = await locate(p, spec);
          const c = await browser();
          await p.send('Page.enable').catch(() => {});
          await p.send('Page.setInterceptFileChooserDialog', { enabled: true });
          try {
            const ev = waitEvent(c, 'Page.fileChooserOpened', { sessionId: p.sessionId, timeout: 5000 }).catch(() => null);
            if (c.viaRelay) await sleep(400); // let the relay's event poll start before the click
            await p.mouse(t.x, t.y);
            const e = await ev;
            if (e?.backendNodeId) {
              await p.send('DOM.setFileInputFiles', { files, backendNodeId: e.backendNodeId });
              return `attached ${names} through the file picker of ${t.desc}`;
            }
          } finally { await p.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {}); }
          const again = await p.eval(inPage('window.__cdp.fileInput(null)'));
          if (again.direct) return direct(again.desc, again.multiple);
          throw new Error(`Clicked ${t.desc} but no file picker opened and there is no single file field (${again.many || 0} found). Give the ref of the right field from browser_read.`);
        }
        if (info.none) throw new Error('No file field on the page. Give the upload button by text or ref; it is clicked and its file picker answered.');
        throw new Error(`${info.many} file fields on the page (${info.list.join('; ')}). Pick one with ref, selector or text.`);
      });
    },
  },
  browser_key: {
    description: 'Press a key in the page: Enter, Tab, Escape, Backspace, ArrowDown, ArrowUp, or a letter. modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift. Returns what changed.',
    schema: { key: { type: 'string' }, modifiers: { type: 'number' }, tab: { type: 'string' } }, required: ['key'],
    async run({ key, modifiers = 0, tab }) {
      const p = await getPage(tab);
      return act(p, async () => { await p.key(key, modifiers); return 'pressed ' + key; });
    },
  },
  browser_scroll: {
    retry: true,
    description: 'Scroll the page by a number of screens (negative = up), or to an element (text, ref or selector).',
    schema: { screens: { type: 'number' }, text: { type: 'string' }, ...tgt, tab: { type: 'string' } },
    async run(a) {
      const p = await getPage(a.tab), spec = specOf(a.ref, a.selector, a.text);
      if (spec) { const t = await locate(p, spec, { allowCovered: true }); return `scrolled to ${t.desc}`; }
      const y = await p.eval(`(scrollBy(0, innerHeight * ${+a.screens || 1}), scrollY)`);
      return `scrolled, y=${Math.round(y)}`;
    },
  },
  browser_wait: {
    retry: true,
    description: 'Wait until text appears (or, with gone:true, disappears, e.g. "Uploading") or a CSS selector matches. Default timeout 15 s.',
    schema: { text: { type: 'string' }, selector: { type: 'string' }, gone: { type: 'boolean' }, timeout_ms: { type: 'number' }, tab: { type: 'string' } },
    async run({ text, selector, gone, timeout_ms = 15000, tab }) {
      if (!text && !selector) throw new Error('give text or selector');
      const p = await getPage(tab);
      const has = selector ? `!!(document.querySelector(${JSON.stringify(selector)}) || (window.__cdp && window.__cdp.all(${JSON.stringify(selector)}).length))`
        : `document.body.innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`;
      const ms = Math.min(+timeout_ms || 15000, 120000), end = Date.now() + ms;
      while (Date.now() < end) {
        const v = await p.eval(inPage(has)).catch(() => null);
        if (v !== null && !!v !== !!gone) return gone ? 'gone' : 'found';
        await sleep(250);
      }
      const what = text ? `"${text}"` : selector;
      let msg = `${what} ${gone ? 'was still there' : 'did not appear'} after ${Math.round(ms / 1000)} s. Page now: ${await describe(p)}`;
      if (text && !gone) { const near = await p.eval(inPage(`window.__cdp.near(${JSON.stringify(text)})`)).catch(() => []); if (near.length) msg += `\nSimilar on the page: ${near.map(n => `"${n}"`).join(', ')}`; }
      throw new Error(msg);
    },
  },
  browser_screenshot: {
    retry: true,
    description: 'Screenshot (JPEG) of the visible tab, the full page, one element (text, ref or selector), or a `region` [x0,y0,x1,y1] of the visible tab in CSS px, zoomed in for detail. `width` caps the image width (default 800, ~600 tokens; raise it only for small text). Costs far more than browser_read; use it when layout or images matter.',
    schema: { text: { type: 'string' }, ...tgt, region: { type: 'array', items: { type: 'number' } }, width: { type: 'number' }, full_page: { type: 'boolean' }, tab: { type: 'string' } },
    async run(a) {
      const p = await getPage(a.tab), spec = specOf(a.ref, a.selector, a.text);
      const maxW = Math.max(200, Math.min(+a.width || 800, 2000));
      const m = await p.send('Page.getLayoutMetrics');
      let clip;
      if (spec) {
        await locate(p, spec, { allowCovered: true });
        const r = await p.eval(`(() => { const b = window.__cdp.box(window.__cdp.last); return { x: Math.max(0, b.x + scrollX - 8), y: Math.max(0, b.y + scrollY - 8), width: b.width + 16, height: Math.min(b.height + 16, 8000) }; })()`);
        clip = r;
      } else if (Array.isArray(a.region) && a.region.length === 4) {
        const [x0, y0, x1, y1] = a.region.map(Number);
        if (!(x1 > x0 && y1 > y0)) throw new Error('region is [x0, y0, x1, y1] with x1 > x0 and y1 > y0');
        clip = { x: m.cssLayoutViewport.pageX + x0, y: m.cssLayoutViewport.pageY + y0, width: x1 - x0, height: y1 - y0 };
      } else {
        const vw = m.cssLayoutViewport.clientWidth;
        clip = { x: a.full_page ? 0 : m.cssLayoutViewport.pageX, y: a.full_page ? 0 : m.cssLayoutViewport.pageY, width: vw, height: a.full_page ? Math.min(m.cssContentSize.height, 8000) : m.cssLayoutViewport.clientHeight };
      }
      const scale = Math.min(a.region ? 3 : 1, maxW / clip.width); // a small region is enlarged up to 3x
      const { data } = await p.send('Page.captureScreenshot', { format: 'jpeg', quality: 70, captureBeyondViewport: !!(a.full_page || spec), clip: { ...clip, scale } });
      p.lastShot = { x0: clip.x, y0: clip.y, scale }; // lets browser_mouse take x,y in this image's pixels
      return { image: data };
    },
  },
  browser_eval: {
    description: 'Run JavaScript in the page and return the JSON result. Top-level await works. For reading data the other tools miss.',
    schema: { js: { type: 'string' }, tab: { type: 'string' } }, required: ['js'],
    async run({ js, tab }) {
      const p = await getPage(tab);
      acted = true;
      const run = async expression => {
        const r = await guarded(p, p.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, replMode: true }));
        if (r === 'DIALOG') throw new Error(`The code opened a dialog. ${dialogNote(p)}`);
        return r;
      };
      let r = await run(js);
      // a const/let that clashes with one of the page's own globals: run the code in its own block instead
      if (/has already been declared/.test(r.exceptionDetails?.exception?.description || '')) r = await run(`{
${js}
}`);
      if (r.exceptionDetails) throw new Error('page error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      const v = r.result.value;
      const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
      return s === undefined ? 'undefined' : s.length > 20000 ? s.slice(0, 20000) + `\n[cut, ${s.length} chars]` : s;
    },
  },
  browser_mouse: {
    description: 'Mouse actions beyond a plain click: hover (menus, tooltips), double, triple (select a paragraph), right (custom context menus; the native menu is suppressed), drag (sliders, sortable lists, drag-and-drop), or click at x,y. Target by text/ref/selector, or x,y = pixel in the last browser_screenshot image. Drag goes to to_text/to_ref/to_selector or by by_x/by_y CSS px.',
    schema: {
      action: { type: 'string', enum: ['hover', 'double', 'triple', 'right', 'drag', 'click'] }, text: { type: 'string' }, ...tgt,
      x: { type: 'number' }, y: { type: 'number' }, to_text: { type: 'string' }, to_ref: { type: 'number' }, to_selector: { type: 'string' },
      by_x: { type: 'number' }, by_y: { type: 'number' }, tab: { type: 'string' },
    }, required: ['action'],
    async run(a) {
      const p = await getPage(a.tab);
      const point = async (ref, selector, text, x, y) => {
        const spec = specOf(ref, selector, text);
        if (spec) return locate(p, spec, { allowCovered: a.action !== 'click' });
        if (x == null || y == null) throw new Error('give a target (text, ref or selector) or x and y');
        const s = p.lastShot || { x0: 0, y0: 0, scale: 1, viewport: true };
        const scroll = await p.eval('[scrollX, scrollY]');
        const vx = s.viewport ? x : s.x0 + x / s.scale - scroll[0], vy = s.viewport ? y : s.y0 + y / s.scale - scroll[1];
        const desc = await p.eval(inPage(`(() => { const el = document.elementFromPoint(${vx}, ${vy}); window.__cdp.last = el; return window.__cdp.describe(el); })()`));
        return { x: vx, y: vy, desc: `${desc} at (${Math.round(vx)}, ${Math.round(vy)})` };
      };
      const ev = (type, x, y, extra = {}) => p.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
      return act(p, async () => {
        const f = await point(a.ref, a.selector, a.text, a.x, a.y);
        if (a.action === 'hover') { await ev('mouseMoved', f.x, f.y); return `hovering ${f.desc}`; }
        if (a.action === 'click') { await p.mouse(f.x, f.y); return `clicked ${f.desc}`; }
        if (a.action === 'double') {
          await ev('mouseMoved', f.x, f.y);
          for (const n of [1, 2]) { await ev('mousePressed', f.x, f.y, { button: 'left', clickCount: n }); await ev('mouseReleased', f.x, f.y, { button: 'left', clickCount: n }); }
          return `double-clicked ${f.desc}`;
        }
        if (a.action === 'triple') {
          await ev('mouseMoved', f.x, f.y);
          for (const n of [1, 2, 3]) { await ev('mousePressed', f.x, f.y, { button: 'left', clickCount: n }); await ev('mouseReleased', f.x, f.y, { button: 'left', clickCount: n }); }
          const sel = await p.eval('String(getSelection()).trim().slice(0, 120)').catch(() => '');
          return `triple-clicked ${f.desc}${sel ? `; selected "${sel}"` : ''}`;
        }
        if (a.action === 'right') {
          // runs after the page's own handlers: if none of them took the event, block the browser's native menu
          await p.eval(`addEventListener('contextmenu', e => { window.__cdpNative = !e.defaultPrevented; e.preventDefault(); }, { once: true })`);
          await ev('mouseMoved', f.x, f.y);
          await ev('mousePressed', f.x, f.y, { button: 'right', clickCount: 1 }); await ev('mouseReleased', f.x, f.y, { button: 'right', clickCount: 1 });
          const native = await p.eval('window.__cdpNative').catch(() => false);
          return `right-clicked ${f.desc}${native ? ' (the page has no custom menu here; the browser menu was suppressed)' : ''}`;
        }
        // drag
        const html5 = await p.eval('!!(window.__cdp.last && window.__cdp.last.closest && window.__cdp.last.closest("[draggable=true]"))').catch(() => false);
        await p.eval('window.__cdp.dragFrom = window.__cdp.last');
        let to;
        if (a.by_x != null || a.by_y != null) to = { x: f.x + (+a.by_x || 0), y: f.y + (+a.by_y || 0), desc: `(${+a.by_x || 0}, ${+a.by_y || 0}) px away` };
        else {
          to = await point(a.to_ref, a.to_selector, a.to_text, null, null);
          const b = await p.eval('(() => { const r = window.__cdp.box(window.__cdp.dragFrom); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
          f.x = b.x; f.y = b.y; // the source may have moved when the target was scrolled into view
        }
        const steps = 12;
        if (html5) {
          const c = await browser();
          await p.send('Input.setInterceptDrags', { enabled: true });
          try {
            const got = waitEvent(c, 'Input.dragIntercepted', { sessionId: p.sessionId, timeout: 3000 }).catch(() => null);
            if (c.viaRelay) await sleep(400);
            await ev('mouseMoved', f.x, f.y); await ev('mousePressed', f.x, f.y, { button: 'left', clickCount: 1 });
            for (let i = 1; i <= 3; i++) await ev('mouseMoved', f.x + i * 4, f.y + i * 4, { button: 'left', buttons: 1 });
            const e = await got;
            if (e?.data) {
              for (const type of ['dragEnter', 'dragOver', 'drop']) await p.send('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: e.data });
              await ev('mouseReleased', to.x, to.y, { button: 'left', clickCount: 1 });
              return `dragged ${f.desc} to ${to.desc} (drag and drop)`;
            }
            await ev('mouseReleased', f.x, f.y, { button: 'left', clickCount: 1 });
          } finally { await p.send('Input.setInterceptDrags', { enabled: false }).catch(() => {}); }
        }
        await ev('mouseMoved', f.x, f.y); await ev('mousePressed', f.x, f.y, { button: 'left', clickCount: 1 });
        for (let i = 1; i <= steps; i++) { await ev('mouseMoved', f.x + (to.x - f.x) * i / steps, f.y + (to.y - f.y) * i / steps, { button: 'left', buttons: 1 }); await sleep(16); }
        await ev('mouseReleased', to.x, to.y, { button: 'left', clickCount: 1 });
        return `dragged ${f.desc} to ${to.desc}`;
      });
    },
  },
  browser_dialog: {
    description: 'Answer a JavaScript alert/confirm/prompt or "Leave site?" dialog that paused the page: accept (OK) or dismiss (Cancel); `text` answers a prompt.',
    schema: { action: { type: 'string', enum: ['accept', 'dismiss'] }, text: { type: 'string' }, tab: { type: 'string' } }, required: ['action'],
    async run({ action, text, tab }) {
      const p = await getPage(tab);
      if (!p.state?.dialog) return 'no dialog is open';
      const d = p.state.dialog;
      await p.send('Page.handleJavaScriptDialog', { accept: action === 'accept', ...(text != null ? { promptText: text } : {}) });
      p.state.dialog = null;
      await guarded(p, settle(p));
      return `${action === 'accept' ? 'accepted' : 'dismissed'} the ${d.type} "${String(d.message).slice(0, 120)}"\n${await describe(p)}`;
    },
  },
  browser_logs: {
    retry: true,
    description: "The tab's console messages and errors (kind: console) or network requests (kind: network) since this server attached to it. errors_only keeps errors/warnings or failed/4xx/5xx requests; pattern filters by text or URL; body_for returns the response body of the latest request whose URL contains it. request: a # from the list, for its payload, headers, WebSocket messages, response outline and the code that sent it (secrets hidden). find: a value seen on the page (\"Rs. 12,999\"), returns which request it came from and its JSON path.",
    schema: { kind: { type: 'string', enum: ['console', 'network'] }, errors_only: { type: 'boolean' }, pattern: { type: 'string' }, body_for: { type: 'string' }, request: { type: 'number' }, find: { type: 'string' }, limit: { type: 'number' }, clear: { type: 'boolean' }, tab: { type: 'string' } }, required: ['kind'],
    async run(a) {
      const p = await getPage(a.tab), s = p.state, limit = Math.max(1, Math.min(+a.limit || 30, 200));
      const re = a.pattern ? new RegExp(a.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
      const since = `since ${new Date(s.since).toLocaleTimeString()} (reload the page to capture its load)`;
      if (a.kind === 'console') {
        let list = s.console.filter(e => (!a.errors_only || /error|warn|assert/.test(e.level)) && (!re || re.test(e.text) || re.test(e.where)));
        const total = list.length; list = list.slice(-limit);
        if (a.clear) s.console.length = 0;
        if (!total) return `no ${a.errors_only ? 'errors or warnings' : 'console messages'} ${since}`;
        return `${total} message${total > 1 ? 's' : ''} ${since}${total > list.length ? `, last ${list.length}` : ''}:\n` + list.map(e => `[${e.level}] ${e.text.slice(0, 300)}${e.where ? `  (${e.where})` : ''}`).join('\n');
      }
      const all = [...s.net.values()];
      const bodyOf = r => r.frames || !r.done || r.failed ? null : p.send('Network.getResponseBody', { requestId: r.id }).then(b => b.base64Encoded ? (/json|text/.test(r.mime || '') ? Buffer.from(b.body, 'base64').toString('utf8') : null) : b.body, () => null);
      if (a.request != null) {
        const r = all.find(r => r.n === +a.request); if (!r) throw new Error(`no request #${a.request} (list them with kind: network)`);
        return details(r, /^(xhr|fetch|document|other|eventsource)$/.test(r.type) ? await bodyOf(r) : null);
      }
      if (a.find) {
        const out = [], pool = all.filter(r => /^(xhr|fetch|document|websocket|other)$/.test(r.type)).slice(-300);
        await Promise.all(Array.from({ length: 8 }, async () => {
          for (let r; (r = pool.shift());) {
            const body = await bodyOf(r), q = (() => { try { return Object.fromEntries(new URL(r.url).searchParams); } catch { return {}; } })();
            const hits = [...findValue(q, a.find).map(x => 'query: ' + x), ...(r.payload ? findText(r.payload, a.find).map(x => 'payload: ' + x) : []), ...(body ? findText(body, a.find).map(x => 'response: ' + x) : []), ...(r.frames || []).flatMap(f => findText(f.data, a.find).map(x => 'message: ' + x)).slice(0, 4)];
            if (hits.length) out.push([r.n, `#${r.n} ${r.method} ${safeUrl(r.url).slice(0, 160)}\n  ${hits.join('\n  ')}`]);
          }
        }));
        return out.length ? out.sort((x, y) => x[0] - y[0]).map(x => x[1]).join('\n') : `"${a.find}" is in no request ${since}. Data the page came with is in its HTML or a script tag (browser_eval).`;
      }
      if (a.body_for) {
        const r = all.filter(r => r.url.includes(a.body_for) && r.done && !r.failed).pop();
        if (!r) return `no finished request with "${a.body_for}" in its URL ${since}`;
        const b = await p.send('Network.getResponseBody', { requestId: r.id }).catch(e => ({ error: e.message }));
        if (b.error) return `${r.method} ${r.status} ${r.url}\nbody not available (${b.error})`;
        const body = b.base64Encoded ? `[binary, ${Buffer.from(b.body, 'base64').length} bytes]` : b.body;
        return `${r.method} ${r.status} ${r.mime || ''} ${r.url}\n${body.length > 8000 ? body.slice(0, 8000) + `\n[cut, ${body.length} chars]` : body}`;
      }
      let list = all.filter(r => (!a.errors_only || r.failed || r.status >= 400) && (!re || re.test(r.url)));
      const total = list.length; list = list.slice(-limit);
      if (a.clear) s.net.clear();
      if (!total) return `no ${a.errors_only ? 'failed requests' : 'requests'} ${since}`;
      const kb = n => n == null ? '' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : (n / 1e3).toFixed(1) + ' KB';
      return `${total} request${total > 1 ? 's' : ''} ${since}${total > list.length ? `, last ${list.length}` : ''}:\n` +
        list.map(r => `#${r.n} ${r.method} ${r.failed ? 'FAILED ' + r.failed : r.status ?? 'pending'} ${r.type} ${kb(r.size)} ${safeUrl(r.url).slice(0, 160)}${r.payload ? ' payload ' + payloadText(r.payload, 'urlencoded').replace(/\s+/g, ' ').slice(0, 80) : ''}`.replace(/ +/g, ' ')).join('\n');
    },
  },
  browser_viewport: {
    description: 'Emulate a device in this tab and reload: iphone, android, tablet (size, pixel ratio, touch, mobile user agent), desktop, a custom width/height, or reset. Only this tab, only while the server is attached.',
    schema: { device: { type: 'string', enum: ['iphone', 'android', 'tablet', 'desktop', 'reset'] }, width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, tab: { type: 'string' } },
    async run(a) {
      const p = await getPage(a.tab);
      const D = {
        iphone: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', platform: 'iPhone' },
        android: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', platform: 'Android' },
        tablet: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, ua: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', platform: 'iPad' },
        desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
      };
      const c = await browser();
      if (a.device === 'reset' || (!a.device && !a.width)) {
        await p.send('Emulation.clearDeviceMetricsOverride');
        await p.send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await p.send('Emulation.setUserAgentOverride', { userAgent: (await c.send('Browser.getVersion')).userAgent });
      } else {
        const d = { ...(D[a.device] || { deviceScaleFactor: 1, mobile: !!a.mobile }) };
        if (a.width) d.width = +a.width; if (a.height) d.height = +a.height; d.height ||= 900;
        await p.send('Emulation.setDeviceMetricsOverride', { width: d.width, height: d.height, deviceScaleFactor: d.deviceScaleFactor, mobile: d.mobile });
        await p.send('Emulation.setTouchEmulationEnabled', { enabled: d.mobile, maxTouchPoints: d.mobile ? 5 : 1 });
        if (d.ua) await p.send('Emulation.setUserAgentOverride', { userAgent: d.ua, platform: d.platform });
      }
      await p.send('Page.reload');
      await guarded(p, settle(p, 10000));
      const v = await p.eval('[innerWidth, innerHeight, devicePixelRatio, matchMedia("(pointer: coarse)").matches]').catch(() => null);
      const wide = v && a.device !== 'reset' && a.device !== 'desktop' && v[0] > (+a.width || D[a.device]?.width || 1e9) + 10;
      return v ? `viewport now ${v[0]}x${v[1]} at ${+v[2].toFixed(2)}x pixels${v[3] ? ', touch' : ''}; page reloaded${wide ? `. The page lays out ${v[0]} px wide on this phone: it has no <meta name="viewport" content="width=device-width"> tag, so real phones zoom it out too` : ''}` : 'viewport set; page reloading';
    },
  },
  browser_record: {
    description: 'Record the tab as a video: start, do the steps, stop. Saves an .mp4 or .gif (by `file` extension; default ~/Videos/webcdp/<time>.mp4). Needs ffmpeg for the file; without it the frames are kept as JPEGs.',
    schema: { action: { type: 'string', enum: ['start', 'stop'] }, file: { type: 'string' }, width: { type: 'number', description: 'max width, default 1280' }, tab: { type: 'string' } }, required: ['action'],
    async run(a) {
      const p = await getPage(a.tab), s = p.state;
      if (a.action === 'start') {
        if (s.rec) return 'already recording';
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcdp-rec-'));
        s.rec = { dir, frames: [], started: Date.now(), file: a.file };
        const w = Math.max(320, Math.min(+a.width || 1280, 1920));
        await p.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: w, maxHeight: Math.round(w * 1.5), everyNthFrame: 1 });
        return 'recording; run the steps, then browser_record stop';
      }
      const r = s.rec; if (!r) return 'not recording';
      await p.send('Page.stopScreencast').catch(() => {});
      await sleep(300); s.rec = null;
      if (!r.frames.length) return 'no frames were captured (nothing changed on screen?)';
      const out = path.resolve(r.file || a.file || path.join(os.homedir(), 'Videos', 'webcdp', `rec-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.mp4`));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      // frames only arrive when the screen changes: give each one its real on-screen time
      const lines = [];
      r.frames.forEach((f, i) => { const next = r.frames[i + 1]?.t ?? Math.max(f.t + 1000, Date.now()); lines.push(`file '${f.f.replace(/\\/g, '/')}'`, `duration ${Math.max(0.04, (next - f.t) / 1000).toFixed(3)}`); });
      lines.push(`file '${r.frames.at(-1).f.replace(/\\/g, '/')}'`);
      fs.writeFileSync(path.join(r.dir, 'list.txt'), lines.join('\n'));
      const gif = /\.gif$/i.test(out);
      const vf = gif ? 'fps=12,scale=trunc(min(iw\\,960)/2)*2:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer'
        : 'fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p';
      const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(r.dir, 'list.txt'), '-vf', vf, ...(gif ? [] : ['-c:v', 'libx264', '-crf', '23', '-movflags', '+faststart']), out], { encoding: 'utf8' });
      const secs = ((r.frames.at(-1).t - r.frames[0].t) / 1000 + 1).toFixed(1);
      if (ff.error || ff.status !== 0) return `${r.frames.length} frames (${secs} s) kept in ${r.dir}; making the ${gif ? 'GIF' : 'video'} failed: ${ff.error ? 'ffmpeg is not installed' : ff.stderr.trim().slice(0, 300)}`;
      fs.rmSync(r.dir, { recursive: true, force: true });
      return `saved ${out} (${secs} s, ${r.frames.length} frames, ${(fs.statSync(out).size / 1e6).toFixed(2)} MB)`;
    },
  },
  browser_download: {
    description: 'Download a file: clicks the link/button (text, ref or selector) or opens `url`, waits until the file is complete, and saves it into `folder` (default ~/Downloads) under its own name. Returns the path.',
    schema: { text: { type: 'string' }, ...tgt, url: { type: 'string' }, folder: { type: 'string' }, timeout_ms: { type: 'number' }, tab: { type: 'string' } },
    async run(a) {
      const spec = specOf(a.ref, a.selector, a.text);
      if (!spec && !a.url) throw new Error('give text, ref or selector of the download link, or url');
      const p = await getPage(a.tab), c = await browser();
      const dir = path.resolve(a.folder || path.join(os.homedir(), 'Downloads'));
      fs.mkdirSync(dir, { recursive: true });
      await c.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dir, eventsEnabled: true });
      try {
        const begin = waitEvent(c, 'Browser.downloadWillBegin', { timeout: 20000 });
        begin.catch(() => {});
        if (c.viaRelay) await sleep(400);
        acted = true;
        if (spec) { const t = await locate(p, spec); await p.mouse(t.x, t.y); }
        else await p.send('Page.navigate', { url: a.url });
        const b = await begin.catch(() => { throw new Error('no download started within 20 s (the link may open a page instead: try browser_click and browser_read)'); });
        const done = await waitEvent(c, 'Browser.downloadProgress', { filter: e => e.guid === b.guid && (e.state === 'completed' || e.state === 'canceled'), timeout: Math.min(+a.timeout_ms || 300000, 1800000) });
        if (done.state === 'canceled') throw new Error(`the download of ${b.suggestedFilename} was canceled`);
        const name = (b.suggestedFilename || 'download').replace(/[\\/:*?"<>|]/g, '_');
        let final = path.join(dir, name);
        for (let i = 1; fs.existsSync(final); i++) final = path.join(dir, name.replace(/(\.[^.]*)?$/, ` (${i})$1`));
        fs.renameSync(path.join(dir, b.guid), final);
        return `saved ${final} (${(fs.statSync(final).size / 1e3).toFixed(1)} KB) from ${b.url.slice(0, 120)}`;
      } finally { await c.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false }).catch(() => {}); }
    },
  },
  browser_batch: {
    description: 'Run several browser tool calls in one go, e.g. [{"tool":"browser_type","args":{...}},{"tool":"browser_click","args":{...}}]. Stops at the first error unless continue_on_error. Saves round trips on multi-step forms.',
    schema: { steps: { type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, args: { type: 'object' } }, required: ['tool'] } }, continue_on_error: { type: 'boolean' } }, required: ['steps'],
    async run({ steps, continue_on_error }) {
      const out = [];
      for (const [i, s] of (steps || []).entries()) {
        const name = String(s.tool || '').replace(/^mcp__webcdp__/, ''), t = TOOLS[name];
        if (!t || name === 'browser_batch') { out.push(`${i + 1}. ${name}: unknown tool`); if (!continue_on_error) break; continue; }
        try {
          const r = await runTool(name, t, s.args || {});
          out.push(`${i + 1}. ${name}: ${r?.image ? '[screenshot taken; call browser_screenshot on its own to see it]' : String(r)}`);
        } catch (e) {
          out.push(`${i + 1}. ${name} FAILED: ${plain(e)}`);
          if (!continue_on_error) { out.push(`stopped; ${steps.length - i - 1} step(s) not run`); break; }
        }
      }
      return out.join('\n');
    },
  },
  browser_control: {
    description: 'More control of a tab. action: block (patterns like "*.png*", or op images|media|fonts|off), mock (fake the response of requests matching `url` glob with status/body; op off clears), network (op offline|slow3g|fast3g|off), cookies (op get|set|clear, this site only), storage (op get|set|clear; session:true = sessionStorage), emulate (dark, geo "lat,lon", timezone, locale, ua; op reset), pdf (save page to `file`), job (run a saved job script: `file` name or path, `args`; op list).',
    schema: { action: { type: 'string', enum: ['block', 'mock', 'network', 'cookies', 'storage', 'emulate', 'pdf', 'job'] }, op: { type: 'string' }, patterns: { type: 'array', items: { type: 'string' } }, url: { type: 'string' }, status: { type: 'number' }, body: { type: 'string' }, content_type: { type: 'string' }, name: { type: 'string' }, value: { type: 'string' }, session: { type: 'boolean' }, dark: { type: 'boolean' }, geo: { type: 'string' }, timezone: { type: 'string' }, locale: { type: 'string' }, ua: { type: 'string' }, file: { type: 'string' }, args: { type: 'array', items: { type: 'string' } }, tab: { type: 'string' } }, required: ['action'],
    async run(a) {
      const op = (a.op || '').toLowerCase();
      if (a.action === 'job') return runJob(a, op);
      const p = await getPage(a.tab), s = p.state, c = await browser();
      const href = await p.eval('location.href');
      switch (a.action) {
        case 'block': {
          const PRE = { images: ['*.png*', '*.jpg*', '*.jpeg*', '*.gif*', '*.webp*', '*.avif*', '*.svg*', '*.ico*'], media: ['*.mp4*', '*.webm*', '*.m3u8*', '*.mp3*', '*.m4a*', '*.ogg*', '*.wav*'], fonts: ['*.woff*', '*.ttf*', '*.otf*', '*.eot*'] };
          s.blocked = op === 'off' ? [] : [...new Set([...(s.blocked || []), ...(PRE[op] || []), ...(a.patterns || [])])];
          await p.send('Network.setBlockedURLs', { urls: s.blocked });
          return s.blocked.length ? `blocking ${s.blocked.length} pattern(s): ${s.blocked.join(' ')} (from the next request on; reload for the page itself)` : 'blocking nothing';
        }
        case 'mock': {
          if (op === 'off') { s.mocks = []; await p.send('Fetch.disable').catch(() => {}); return 'mocks cleared'; }
          if (!a.url) throw new Error('give url, a glob like "*/api/user*"');
          const re = new RegExp('^' + a.url.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
          s.mocks = [...(s.mocks || []).filter(x => x.glob !== a.url), { glob: a.url, re, status: +a.status || 200, body: a.body ?? '{}', type: a.content_type || (/^\s*[[{]/.test(a.body ?? '{}') ? 'application/json' : 'text/plain'), hits: 0 }];
          await p.send('Fetch.enable', { patterns: s.mocks.map(x => ({ urlPattern: x.glob })) });
          return `mocking ${s.mocks.map(x => `${x.glob} -> ${x.status}`).join(', ')}`;
        }
        case 'network': {
          const N = { offline: [true, 0, -1, -1], slow3g: [false, 400, 50000, 50000], fast3g: [false, 150, 200000, 93750], off: [false, 0, -1, -1] }[op];
          if (!N) throw new Error('op: offline, slow3g, fast3g or off');
          await p.send('Network.emulateNetworkConditions', { offline: N[0], latency: N[1], downloadThroughput: N[2], uploadThroughput: N[3] });
          return op === 'off' ? 'network back to normal' : `network now ${op}`;
        }
        case 'cookies': {
          const list = async () => (await p.send('Network.getCookies', { urls: [href] })).cookies;
          if (op === 'set') { if (!a.name) throw new Error('give name and value'); await p.send('Network.setCookie', { name: a.name, value: a.value ?? '', url: href }); return `cookie ${a.name} set for ${new URL(href).hostname}`; }
          if (op === 'clear') { const l = await list(); for (const k of l) await p.send('Network.deleteCookies', { name: k.name, domain: k.domain, path: k.path }); return `deleted ${l.length} cookie(s) of ${new URL(href).hostname}`; }
          const l = (await list()).filter(k => !a.name || k.name === a.name);
          return l.map(k => `${k.name}=${k.value.length > 60 ? k.value.slice(0, 60) + '…' : k.value}  ${k.domain}${k.path}${k.httpOnly ? ' httpOnly' : ''}${k.expires > 0 ? ' expires ' + new Date(k.expires * 1000).toISOString().slice(0, 10) : ' session'}`).join('\n') || 'no cookies';
        }
        case 'storage': {
          const st = a.session ? 'sessionStorage' : 'localStorage';
          if (op === 'set') { await p.eval(`${st}.setItem(${JSON.stringify(a.name)}, ${JSON.stringify(a.value ?? '')})`); return `${st}.${a.name} set`; }
          if (op === 'clear') return `cleared ${await p.eval(`(() => { const n = ${st}.length; ${a.name ? `${st}.removeItem(${JSON.stringify(a.name)}); return 1` : `${st}.clear(); return n`}; })()`)} item(s) of ${st}`;
          const kv = await p.eval(`Object.entries(${st})`);
          return kv.filter(([k]) => !a.name || k === a.name).map(([k, v]) => `${k} = ${v.length > 200 ? v.slice(0, 200) + '…' : v}`).join('\n') || `${st} is empty`;
        }
        case 'emulate': {
          const done = [];
          if (op === 'reset') {
            await p.send('Emulation.setEmulatedMedia', { features: [] }); await p.send('Emulation.clearGeolocationOverride');
            await p.send('Emulation.setTimezoneOverride', { timezoneId: '' }).catch(() => {}); await p.send('Emulation.setLocaleOverride', {}).catch(() => {});
            await p.send('Emulation.setUserAgentOverride', { userAgent: (await c.send('Browser.getVersion')).userAgent });
            return 'emulation reset';
          }
          if (a.dark !== undefined) { await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: a.dark ? 'dark' : 'light' }] }); done.push(a.dark ? 'dark mode' : 'light mode'); }
          if (a.geo) {
            const [latitude, longitude] = a.geo.split(',').map(Number);
            if (!isFinite(latitude) || !isFinite(longitude)) throw new Error('geo is "lat,lon", e.g. "27.7172,85.3240"');
            await c.send('Browser.grantPermissions', { permissions: ['geolocation'], origin: new URL(href).origin }).catch(() => {});
            await p.send('Emulation.setGeolocationOverride', { latitude, longitude, accuracy: 20 }); done.push(`location ${latitude},${longitude}`);
          }
          if (a.timezone) { await p.send('Emulation.setTimezoneOverride', { timezoneId: a.timezone }); done.push('timezone ' + a.timezone); }
          if (a.locale) { await p.send('Emulation.setLocaleOverride', { locale: a.locale }); done.push('locale ' + a.locale); }
          if (a.ua) { await p.send('Emulation.setUserAgentOverride', { userAgent: a.ua, acceptLanguage: a.locale }); done.push('user agent'); }
          if (!done.length) throw new Error('give dark, geo, timezone, locale or ua (or op reset)');
          return done.join(', ') + ' (this tab only; reload if the page read it at load)';
        }
        case 'pdf': {
          const title = (await p.eval('document.title').catch(() => '')) || 'page';
          const out = path.resolve(a.file || path.join(os.homedir(), 'Downloads', title.replace(/[^\w\- ]+/g, '').trim().slice(0, 60).replace(/ +/g, '-') + '.pdf'));
          const r = await p.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
          fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
          return `saved ${out} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`;
        }
      }
      throw new Error('unknown action ' + a.action);
    },
  },
  browser_show: {
    description: "Show a hidden tab to the user (e.g. to log in or solve a CAPTCHA).",
    schema: { tab: { type: 'string' } },
    async run({ tab }) { await (await getPage(tab)).show(); return 'shown on screen'; },
  },
  browser_close: {
    retry: true,
    description: "Close a tab this server opened (a user's own tab is only detached, never closed).",
    schema: { tab: { type: 'string' } },
    async run({ tab }) {
      const id = (tab || current || '').toLowerCase(), p = pages.get(id);
      if (!p && !owned.has(id)) return 'not a tab this server holds';
      if (p && !p.attached) await p.close();
      else if (owned.has(id)) { // ours, but re-attached after a reconnect: close the target itself
        const c = await browser(), t = (await tabs(c)).find(x => sid(x.targetId) === id);
        if (t) await c.send('Target.closeTarget', { targetId: t.targetId });
      } else await p.close();
      pages.delete(id); owned.delete(id);
      if (current === id) current = [...pages.keys()].pop() || null;
      return 'closed';
    },
  },
  browser_extension: {
    description: "Chrome extensions under development: action list | load | reload | errors. `ext` is an id, folder or part of the name. load installs an unpacked folder for good (turns developer mode on, no clicks needed) and opens `open` (a URL) in a visible tab. reload with tabs:true also reloads the pages its content scripts run on, and returns only new errors.",
    schema: { action: { type: 'string', enum: ['list', 'load', 'reload', 'errors'] }, ext: { type: 'string' }, tabs: { type: 'boolean' }, open: { type: 'string' } }, required: ['action'],
    async run({ action, ext, tabs: reloadTabs, open }) {
      const c = await browser();
      const api = await extensions(c, o => page(c, o));
      try {
        if (action === 'list') return (await api.list()).map(e => `${e.id}  ${e.state === 'ENABLED' ? 'on ' : 'off'}  ${e.location === 'UNPACKED' ? 'unpacked' : 'store'}  ${e.name} ${e.version}${e.dir ? '  ' + e.dir : ''}`).join('\n');
        if (!ext) throw new Error('give ext');
        if (action === 'errors') { const e = await api.find(ext); return formatErrors(await api.info(e.id)) || `no errors for ${e.name}`; }
        const r = action === 'load' ? await api.load(ext) : await api.reload(ext, { reloadTabs: !!reloadTabs });
        if (action === 'load' && !r.loadError) { if (reloadTabs) r.tabs = await api.reloadTabs(r.ext); if (open) await c.send('Target.createTarget', { url: open }); }
        if (r.loadError) return `${r.ext.name} did not load: ${r.loadError.error}`;
        return `${r.devMode ? 'turned developer mode on\n' : ''}${r.added ? 'installed' : 'reloaded'} ${r.ext.name} ${r.info.version}${r.tabs?.length ? ` and ${r.tabs.length} tab(s)` : ''}\n${formatErrors(r.info) || 'no errors'}`;
      } finally { await api.close().catch(() => {}); }
    },
  },
};

// ---------- recovering from a dropped connection or a stale tab ----------
// The browser or relay restarted (connection errors), or the tab navigated/was replaced (stale session):
// reset what is cached and try once more, but only when nothing was done to the page yet, so an action
// (click, type, upload...) never runs twice.
const CONN = /fetch failed|forbidden|CDP connection closed|ECONNRESET|ECONNREFUSED|socket hang up|other side closed/i;
const STALE = /Session with given id not found|No target with given id|Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id|Target closed/i;
// tools that still work while a JS dialog has paused the page
const DIALOG_SAFE = new Set(['browser_dialog', 'browser_tabs', 'browser_logs', 'browser_close', 'browser_open', 'browser_record', 'browser_batch', 'browser_extension']);
async function runTool(name, t, args) {
  const held = pages.get((args.tab || current || '').toLowerCase());
  if (held?.state?.dialog && !DIALOG_SAFE.has(name)) throw new Error(dialogNote(held));
  acted = false;
  try { return await t.run(args); }
  catch (e) {
    const conn = CONN.test(e.message), stale = STALE.test(e.message);
    if (!(conn || stale) || (acted && !t.retry)) throw e;
    if (conn) { try { cdp?.close(); } catch {} cdp = null; pages.clear(); }
    else pages.delete((args.tab || current || '').toLowerCase());
    log('retrying once after: ' + e.message);
    await sleep(conn ? 800 : 200);
    acted = false;
    return t.run(args);
  }
}
function plain(e) {
  const m = e.message;
  if (/Could not connect|DevToolsActivePort|No debuggable browser/i.test(m)) return `${m}\nIs the browser open with remote debugging on (brave://inspect/#remote-debugging), and was the "Allow remote debugging?" prompt accepted?`;
  if (CONN.test(m)) return `Lost the connection to the browser (${m}). If it was restarted, accept its "Allow remote debugging?" prompt, then try again.`;
  if (STALE.test(m)) return `The tab changed or closed while working on it (${m}). Run browser_tabs, then try again.`;
  return m.replace(/^page eval: /, 'page error: ');
}

// ---------- MCP over stdio (newline-delimited JSON-RPC) ----------
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(m) {
  if (m.id === undefined) return; // notifications (initialized, cancelled) need no answer
  if (m.method === 'initialize') return reply(m.id, {
    protocolVersion: m.params?.protocolVersion || '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'webcdp', version: VERSION },
    instructions: "Tools for the user's own logged-in browser. Pages open hidden (a background tab, or an off-screen window where the OS allows it), so the user can keep working. Prefer browser_read (text + numbered elements) over screenshots; target elements by their visible text when you can. Click, type, select and upload report what changed, so a browser_read after each step is rarely needed. Ask before sending messages, posting, buying, deleting, or submitting forms.",
  });
  if (m.method === 'ping') return reply(m.id, {});
  if (m.method === 'tools/list') return reply(m.id, {
    tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: t.schema, ...(t.required ? { required: t.required } : {}) } })),
  });
  if (m.method === 'tools/call') {
    const t = TOOLS[m.params?.name];
    if (!t) return fail(m.id, -32602, 'unknown tool ' + m.params?.name);
    try {
      const out = await runTool(m.params.name, t, m.params.arguments || {});
      return reply(m.id, { content: [out?.image ? { type: 'image', data: out.image, mimeType: 'image/jpeg' } : { type: 'text', text: String(out) }] });
    } catch (e) {
      return reply(m.id, { content: [{ type: 'text', text: plain(e) }], isError: true });
    }
  }
  fail(m.id, -32601, 'method not found: ' + m.method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
    handle(m).catch(e => m.id !== undefined && fail(m.id, -32603, e.message));
  }
});
const shutdown = async () => {
  for (const p of pages.values()) await (p.attached ? p.send('Runtime.evaluate', { expression: '0' }) : p.close()).catch(() => {});
  try { cdp?.close(); } catch {}
  process.exit(0);
};
process.stdin.on('end', shutdown);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, shutdown);
log(`MCP server ${VERSION} ready (browser connects on first use)`);
