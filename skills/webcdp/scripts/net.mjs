// Reading network traffic for browser_logs: hide secrets, outline JSON, find where a value came from.
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|token|secret|api-?key|csrf|xsrf|session|signature|password|(^|-)auth(-|$)/i;
const SECRET_KEY = /passw(or)?d|secret|(access|refresh|id|auth|bearer|session|csrf|xsrf|api)[_-]?(token|key)|csrf|xsrf|^(token|jwt|sid|session_?id|sessid|otp|cvv|cvc|pin)$|card_?number/i;
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const hide = v => `<hidden, ${String(v).length} chars>`;
const cut = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
export const parse = s => { try { return JSON.parse(String(s).replace(/^\)\]\}'[^\n]*\n|^for\s*\(;;\);/, '')); } catch { return undefined; } };
export const maskText = s => String(s).replace(JWT, m => hide(m));
export function mask(v, key = '') {
  if (Array.isArray(v)) return v.map(x => mask(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x, k)]));
  if (SECRET_KEY.test(key) && v !== null && v !== '' && typeof v !== 'boolean') return hide(v);
  return typeof v === 'string' ? maskText(v) : v;
}
export const maskHeader = (k, v) => SECRET_HEADER.test(k) ? hide(v) : maskText(v);
// JSON as a short outline: keys, types and one sample per array
export function outline(v, depth = 0, max = 5) {
  if (Array.isArray(v)) return v.length ? `[${v.length}] ${outline(v[0], depth, max)}` : '[]';
  if (v === null || typeof v !== 'object') return typeof v === 'string' ? JSON.stringify(cut(v, 60)) : String(v);
  const e = Object.entries(v); if (depth >= max) return `{${e.length} keys}`;
  const pad = '  '.repeat(depth + 1);
  return `{\n${e.slice(0, 40).map(([k, x]) => `${pad}${k}: ${outline(x, depth + 1, max)}`).join('\n')}${e.length > 40 ? `\n${pad}… ${e.length - 40} more` : ''}\n${'  '.repeat(depth)}}`;
}
// "Rs. 12,999" also finds 12999, and 1299900 (prices kept in cents)
const number = s => /^\D{0,6}\d[\d,\s]*(\.\d+)?\s*\D{0,4}$/.test(s) ? Number(s.replace(/^\D+/, '').replace(/[,\s]/g, '').replace(/\D+$/, '')) : NaN;
export function findValue(v, needle, at = '', out = [], key = '') {
  if (out.length >= 6) return out;
  if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) findValue(x, needle, Array.isArray(v) ? `${at}[${k}]` : at ? `${at}.${k}` : k, out, Array.isArray(v) ? key : k); return out; }
  if (v === null || v === undefined || SECRET_KEY.test(key)) return out;
  const n = number(needle), m = number(String(v));
  if (String(v).toLowerCase().includes(needle.toLowerCase()) || (n && (m === n || m === Math.round(n * 100)))) out.push(`${at || '(whole value)'} = ${cut(maskText(v), 120)}`);
  return out;
}
export function findText(text, needle) {
  const j = parse(text);
  if (j && typeof j === 'object') return findValue(j, needle);
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  return i < 0 ? [] : [`…${maskText(text.slice(Math.max(0, i - 60), i + needle.length + 60)).replace(/\s+/g, ' ')}…`];
}
export function payloadText(body, type = '') {
  const j = parse(body);
  if (j && typeof j === 'object') return JSON.stringify(mask(j), null, 2);
  if (/urlencoded/i.test(type)) return [...new URLSearchParams(body)].map(([k, v]) => `${k} = ${SECRET_KEY.test(k) ? hide(v) : maskText(v)}`).join('\n');
  return maskText(body).replace(/(name="([^"]+)"\r?\n\r?\n)([^\r\n]+)/g, (m, a, k, v) => SECRET_KEY.test(k) ? a + hide(v) : m);
}
export function safeUrl(u) {
  return maskText(u).replace(/([?&])([^=&#]+)=([^&#]+)/g, (m, s, k, v) => SECRET_KEY.test(k) ? `${s}${k}=${encodeURI(hide(v))}` : m);
}
const DULL = /^(sec-|accept-(encoding|language)$|user-agent$|connection$|:|host$|content-length$|dnt$|priority$|upgrade-insecure|cache-control$|pragma$)/i;
export function details(r, body) {
  const out = [`#${r.n} ${r.method} ${safeUrl(r.url)}`, `${r.failed ? 'FAILED ' + r.failed : 'status ' + (r.status ?? 'pending')}  ${r.type}  ${r.mime || ''}${r.ms != null ? `  ${r.ms} ms` : ''}`];
  const heads = h => Object.entries(h || {}).map(([k, v]) => `  ${k}: ${cut(maskHeader(k, v), 200)}`);
  const req = heads(Object.fromEntries(Object.entries(r.headers || {}).filter(([k]) => !DULL.test(k))));
  if (req.length) out.push('request headers:', ...req);
  if (r.payload) out.push('payload:', cut(payloadText(r.payload, Object.entries(r.headers || {}).find(([k]) => /^content-type$/i.test(k))?.[1]), 4000));
  const res = heads(Object.fromEntries(Object.entries(r.resHeaders || {}).filter(([k]) => /^(content-type|location|retry-after|x-ratelimit.*|ratelimit.*|access-control-.*|set-cookie|www-authenticate)$/i.test(k))));
  if (res.length) out.push('response headers:', ...res);
  if (r.frames) out.push(`messages (${r.frames.length}${r.frames.length > 40 ? ', last 40' : ''}):`, ...r.frames.slice(-40).map(f => `  ${f.out ? 'sent' : 'got '} ${cut(payloadText(f.data).replace(/\s+/g, ' '), 300)}`));
  if (body) { const j = parse(body); out.push(j && typeof j === 'object' ? 'response (outline; body_for gives all of it):' : 'response:', cut(j && typeof j === 'object' ? outline(mask(j)) : maskText(body), 4000)); }
  if (r.from?.length) out.push('sent by:', ...r.from.map(f => '  ' + f));
  return out.join('\n');
}
