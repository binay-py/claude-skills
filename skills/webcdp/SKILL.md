---
name: webcdp
description: "Drive the user's own logged-in Brave/Chrome/Edge over CDP (one connection, hidden tabs): click, type, upload, download, screenshot, mock network, cookies, PDF. Use for browser tasks that need real sessions, or to install, reload and debug an unpacked Chrome extension."
---

> Standalone repo and npm package: [binay-py/webcdp](https://github.com/binay-py/webcdp) (`claude mcp add webcdp -- npx -y webcdp`). This copy stays in sync.

# webCDP

`scripts/cdp.mjs` is a zero-dependency Node 22+ CDP client. Run it with `node <this-skill-dir>/scripts/cdp.mjs ...`.

## Quick guide (MCP tools)
1. `browser_open` the page, then `browser_read` once. Act by visible text: `browser_click {"text": "Save"}`, `browser_type {"field": "Email", ...}`.
2. Trust the answer of an action. It waits for the requests the action started and reports the new text, dialogs, failed requests and page errors, so don't follow it with a `browser_read` or a screenshot.
3. Several known steps: one `browser_batch`. The same task again and again: a job.
4. "Where does this come from?": `browser_logs {"kind": "network", "find": "Rs. 12,999"}` gives the request and JSON path, `{"kind": "network", "request": 12}` its payload, headers, response and the code that sent it. Secrets are hidden. The log starts when the tab is attached, so reload the page to see its load.
5. An extension you built: `browser_extension {"action": "load", "ext": "<folder>", "open": "<url>"}`.
6. Login, CAPTCHA or a payment: `browser_show` and let the user do it.

## The one rule: one connection per task
Modern Chromium browsers (Brave, Chrome 144+, Edge) show an **"Allow remote debugging?"** prompt for EVERY new DevTools connection, with no "always allow". Many small probe scripts = many prompts = an annoyed user.
- Plan the whole browser task first, then run it as ONE job script (`run job.mjs`) with adaptive steps and full logging.
- For long sessions with many steps, ask the user once if they want the relay (`node cdp.mjs relay`, run in the background). It holds one approved connection and every later command reuses it automatically. Stop it when the work is done.
- While a relay is running, every command goes through it, even right after a browser restart when the relay hasn't reconnected yet. Commands never open their own connection next to it, since each extra connection would show its own Allow prompt.
- On `brave://` / `chrome://` settings pages, click the page's own buttons rather than calling `chrome.send(...)` handlers directly: a handler given a wrong or missing argument crashes the WHOLE browser (seen with `setDefaultSearchEngine`: engine ids are strings like `"db:3"`).
- The relay survives browser restarts: when the browser closes it waits, and when a new browser instance starts it reconnects by itself (one Allow click). It retries once per new browser instance and at most once a minute when a job needs the browser, so it never loops on the Allow prompt.

## Setup (user does this once)
- Brave: open `brave://inspect/#remote-debugging` and turn remote debugging on. Chrome/Edge: `chrome://inspect/#remote-debugging` / `edge://inspect/#remote-debugging`.
- Or start the browser with `--remote-debugging-port=9222`. Chrome 136+ ignores that flag for the default profile, so add `--user-data-dir=<separate dir>` in that case.
- The script finds the port from the browser's `DevToolsActivePort` file. Overrides: `CDP_BROWSER=brave|chrome|edge|chromium`, `CDP_PORT`, `CDP_URL=ws://...`, `CDP_RELAY_PORT` (default 9333). When `CDP_BROWSER`, `CDP_PORT` or `CDP_URL` is set, a running relay is used only if it is connected to that browser.

## Commands
```
node cdp.mjs tabs                              # list open tabs
node cdp.mjs eval "document.title" --match github.com
node cdp.mjs run job.mjs [args...]             # whole task, one connection
node cdp.mjs cleanup                           # close tabs left by jobs that were killed
node cdp.mjs relay                             # optional: keep one connection open
```

## Record mode
`node cdp.mjs record <url> --out job.mjs` (or `--match <url-part>` for an open tab) opens a visible tab with a red "Recording" badge. The user clicks through the task; pressing the badge (or closing the tab, or Ctrl+C) writes a job script that `run` replays in the background.
- Records clicks, typing, Enter/Escape, dropdown choices and URLs typed in the address bar. Clicks on plain page areas are skipped.
- Elements are found by id, test-id, name, aria-label or href first, then by visible text, then by position.
- Passwords, card numbers and one-time codes are never written to the file. The script reads them from `JOB_*` environment variables and its header lists which.
- File uploads are left as a commented line to fill in.
- **Safe reruns.** Clicks that change something (Submit, Send, Post, Pay, Delete, Save... and Enter) are wrapped in `once()`. Each one that runs is logged to `<job>.done.json`, and a finished run deletes the log. If a run dies part-way, the next run stops and says which step already went through, instead of submitting twice. Check the site, then `run job.mjs --again` to replay anyway. Wrap any other step in `once('label', () => ...)` by hand.

## MCP server (browser tools without job scripts)
`scripts/mcp.mjs` is a zero-dependency MCP server with 25 tools:
- **Pages:** `browser_open`, `browser_tabs`, `browser_navigate`, `browser_read`, `browser_wait`, `browser_scroll`, `browser_screenshot`, `browser_show`, `browser_close`
- **Acting:** `browser_click`, `browser_type`, `browser_select` (native and custom dropdowns), `browser_upload`, `browser_key`, `browser_mouse` (hover, double, right, drag, click at a screenshot pixel), `browser_dialog` (alert/confirm/prompt), `browser_download`, `browser_batch` (several steps in one call)
- **Debugging:** `browser_logs` (console messages; network requests with payload, headers, response, WebSocket messages and the code that sent them; `find` the request a value came from), `browser_viewport` (iPhone, Android, tablet emulation), `browser_record` (MP4 or GIF of the tab, needs ffmpeg), `browser_eval`, `browser_extension`
- **Finding and reading cheaply:** `browser_find` takes a purpose ("search bar", "login button", "email field") and returns up to 20 numbered matches without a model call. `browser_read` `mode`: `elements` (no text), `text`, `article` (main content only). Same-origin iframes (LinkedIn's composer, many editors and checkouts) are searched, read, clicked and typed into like the main page.
- **More mouse and zoom:** `browser_mouse` `triple` selects a paragraph; `browser_screenshot` `region` [x0,y0,x1,y1] enlarges a small area up to 3x for detail.
- **Control (one tool, `browser_control`):** `block` URL patterns (or images/media/fonts), `mock` an API's response, `network` offline/slow3g/fast3g, `cookies` and `storage` get/set/clear for the current site, `emulate` dark mode, GPS location, time zone, locale, user agent, `pdf` save the page, `job` run a saved job script (default folder `~/.webcdp/jobs`, or `CDP_JOBS`) so a whole recorded task is one call.
- **Tokens:** screenshots default to 800 px wide (~600 tokens); prefer `browser_read` (text) and the "what changed" summaries that actions return over screenshots.
```
claude mcp add --scope user webcdp -e CDP_BROWSER=brave -- node /path/to/skills/webcdp/scripts/mcp.mjs
```
- It connects to the browser on the first tool call, not at start-up, and reuses a running relay, so it's one Allow per browser session.
- `browser_read` returns the page text plus numbered elements (`[12] button "Save"`, shadow DOM included). That costs a few hundred tokens where a screenshot costs well over a thousand, so screenshots are for layout questions only.
- Target elements by their visible `text` ("Save"), a `ref` from `browser_read`, or a CSS `selector`; fields by `field` (label, placeholder or name). When nothing matches, the error lists similar elements; a covered element names what covers it.
- Click, type, select, upload, key and mouse actions wait for the page to settle and report what changed: new URL, a dialog that opened (with its buttons numbered), new text, and any request that failed or error the page threw. A `browser_read` after each step is rarely needed.
- A JS alert/confirm/prompt pauses the page; tools report it instead of hanging, and `browser_dialog` answers it.
- If the browser or relay restarts, or a tab navigates away, the next call reconnects and retries once, but never repeats an action that already ran.
- Tabs open hidden (background mode below). `tab` takes any id from `browser_tabs`, including the user's own tabs; those are only detached, never closed.
- Tests: `node tests/mcp-live.mjs` runs 111 checks against a throwaway headless Chrome/Edge and a local test page; `CDP_LIVE_EXISTING=1 CDP_BROWSER=brave` runs them in your own browser (hidden tabs, local page only).

## Background mode (default)
New tabs from `page({ url })` open **hidden**: in a browser window parked off-screen, without taking the user's focus, with focus emulated so sites behave as if watched (animations run, videos play, clicks and screenshots work). The user keeps using the browser and other apps while a job runs. It costs no extra tokens.
- **Linux on Wayland** (GNOME, KDE): apps can't put their windows off-screen there, and 'minimized' opens maximized, so a popup would land in the middle of the user's screen. Hidden tabs are **background tabs in the user's own window** instead: no window appears and focus isn't taken, and they still render at full speed, screenshot and take real clicks. Detected from `XDG_SESSION_TYPE`/`WAYLAND_DISPLAY`; `CDP_HIDDEN_MODE=tab|window` forces a mode. `p.show()` switches to the tab. (`Target.createTarget({ hidden: true })` makes no tab at all but never paints, so no screenshots or clicks: not used.)
- Elsewhere (Windows, macOS, X11) each hidden tab is its own off-screen **popup** window. Links from other apps (gh auth, email, chat) always open in the user's normal window, never in a popup. Each popup is closed when its page is closed, so nothing is left behind after a job. Creating a window can take focus once on Windows; set `CDP_KEEP_WINDOW=1` to keep up to two idle popups for reuse instead (the relay then makes one at start-up).
- With `CDP_KEEP_WINDOW=1`, idle popups show in Alt+Tab as "Claude is working here (hidden)". `cleanup --all` closes them.
- `await p.show()` moves the window on screen, e.g. to hand a login or CAPTCHA to the user. It goes back off-screen when the page closes.
- `page({ url, visible: true })` (or `CDP_VISIBLE=1`) opens a normal tab in the user's window instead.
- Sound plays from hidden tabs. Pause or mute media in the job if that matters.
- Only the active tab of a window renders at full speed, so with two hidden pages at once the first one is throttled. Run them one after another.
- Brave reports fake `screenX`/`screenY` to pages; check the window position with `Browser.getWindowBounds` instead.

## Extensions you are developing
Uses the browser's own extensions page, so no extra flags or setup. `<ext>` is the extension's id, its folder, or part of its name (an ambiguous name stops and lists the ids).
```
node cdp.mjs ext list                      # every extension: id, on/off, unpacked/store, folder, error count
node cdp.mjs ext load <folder> [--open <url>]    # install an unpacked extension for good, no clicks
node cdp.mjs ext reload <ext> [--tabs]     # reload and print only errors raised since the reload
node cdp.mjs ext errors <ext> [--clear]    # what the extensions page's Errors button shows
node cdp.mjs ext watch <ext> [--tabs]      # reload on every save in the folder (Ctrl+C stops)
```
- After editing an unpacked extension, run `ext reload <folder> --tabs` instead of asking the user to click reload. `--tabs` also reloads the open pages its content scripts match, because Chrome doesn't re-inject content scripts into tabs that were already open.
- Exit code 2 means the reload produced errors or the manifest didn't load; the message shows the file and line.
- First install: `ext load <folder>`. It turns developer mode on and installs for good (it survives restarts), so never ask the user to click "Load unpacked". `--open <url>` then opens the page to try it on. It needs a browser started with `--remote-debugging-port`; in Allow-prompt mode it may be refused, and the message says so. Only load extensions the user made or asked for.
- In jobs: `const x = await ext(); const r = await x.reload(dir, { reloadTabs: true }); await x.close();`. `x.list()`, `x.find(q)`, `x.info(id)` and `x.clearErrors(id)` are there too.

## Writing a job
```js
export default async function ({ page, tabs, ext, waitEvent, downloadsTo, cdp, log, args }) {
  const p = await page({ url: 'https://example.com' });  // NEW tab (default) — never hijack the user's tabs
  // or: await page({ match: 'mail.google.com' })        // reuse an existing tab only when the task needs it
  await p.click('button.save');        // real mouse events at the element centre
  await p.type('hello'); await p.key('Enter');           // modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift
  await p.waitFor(`!!document.querySelector('.done')`);
  const data = await p.eval(`[...document.querySelectorAll('h2')].map(h => h.textContent)`);
  await p.upload('input[type=file]', ['photo.jpg']);    // no OS file dialog
  await p.screenshot('step.png'); log('done', data);
  await p.close();
}
```
- `p.send(method, params)` sends any raw CDP command to that tab; `cdp.send(...)` sends browser-level ones.
- Events: `await p.send('Page.enable')`, then `await waitEvent('Page.loadEventFired', { sessionId: p.sessionId })`. Events also work through the relay.
- Downloads: `await downloadsTo('out')`. Files arrive named by GUID with no extension. Wait for `Browser.downloadProgress` with `state: 'completed'`, then rename.

## Tab cleanup
- `run` closes every tab the job opened when it finishes, throws, or gets Ctrl+C.
- Tabs a job opens are also recorded in `~/.cdp-opened.json` with the job's PID. If the job is killed outright (timeout, closed terminal), the next `tabs`/`eval`/`run`/`cleanup` closes those tabs. Tabs of jobs still running, and the user's own tabs, are never touched.

## Gotchas
- Synthetic `el.click()` doesn't open file choosers, menus, or some React handlers. Use `p.click()` (real mouse events) or `p.upload()`.
- Some pages (e.g. Google Photos) render nothing while their tab is in the background. Hidden tabs already avoid this; for `visible: true` tabs call `await p.front()` first.
- If `p.click()` times out, the element is probably hidden or zero-size. Take a screenshot and inspect it before retrying.
- A stale `DevToolsActivePort` file stays behind after the browser closes. A connect error after that usually means the browser isn't running.

## Safety
- The connection has full control of the user's logged-in browser. Only do what the user asked.
- Never read, print or export cookies, passwords, tokens or localStorage secrets.
- Ask before anything outward-facing or hard to undo: sending messages, posting, submitting forms, purchases, deleting.
- The relay listens on 127.0.0.1 only and requires the random token in `~/.cdp-relay-token` (`~/.cdp-relay-token-<port>` for another `CDP_RELAY_PORT`), which is deleted on exit. Any process running as the user can still read that file, so don't leave the relay running unattended.
