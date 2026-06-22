#!/usr/bin/env node
/*
 * LiteGram - resource-friendly local Instagram client.
 * Zero-dependency Node server: serves the frontend and proxies
 * Instagram's own web API using your pasted session cookies.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3117;
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const SESSION_FILE = path.join(DATA_DIR, 'session.json');
const SEEN_FILE = path.join(DATA_DIR, 'seen-reels.json');
const HISTORY_FILE = path.join(DATA_DIR, 'reel-history.json');

const IG_BASE = 'https://www.instagram.com';
const IG_APP_ID = '936619743392459';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

// ---------------------------------------------------------------- session

let session = null; // { cookieHeader, csrftoken, dsUserId, userAgent, username }

function loadSession() {
  try {
    session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    session = null;
  }
}

function saveSession() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
}

function clearSession() {
  session = null;
  try {
    fs.unlinkSync(SESSION_FILE);
  } catch {}
}

// ---------------------------------------------------------------- seen reels
// Instagram's "mark seen" endpoints aren't reachable from a web session (they
// 302 to login), so we can't feed its algorithm. Instead we remember which
// reels were watched locally and filter them out of future reel pages, so the
// same clips don't keep reappearing across sessions.

const SEEN_CAP = 8000; // bound the store; drop the oldest beyond this
const HISTORY_CAP = 8000;
let seenReels = new Set();
let seenOrder = [];
// Watch history: a parallel log of { pk, ts } recorded the first time a reel is
// seen. seen-reels.json (pks only) drives feed de-duplication; this adds the
// timestamps that let the History tab group reels by the day they were watched.
// It only fills in going forward — Instagram exposes no view-history of its own.
let historyLog = [];

function loadSeen() {
  try {
    seenOrder = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
    if (!Array.isArray(seenOrder)) seenOrder = [];
  } catch {
    seenOrder = [];
  }
  seenReels = new Set(seenOrder.map(String));
  try {
    historyLog = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (!Array.isArray(historyLog)) historyLog = [];
  } catch {
    historyLog = [];
  }
}

let seenSaveTimer = null;
function saveSeenSoon() {
  if (seenSaveTimer) return;
  seenSaveTimer = setTimeout(() => {
    seenSaveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SEEN_FILE, JSON.stringify(seenOrder));
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(historyLog));
    } catch {}
  }, 2000);
}

function markSeen(pk) {
  pk = String(pk || '');
  if (!pk || seenReels.has(pk)) return;
  seenReels.add(pk);
  seenOrder.push(pk);
  historyLog.push({ pk, ts: Date.now() });
  if (seenOrder.length > SEEN_CAP) {
    const drop = seenOrder.splice(0, seenOrder.length - SEEN_CAP);
    for (const d of drop) seenReels.delete(d);
  }
  if (historyLog.length > HISTORY_CAP) historyLog.splice(0, historyLog.length - HISTORY_CAP);
  saveSeenSoon();
}

/**
 * Accepts either a raw "Cookie:" header string ("a=1; b=2") or lines copied
 * from the DevTools cookie table (name<TAB>value per line).
 */
function parseCookiePaste(text) {
  const map = {};
  const t = String(text || '').trim();
  if (!t) return null;
  if (/[\n\t]/.test(t) && !t.includes('=')) {
    for (const line of t.split(/\r?\n/)) {
      const parts = line.split(/\t+/);
      if (parts.length >= 2 && parts[0].trim()) map[parts[0].trim()] = parts[1].trim();
    }
  } else {
    for (const pair of t.replace(/^cookie:\s*/i, '').split(/;\s*/)) {
      const eq = pair.indexOf('=');
      if (eq > 0) map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  }
  if (!map.sessionid) return null;
  const cookieHeader = Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return { cookieHeader, csrftoken: map.csrftoken || '', dsUserId: map.ds_user_id || '' };
}

// ---------------------------------------------------------------- IG fetch

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function igFetch(pathname, { method = 'GET', form = null, referer = IG_BASE + '/' } = {}) {
  if (!session || !session.cookieHeader) throw new ApiError(401, 'not_configured');
  const headers = {
    'User-Agent': session.userAgent || DEFAULT_UA,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-IG-App-ID': IG_APP_ID,
    'X-ASBD-ID': '129477',
    'X-IG-WWW-Claim': '0',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: IG_BASE,
    Referer: referer,
    Cookie: session.cookieHeader,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  };
  if (session.csrftoken) headers['X-CSRFToken'] = session.csrftoken;
  let body;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(IG_BASE + pathname, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const loginGone =
    res.status === 302 ||
    res.status === 401 ||
    (json && (json.message === 'login_required' || json.message === 'checkpoint_required'));
  if (loginGone) throw new ApiError(401, (json && json.message) || 'login_required');
  if (!json) throw new ApiError(502, `Instagram returned non-JSON (HTTP ${res.status})`);
  if (res.status >= 400) throw new ApiError(res.status, json.message || `HTTP ${res.status}`);
  return json;
}

// ---------------------------------------------------------------- connect
// One-click login: launch the user's installed Chrome/Edge with a debug port
// and an isolated profile, let them log in to Instagram normally, then read
// the session cookies over the Chrome DevTools Protocol and close the window.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let connectState = { state: 'idle', error: null, username: null };
let connectChild = null;

function findBrowser() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(local, 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
          path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function runConnect() {
  const exe = findBrowser();
  if (!exe) {
    throw new Error('No Chrome or Edge installation found — use the manual cookie paste below instead.');
  }
  const port = await freePort();
  const profile = path.join(DATA_DIR, 'browser-profile');
  fs.mkdirSync(profile, { recursive: true });
  connectChild = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=480,920',
      'https://www.instagram.com/',
    ],
    { stdio: 'ignore' }
  );
  connectChild.on('exit', () => (connectChild = null));

  // wait for the debug endpoint to come up; it also reports the browser's UA,
  // which we must capture now (the window may be gone by the end of the flow)
  let wsUrl = null;
  let browserUA = null;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    await sleep(250);
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      wsUrl = j.webSocketDebuggerUrl;
      browserUA = j['User-Agent'] || null;
    } catch {}
  }
  if (!wsUrl) throw new Error('Could not reach the browser debug port.');

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('Debug connection failed.')), { once: true });
  });
  let wsClosed = false;
  ws.addEventListener('close', () => (wsClosed = true));
  const pending = new Map();
  let nextId = 1;
  ws.addEventListener('message', (ev) => {
    try {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    } catch {}
  });
  const cdp = (method, params) =>
    new Promise((resolve, reject) => {
      if (wsClosed) return reject(new Error('window closed'));
      const id = nextId++;
      pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });

  try {
    // poll cookies until a logged-in session appears (or the user gives up)
    const deadline = Date.now() + 5 * 60 * 1000;
    let igCookies = null;
    while (Date.now() < deadline && !wsClosed) {
      const { cookies } = await cdp('Storage.getCookies');
      const ig = cookies.filter((c) => c.domain && c.domain.endsWith('instagram.com'));
      if (ig.some((c) => c.name === 'sessionid' && c.value) && ig.some((c) => c.name === 'ds_user_id' && c.value)) {
        igCookies = ig;
        break;
      }
      await sleep(1500);
    }
    if (!igCookies) {
      if (wsClosed) throw new Error('The login window was closed before login completed.');
      throw new Error('Timed out waiting for login (5 minutes).');
    }

    const map = {};
    for (const c of igCookies) map[c.name] = c.value;
    const prevSession = session;
    session = {
      cookieHeader: igCookies.map((c) => `${c.name}=${c.value}`).join('; '),
      csrftoken: map.csrftoken || '',
      dsUserId: map.ds_user_id || '',
      userAgent: browserUA,
      username: null,
    };
    let me;
    try {
      me = await apiMe();
    } catch (e) {
      session = prevSession; // keep whatever worked before
      throw new Error('Logged in, but Instagram rejected the captured session: ' + e.message);
    }
    session.username = me.username;
    if (!session.dsUserId) session.dsUserId = me.id;
    saveSession();
    await cdp('Browser.close').catch(() => {});
    return me.username;
  } finally {
    try {
      ws.close();
    } catch {}
    // make sure the window is gone even if something above threw
    setTimeout(() => {
      try {
        if (connectChild) connectChild.kill();
      } catch {}
    }, 2000);
  }
}

function startConnect() {
  if (connectState.state === 'waiting') return;
  connectState = { state: 'waiting', error: null, username: null };
  runConnect().then(
    (username) => (connectState = { state: 'done', error: null, username }),
    (e) => (connectState = { state: 'error', error: e.message, username: null })
  );
}

function cancelConnect() {
  try {
    if (connectChild) connectChild.kill();
  } catch {}
}

// ---------------------------------------------------------------- send
// Instagram delivers DMs over a realtime websocket, so the server can't POST
// them. Instead, on an explicit send we briefly drive the logged-in browser
// profile headless: open each thread, type the message, press Enter. Then we
// close the browser and re-sync the (possibly rotated) cookies so the main
// REST session keeps working. Sends are serialized (one browser at a time).

let sendChain = Promise.resolve();
function serializeSend(task) {
  const p = sendChain.then(task, task);
  sendChain = p.catch(() => {});
  return p;
}

async function cdpOpen(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new ApiError(500, 'CDP connection failed')), { once: true });
  });
  const pending = new Map();
  const listeners = new Map(); // CDP event method -> Set of callbacks
  let nextId = 1;
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method && listeners.has(m.method)) {
      for (const cb of listeners.get(m.method)) { try { cb(m.params); } catch {} }
    }
  });
  return {
    call: (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      }),
    on: (method, cb) => {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(cb);
    },
    close: () => { try { ws.close(); } catch {} },
  };
}

const COMPOSER_SEL =
  'div[contenteditable="true"][role="textbox"], div[aria-label^="Message"][contenteditable="true"], textarea[placeholder^="Message"], textarea';

async function sendOneThread(page, threadId, text, { dryRun = false } = {}) {
  await page.call('Page.navigate', { url: `${IG_BASE}/direct/t/${encodeURIComponent(threadId)}/` });
  let focused = false;
  for (let i = 0; i < 45 && !focused; i++) {
    await sleep(400);
    const r = await page.call('Runtime.evaluate', {
      expression: `(()=>{const t=document.querySelector('${COMPOSER_SEL}');if(t){t.focus();return true;}return false;})()`,
      returnByValue: true,
    });
    focused = !!(r.result && r.result.value);
  }
  if (!focused) throw new Error('message box did not load');
  await sleep(350);
  await page.call('Input.insertText', { text });
  await sleep(300);
  // confirm the text landed in the composer
  const check = await page.call('Runtime.evaluate', {
    expression: `(()=>{const t=document.querySelector('${COMPOSER_SEL}');if(!t)return '';return (t.value!=null?t.value:t.textContent)||'';})()`,
    returnByValue: true,
  });
  const got = (check.result && String(check.result.value)) || '';
  if (!got.trim()) throw new Error('could not type into message box');
  if (dryRun) {
    // verify the mechanism without actually sending: clear the box, don't press Enter
    await page.call('Runtime.evaluate', {
      expression: `(()=>{const t=document.querySelector('${COMPOSER_SEL}');if(t){if(t.value!=null)t.value='';else t.textContent='';}})()`,
    });
    return { typed: got.slice(0, 40) };
  }
  const composerEmpty = async () => {
    const r = await page.call('Runtime.evaluate', {
      expression: `(()=>{const t=document.querySelector('${COMPOSER_SEL}');if(!t)return 'x';return (t.value!=null?t.value:t.textContent)||'';})()`,
      returnByValue: true,
    });
    return r.result && !String(r.result.value).trim();
  };

  // Enter submits in the Instagram DM composer (Shift+Enter is a newline).
  for (const type of ['keyDown', 'keyUp']) {
    await page.call('Input.dispatchKeyEvent', {
      type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
  }
  for (let i = 0; i < 12; i++) {
    await sleep(300);
    if (await composerEmpty()) return { sent: true };
  }
  // Fallback: some layouts show an explicit "Send" button instead.
  await page.call('Runtime.evaluate', {
    expression: `(()=>{const b=[...document.querySelectorAll('div[role="button"],button')].find(e=>e.textContent.trim()==='Send'&&e.offsetParent);if(b){b.click();return true;}return false;})()`,
    returnByValue: true,
  });
  for (let i = 0; i < 12; i++) {
    await sleep(300);
    if (await composerEmpty()) return { sent: true };
  }
  throw new Error('message may not have sent (composer never cleared)');
}

// Launch a headless browser on the logged-in profile, hand a page CDP client to
// `fn`, then re-sync any rotated cookies into the stored REST session.
async function withBrowserPage(fn) {
  const exe = findBrowser();
  if (!exe) throw new ApiError(500, 'No Chrome/Edge installation found.');
  if (!session || !session.cookieHeader) throw new ApiError(401, 'not_configured');
  const port = await freePort();
  const profile = path.join(DATA_DIR, 'browser-profile');
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      '--window-size=900,1200', // tall enough for the emoji picker grid to render
    ],
    { stdio: 'ignore' }
  );
  let pageCdp = null;
  let browserWsUrl = null;
  try {
    let pageWs = null;
    for (let i = 0; i < 80 && !pageWs; i++) {
      await sleep(250);
      try {
        const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        browserWsUrl = ver.webSocketDebuggerUrl;
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page) pageWs = page.webSocketDebuggerUrl;
      } catch {}
    }
    if (!pageWs) throw new ApiError(500, 'Could not reach the browser.');
    pageCdp = await cdpOpen(pageWs);
    await pageCdp.call('Page.enable');
    await pageCdp.call('Runtime.enable');

    const result = await fn(pageCdp);

    // re-sync cookies: launching the browser may have rotated the sessionid,
    // which would otherwise leave the stored REST session stale.
    if (browserWsUrl) {
      try {
        const bcdp = await cdpOpen(browserWsUrl);
        const { cookies } = await bcdp.call('Storage.getCookies');
        const ig = cookies.filter((c) => c.domain && c.domain.endsWith('instagram.com'));
        if (ig.some((c) => c.name === 'sessionid' && c.value)) {
          const map = {};
          for (const c of ig) map[c.name] = c.value;
          session.cookieHeader = ig.map((c) => `${c.name}=${c.value}`).join('; ');
          if (map.csrftoken) session.csrftoken = map.csrftoken;
          if (map.ds_user_id) session.dsUserId = map.ds_user_id;
          saveSession();
        }
        bcdp.close();
      } catch {}
    }
    return result;
  } finally {
    if (pageCdp) pageCdp.close();
    setTimeout(() => { try { child.kill(); } catch {} }, 800);
  }
}

async function browserSend(items, opts = {}) {
  // items: [{ threadId, text }]
  return withBrowserPage(async (page) => {
    const results = [];
    for (const it of items) {
      try {
        const r = await sendOneThread(page, it.threadId, it.text, opts);
        results.push({ threadId: it.threadId, ok: true, ...r });
      } catch (e) {
        results.push({ threadId: it.threadId, ok: false, error: e.message });
      }
    }
    return results;
  });
}

// Real-mouse helpers (IG's hover/react handlers ignore synthetic .click()).
async function mouseMove(page, x, y) {
  await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
}
async function mouseClick(page, x, y) {
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
async function evalVal(page, expr) {
  return (await page.call('Runtime.evaluate', { expression: expr, returnByValue: true })).result.value;
}

// React to a reel/clip shared in a DM. clipFromNewest = index of the target
// among the thread's Clip bubbles counted from the newest (0 = latest reel).
async function reactToClip(page, threadId, emoji, clipFromNewest, { dryRun = false } = {}) {
  await page.call('Page.navigate', { url: `${IG_BASE}/direct/t/${encodeURIComponent(threadId)}/` });
  let ready = false;
  for (let i = 0; i < 45 && !ready; i++) {
    await sleep(400);
    const n = await evalVal(page, `[...document.querySelectorAll('title')].filter(t=>t.textContent.trim()==='Clip').length`);
    if (n > 0) ready = true;
  }
  if (!ready) throw new Error('no reel messages found in this chat');
  await sleep(800);

  const box = await evalVal(page, `(()=>{
    const titles=[...document.querySelectorAll('title')].filter(t=>t.textContent.trim()==='Clip');
    const bubbles=titles.map(t=>{const s=t.closest('svg');return s?s.closest('div'):t.parentElement;}).filter(Boolean);
    bubbles.sort((a,b)=>a.getBoundingClientRect().top-b.getBoundingClientRect().top); // oldest -> newest
    const target=bubbles[bubbles.length-1-${Number(clipFromNewest) || 0}]||bubbles[bubbles.length-1];
    if(!target) return null;
    target.scrollIntoView({block:'center'});
    const r=target.getBoundingClientRect();
    return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});
  })()`);
  if (!box) throw new Error('could not locate the reel message');
  const b = JSON.parse(box);
  await sleep(700);

  // hovering can be flaky — re-hover and retry until the React button appears
  const findReactBtn = `(()=>{
    const cands=[...document.querySelectorAll('[aria-label^="React to message"]')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>0);
    if(!cands.length) return null;
    cands.sort((a,c)=>Math.abs(a.top-${b.y})-Math.abs(c.top-${b.y}));
    const r=cands[0]; return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});
  })()`;
  let rbtnBox = null;
  for (let i = 0; i < 4 && !rbtnBox; i++) {
    await mouseMove(page, b.x + 40, b.y + 60); // move away first so re-entry fires hover
    await sleep(200);
    await mouseMove(page, b.x, b.y);
    await sleep(1100);
    rbtnBox = await evalVal(page, findReactBtn);
  }
  if (!rbtnBox) throw new Error('react button did not appear');
  const rb = JSON.parse(rbtnBox);
  await mouseClick(page, rb.x, rb.y);
  await sleep(1600);

  // exact-match locator for an emoji rendered as a leaf text element on screen.
  // Matches the emoji as-is and with the VS16 (️) presentation selector
  // stripped, so '❤️' and '❤' both resolve.
  const locate = (em) => `(()=>{
    const want=${JSON.stringify(em)}; const bare=want.replace(/\\uFE0F/g,'');
    for(const e of document.querySelectorAll('*')){
      const t=(e.textContent||'').trim();
      if(t!==want && t.replace(/\\uFE0F/g,'')!==bare) continue;
      if([...e.children].some(c=>(c.textContent||'').trim()===t)) continue;
      const r=e.getBoundingClientRect();
      if(r.width<8||r.width>80||r.bottom<0||r.top>window.innerHeight) continue;
      return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});
    }
    return null;
  })()`;

  // 1) try the quick-react tray (❤️ 😂 😮 😢 😡 👍)
  let pos = await evalVal(page, locate(emoji));
  // 2) otherwise open the full "Choose an emoji" picker and find it in the grid
  if (!pos) {
    const ceBox = await evalVal(page, `(()=>{const e=[...document.querySelectorAll('[aria-label]')].find(x=>/choose an emoji/i.test(x.getAttribute('aria-label'))&&x.getBoundingClientRect().width>0);if(!e)return null;const r=e.getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});})()`);
    if (!ceBox) throw new Error('emoji picker not available');
    const ce = JSON.parse(ceBox);
    await mouseClick(page, ce.x, ce.y);
    await sleep(1600);
    // scroll the emoji-grid container down, re-checking for the target each pass.
    // The grid is virtualized, so we find the scrollable div holding the most
    // emoji and bump its scrollTop.
    const scrollGrid = `(()=>{
      const isEmoji=(e)=>{const t=(e.textContent||'').trim();return t.length>0&&t.length<=8&&/\\p{Extended_Pictographic}/u.test(t)&&![...e.children].some(c=>(c.textContent||'').trim()===t);};
      let best=null,bestN=0;
      for(const sc of document.querySelectorAll('div')){
        if(sc.scrollHeight<=sc.clientHeight+40) continue;
        const oy=getComputedStyle(sc).overflowY; if(oy!=='auto'&&oy!=='scroll') continue;
        let n=0; for(const e of sc.querySelectorAll('*')){ if(isEmoji(e)){n++; if(n>12)break;} }
        if(n>bestN){bestN=n;best=sc;}
      }
      if(!best) return false;
      const before=best.scrollTop; best.scrollTop=Math.min(best.scrollHeight, before+Math.round(best.clientHeight*0.85));
      return best.scrollTop!==before;
    })()`;
    for (let i = 0; i < 24 && !pos; i++) {
      pos = await evalVal(page, locate(emoji));
      if (pos) break;
      const moved = await evalVal(page, scrollGrid);
      await sleep(380);
      if (!moved && i > 1) break; // reached the bottom of the grid
    }
  }
  if (!pos) throw new Error('couldn’t find “' + emoji + '” in Instagram’s reaction picker');
  if (dryRun) return { opened: true }; // verified we can reach the emoji, without reacting
  const eb = JSON.parse(pos);
  await mouseClick(page, eb.x, eb.y);
  await sleep(1500);
  return { reacted: true };
}

async function apiReact(threadId, emoji, clipFromNewest, dryRun) {
  return serializeSend(() => withBrowserPage((page) => reactToClip(page, threadId, emoji, clipFromNewest, { dryRun })));
}

// ---------------------------------------------------------------- slimming
// Strip IG's enormous media objects down to just what the UI needs, so the
// frontend holds kilobytes instead of megabytes of JSON.

function pickImage(m) {
  const c = m.image_versions2 && m.image_versions2.candidates;
  if (c && c.length) return c[0].url;
  return m.display_url || null;
}

function slimMedia(m) {
  if (!m || !m.media_type) return null;
  const mt = m.media_type;
  const out = {
    pk: String(m.pk || m.id || ''),
    ownerId: String((m.user && m.user.pk) || m.owner_id || (m.id && String(m.id).includes('_') ? String(m.id).split('_')[1] : '') || ''),
    code: m.code || null,
    type: mt === 2 ? 'video' : mt === 8 ? 'carousel' : 'image',
    productType: m.product_type || null, // 'clips' => reel
    caption: (m.caption && m.caption.text) || '',
    likes: m.like_count != null ? m.like_count : null,
    comments: m.comment_count != null ? m.comment_count : null,
    views: m.play_count ?? m.ig_play_count ?? m.view_count ?? null,
    takenAt: m.taken_at || null,
    liked: !!m.has_liked,
    saved: !!(m.has_viewer_saved || (m.saved_collection_ids && m.saved_collection_ids.length)),
    user: m.user
      ? {
          username: m.user.username,
          fullName: m.user.full_name || '',
          pic: m.user.profile_pic_url || '',
        }
      : null,
    image: pickImage(m),
    video: (m.video_versions && m.video_versions[0] && m.video_versions[0].url) || null,
    width: (m.original_width || (m.video_versions && m.video_versions[0] && m.video_versions[0].width)) || null,
    height: (m.original_height || (m.video_versions && m.video_versions[0] && m.video_versions[0].height)) || null,
  };
  if (mt === 8 && Array.isArray(m.carousel_media)) {
    out.children = m.carousel_media.map(slimMedia).filter(Boolean);
    if (!out.image && out.children.length) out.image = out.children[0].image;
  }
  if (!out.pk) return null;
  return out;
}

/** Recursively harvest media objects out of arbitrarily-shaped IG responses. */
function collectMedias(node, out, seen, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (Array.isArray(node)) {
    for (const n of node) collectMedias(n, out, seen, depth + 1);
    return;
  }
  if (node.media_type && (node.image_versions2 || node.video_versions || node.carousel_media)) {
    const s = slimMedia(node);
    if (s && !seen.has(s.pk)) {
      seen.add(s.pk);
      out.push(s);
    }
    return;
  }
  for (const v of Object.values(node)) collectMedias(v, out, seen, depth + 1);
}

// ---------------------------------------------------------------- features

async function apiMe() {
  // accounts/current_user is dead on the web API (returns "useragent mismatch"
  // to everyone) — look ourselves up by id, or via the inbox viewer field.
  if (session && session.dsUserId) {
    const data = await igFetch(`/api/v1/users/${session.dsUserId}/info/`);
    const u = data.user || {};
    return { username: u.username, fullName: u.full_name, pic: u.profile_pic_url, id: String(u.pk || '') };
  }
  const data = await igFetch('/api/v1/direct_v2/inbox/?limit=1&thread_message_limit=1');
  const v = data.viewer || {};
  return { username: v.username, fullName: v.full_name, pic: v.profile_pic_url, id: String(v.pk || '') };
}

async function apiReels(pagingToken) {
  // clips/home is 404 on the web API; clips/discover is what works. We page
  // through it, dropping already-watched reels, until we have a few fresh ones.
  let token = pagingToken || '';
  let more = true;
  const fresh = [];
  for (let page = 0; page < 6 && more && fresh.length < 6; page++) {
    const data = await igFetch('/api/v1/clips/discover/', {
      method: 'POST',
      form: { page_size: '12', max_id: token },
      referer: IG_BASE + '/reels/',
    });
    const items = [];
    collectMedias(data.items || [], items, new Set());
    for (const m of items) {
      if (m.video && !seenReels.has(m.pk)) fresh.push(m);
    }
    const pi = data.paging_info || {};
    token = pi.max_id || data.next_max_id || '';
    more = pi.more_available != null ? pi.more_available : !!token;
    if (!token) {
      more = false;
      break;
    }
  }
  return { items: fresh, token: token || null, more };
}

async function apiTimeline(maxId) {
  const form = { is_pull_to_refresh: '0' };
  if (maxId) form.max_id = maxId;
  const data = await igFetch('/api/v1/feed/timeline/', { method: 'POST', form });
  const items = [];
  for (const fi of data.feed_items || []) {
    // organic posts sit at the top level; "Suggested for you" posts (which is
    // most of a modern home feed) are wrapped in explore_story
    let m = fi.media_or_ad;
    let suggested = false;
    if (!m && fi.explore_story) {
      m = fi.explore_story.media_or_ad;
      suggested = true;
    }
    if (!m || !m.code || m.injected || m.ad_id) continue; // skip ads
    const s = slimMedia(m);
    if (s) {
      s.suggested = suggested;
      items.push(s);
    }
  }
  return { items, token: data.next_max_id || null, more: !!data.more_available };
}

async function apiExplore(maxId) {
  const qs = new URLSearchParams({
    include_fixed_destinations: 'true',
    is_nonpersonalized_explore: 'false',
    max_id: maxId || '',
    module: 'explore_popular',
    omit_cover_media: 'false',
  });
  const data = await igFetch('/api/v1/discover/web/explore_grid/?' + qs, {
    referer: IG_BASE + '/explore/',
  });
  const items = [];
  const seen = new Set();
  collectMedias(data.sectional_items || data, items, seen);
  return { items, token: data.next_max_id || null, more: data.more_available !== false && !!data.next_max_id };
}

// Instagram shortcode -> numeric media pk (URL-safe base64, big-endian).
const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function codeToPk(code) {
  let n = 0n;
  for (const ch of String(code || '')) {
    const i = SHORTCODE_ALPHABET.indexOf(ch);
    if (i < 0) return null;
    n = n * 64n + BigInt(i);
  }
  return n > 0n ? n.toString() : null;
}

const isReelMedia = (m) => m && (m.productType === 'clips' || (m.type === 'video' && !m.children));

async function apiSaved(maxId) {
  // feed/saved/posts is the web saved feed (which is overwhelmingly reels); we
  // page it and keep only the video/reel items. Each item arrives as { media }.
  const qs = new URLSearchParams({ max_id: maxId || '' });
  const data = await igFetch('/api/v1/feed/saved/posts/?' + qs, { referer: IG_BASE + '/' });
  const items = [];
  const seen = new Set();
  collectMedias(data.items || [], items, seen);
  return {
    items: items.filter(isReelMedia),
    token: data.more_available ? data.next_max_id || null : null,
    more: !!data.more_available && !!data.next_max_id,
  };
}

// Re-fetch a single media by pk (used to replay reels in History/Liked, whose
// signed URLs expire). Small TTL cache so scrolling back doesn't re-hit the API.
const mediaCache = new Map(); // pk -> { item, at }
const MEDIA_TTL = 30 * 60 * 1000;
async function apiMedia(pk) {
  pk = String(pk || '');
  if (!pk) throw new ApiError(400, 'missing pk');
  const hit = mediaCache.get(pk);
  if (hit && Date.now() - hit.at < MEDIA_TTL) return { item: hit.item };
  const data = await igFetch(`/api/v1/media/${encodeURIComponent(pk)}/info/`);
  const m = (data.items && data.items[0]) || null;
  const item = m ? slimMedia(m) : null;
  if (!item) throw new ApiError(404, 'media unavailable');
  mediaCache.set(pk, { item, at: Date.now() });
  if (mediaCache.size > 600) mediaCache.delete(mediaCache.keys().next().value);
  return { item };
}

// Locally-reconstructed watch history, newest-first, paginated by index.
function apiHistory(offset, limit) {
  const off = Math.max(0, Number(offset) || 0);
  const lim = Math.min(60, Math.max(1, Number(limit) || 30));
  const total = historyLog.length;
  const slice = [];
  for (let i = total - 1 - off; i >= 0 && slice.length < lim; i--) slice.push(historyLog[i]);
  const next = off + slice.length;
  return { items: slice, total, offset: next, more: next < total };
}

async function apiLike(pk, ownerId, on) {
  const verb = on ? 'like' : 'unlike';
  const fullId = ownerId ? `${pk}_${ownerId}` : pk;
  // The web like route works for liking, but its unlike counterpart was removed
  // (web unlike now goes through GraphQL). We try the web route, then the mobile
  // media route as a fallback. The mobile route isn't authorized for a web
  // session and answers unauthenticated endpoints with a login redirect — that
  // is a per-endpoint quirk, NOT real session death, so we must never surface it
  // as 401 (doing so would wrongly log the user out).
  const attempts = [
    { path: `/api/v1/web/likes/${encodeURIComponent(pk)}/${verb}/`, form: {}, trustAuth: true },
    {
      path: `/api/v1/media/${encodeURIComponent(fullId)}/${verb}/`,
      form: { media_id: fullId, container_module: 'feed_timeline', radio_type: 'wifi-none' },
      trustAuth: false,
    },
  ];
  let lastErr = null;
  for (const a of attempts) {
    try {
      const data = await igFetch(a.path, { method: 'POST', form: a.form });
      if (data.status === 'ok') return { ok: true };
      lastErr = new ApiError(502, `${verb} failed`);
    } catch (e) {
      // Only the web route's auth signal is trustworthy.
      if (e.status === 401 && a.trustAuth) throw e;
      lastErr = e.status === 401 ? new ApiError(502, `${verb} not available via this endpoint`) : e;
    }
  }
  // Unlike has no working REST route on web sessions; say so clearly.
  if (verb === 'unlike') {
    throw new ApiError(
      501,
      "Instagram no longer supports un-liking through this client's API (web sessions must un-like via GraphQL). The like itself worked."
    );
  }
  throw lastErr;
}

async function apiSave(pk, on) {
  const data = await igFetch(`/api/v1/web/save/${encodeURIComponent(pk)}/${on ? 'save' : 'unsave'}/`, {
    method: 'POST',
    form: {},
  });
  if (data.status !== 'ok') throw new ApiError(502, 'save failed');
  return { ok: true };
}

/** A GIF comment carries a giphy_media_info with a looping mp4 (and/or webp). */
function pickGif(info) {
  const img = info && info.images && (info.images.fixed_height || info.images.fixed_width || info.images.original);
  if (!img) return null;
  return {
    mp4: img.mp4 || null,
    webp: img.webp || img.url || null,
    width: img.width || null,
    height: img.height || null,
  };
}

/**
 * Photo comments (a 2026 feature). Instagram does NOT serve the image to web
 * sessions — `media_comment_info` arrives as just `{placeholder_text:"Photo
 * unavailable"}` (verified against REST + the desktop site's own GraphQL, which
 * omits the photo entirely). We surface a placeholder so the row isn't blank,
 * and opportunistically render a real image if IG ever starts including one
 * (image_versions2.candidates / images / a bare url — covered defensively).
 */
function pickPhoto(info) {
  if (!info) return null;
  const cands = info.image_versions2 && info.image_versions2.candidates;
  const fromCands = cands && cands.length ? cands[0].url : null;
  const fromImages = info.images && (info.images.fixed_height || info.images.original);
  const url = fromCands || (fromImages && (fromImages.url || fromImages.webp)) || info.url || null;
  return {
    url,
    placeholder: !url ? info.placeholder_text || 'Photo' : null,
  };
}

/** Shared shape for a comment or a reply sent to the frontend. */
function slimComment(c) {
  return {
    pk: String(c.pk || ''),
    user: c.user ? { username: c.user.username, pic: c.user.profile_pic_url || '' } : null,
    text: c.text || '',
    gif: pickGif(c.giphy_media_info),
    photo: pickPhoto(c.media_comment_info),
    likes: c.comment_like_count || 0,
    replies: c.child_comment_count || 0,
    ts: c.created_at ? c.created_at * 1000 : null,
  };
}

async function apiComments(pk, cursor) {
  const qs = new URLSearchParams({ can_support_threading: 'true', permalink_enabled: 'false' });
  if (cursor) qs.set('min_id', cursor);
  const data = await igFetch(`/api/v1/media/${encodeURIComponent(pk)}/comments/?` + qs);
  const next = data.next_min_id || data.next_max_id || null;
  return {
    count: data.comment_count != null ? data.comment_count : null,
    comments: (data.comments || []).map(slimComment),
    cursor: next,
    more: !!next && !!(data.has_more_comments || data.has_more_headload_comments),
  };
}

// Threaded replies (child comments) for one parent comment. Paginated via
// next_max_child_cursor / has_more_tail_child_comments.
async function apiReplies(mediaPk, commentPk, cursor) {
  const qs = new URLSearchParams();
  if (cursor) qs.set('max_id', cursor);
  const data = await igFetch(
    `/api/v1/media/${encodeURIComponent(mediaPk)}/comments/${encodeURIComponent(commentPk)}/child_comments/?` + qs
  );
  const next = data.next_max_child_cursor || data.next_max_id || null;
  return {
    replies: (data.child_comments || []).map(slimComment),
    cursor: next,
    more: !!next && data.has_more_tail_child_comments !== false,
  };
}

// Pull an Instagram reel/post shortcode out of a permalink (used to turn a
// plain link message — e.g. a reel shared by typing its URL — into a reel card).
function permalinkCode(url) {
  const m = /instagram\.com\/(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/.exec(url || '');
  if (!m) return null;
  return { kind: m[1] === 'p' ? 'p' : 'reel', code: m[2] };
}

function summarizeDmItem(it) {
  if (!it) return '';
  switch (it.item_type) {
    case 'text':
      return permalinkCode(it.text) ? '🎬 Reel' : (it.text || '');
    case 'like':
      return '❤️';
    case 'link':
      return permalinkCode((it.link && it.link.text) || '') ? '🎬 Reel' : ((it.link && it.link.text) || '[link]');
    case 'media':
      return '[photo/video]';
    case 'media_share':
      return '[shared a post]';
    case 'clip':
      return '[shared a reel]';
    case 'reel_share':
      return '[story reply] ' + ((it.reel_share && it.reel_share.text) || '');
    case 'animated_media':
      return '[GIF]';
    case 'action_log':
      return (it.action_log && it.action_log.description) || '';
    default:
      return '[' + (it.item_type || 'message') + ']';
  }
}

function slimDmMessage(it) {
  const m = {
    id: it.item_id,
    uid: String(it.user_id || ''),
    ts: it.timestamp ? Math.floor(it.timestamp / 1000) : null, // µs -> ms
    type: it.item_type,
    text: null,
    media: null,
    link: null,
    reel: null, // { code, pk, kind } when a link/text message is an IG permalink
    system: false,
  };
  switch (it.item_type) {
    case 'text': {
      // a message that is just a reel/post permalink -> render it as a reel card
      const pl = /^\s*https?:\/\/\S+\s*$/.test(it.text || '') && permalinkCode(it.text);
      if (pl) m.reel = { code: pl.code, pk: codeToPk(pl.code), kind: pl.kind };
      else m.text = it.text;
      break;
    }
    case 'like':
      m.text = '❤️';
      break;
    case 'link': {
      const url = (it.link && it.link.text) || (it.link && it.link.link_context && it.link.link_context.link_url) || '';
      const pl = permalinkCode(url);
      if (pl) {
        m.reel = { code: pl.code, pk: codeToPk(pl.code), kind: pl.kind };
      } else {
        m.text = it.link && it.link.text;
        m.link = (it.link && it.link.link_context && it.link.link_context.link_url) || url || null;
      }
      break;
    }
    case 'media':
      m.media = slimMedia(it.media);
      break;
    case 'media_share':
      m.media = slimMedia(it.media_share);
      break;
    case 'clip':
      m.media = slimMedia(it.clip && it.clip.clip);
      break;
    case 'reel_share':
      m.text = it.reel_share && it.reel_share.text;
      m.media = slimMedia(it.reel_share && it.reel_share.media);
      break;
    case 'animated_media': {
      const img = it.animated_media && it.animated_media.images && it.animated_media.images.fixed_height;
      if (img) m.media = { pk: it.item_id, type: 'image', image: img.url, code: null };
      break;
    }
    case 'action_log':
      m.text = it.action_log && it.action_log.description;
      m.system = true;
      break;
    case 'placeholder':
      m.text = (it.placeholder && it.placeholder.message) || '[unavailable]';
      m.system = true;
      break;
    default: {
      // xma_* and other newer share formats: salvage a label and any deep link
      const xma = it.xma_share || it.generic_xma || (Array.isArray(it.xma) && it.xma[0]);
      m.text = '[' + (it.item_type || 'message') + ']';
      if (xma && xma.target_url) m.link = xma.target_url;
      m.system = !xma;
    }
  }
  // who reacted with what (emoji reactions + legacy heart likes)
  const r = it.reactions || {};
  m.reactions = [
    ...(r.emojis || []).map((e) => ({ emoji: e.emoji, uid: String(e.sender_id) })),
    ...(r.likes || []).map((l) => ({ emoji: '❤️', uid: String(l.sender_id) })),
  ];
  return m;
}

async function apiInbox(cursor) {
  const qs = new URLSearchParams({
    persistentBadging: 'true',
    folder: '',
    limit: '20',
    thread_message_limit: '1',
  });
  if (cursor) qs.set('cursor', cursor);
  const data = await igFetch('/api/v1/direct_v2/inbox/?' + qs, { referer: IG_BASE + '/direct/inbox/' });
  const inbox = data.inbox || {};
  const threads = (inbox.threads || []).map((t) => ({
    id: t.thread_id,
    title: t.thread_title || '',
    group: !!t.is_group,
    users: (t.users || []).map((u) => ({
      id: String(u.pk),
      username: u.username,
      pic: u.profile_pic_url || '',
    })),
    last: summarizeDmItem(t.last_permanent_item),
    ts: t.last_permanent_item && t.last_permanent_item.timestamp
      ? Math.floor(t.last_permanent_item.timestamp / 1000)
      : null,
    unread: !!t.read_state,
  }));
  return {
    threads,
    cursor: inbox.oldest_cursor || null,
    more: !!inbox.has_older,
    viewerId: data.viewer ? String(data.viewer.pk) : (session.dsUserId || null),
  };
}

async function apiThread(id, cursor) {
  const qs = new URLSearchParams({ limit: '30' });
  if (cursor) qs.set('cursor', cursor);
  const data = await igFetch(`/api/v1/direct_v2/threads/${encodeURIComponent(id)}/?` + qs, {
    referer: IG_BASE + '/direct/inbox/',
  });
  const t = data.thread || {};
  const users = {};
  for (const u of t.users || []) users[String(u.pk)] = { username: u.username, pic: u.profile_pic_url || '' };
  const messages = (t.items || []).map(slimDmMessage).reverse(); // oldest first
  return {
    id: t.thread_id,
    title: t.thread_title || '',
    users,
    messages,
    cursor: t.oldest_cursor || null,
    more: !!t.has_older,
    viewerId: t.viewer_id ? String(t.viewer_id) : (session.dsUserId || null),
  };
}

// DM sending and reel-sharing both go through the headless browser (see the
// "send" section above), because Instagram's web app delivers messages over a
// realtime socket rather than a REST endpoint.

async function apiSendText(threadId, text, dryRun) {
  const results = await serializeSend(() => browserSend([{ threadId, text }], { dryRun }));
  if (!results[0].ok) throw new ApiError(502, 'Send failed: ' + results[0].error);
  return { ok: true };
}

async function apiShareLink(threadIds, link, text, dryRun) {
  const message = (text ? text.trim() + '\n' : '') + link;
  const results = await serializeSend(() =>
    browserSend(threadIds.map((threadId) => ({ threadId, text: message })), { dryRun })
  );
  const sent = results.filter((r) => r.ok).length;
  if (!sent) throw new ApiError(502, 'Share failed: ' + ((results[0] && results[0].error) || 'unknown'));
  return { ok: true, sent, failed: results.length - sent };
}

// Liked reels: Instagram killed the web liked-feed REST endpoint (it 400s with
// the same "useragent mismatch" as its other dead web routes), so the only way
// in is the "Your activity > Likes" page in the headless browser. That page is
// deliberately scrape-hostile: the grid tiles have no permalinks, expose no
// media object in their React props, and the like list isn't in any capturable
// XHR or the server-rendered HTML. The ONE reliable signal is that clicking a
// tile navigates the page to the real post (/p/<code>/ or /reel/<code>/). So we
// click each tile, read the shortcode out of the URL, go back, and repeat. Then
// we decode each shortcode to a pk and re-fetch it via media/info (apiMedia),
// keeping only the reels — yielding liked reels with fresh, playable URLs.
const LIKES_URL = `${IG_BASE}/your_activity/interactions/likes/`;
const LIKED_MAX_TILES = 24; // hard cap on tiles scanned in one pass (~4s/tile)

// Persistent liked-reels cache. We store only { code, pk } per reel (signed
// media URLs expire, so thumbnails/videos are re-fetched on demand) plus
// `lastSeenCode` = the newest liked POST (reel or photo) seen on the last pass.
// An incremental update scans newest-first and stops the moment it reaches
// lastSeenCode, so after the first build it only pulls in genuinely-new likes.
const LIKED_STORE_FILE = path.join(DATA_DIR, 'liked-reels.json');
let likedStore = { lastSeenCode: null, reels: [] }; // reels newest-first
function loadLikedStore() {
  try {
    const j = JSON.parse(fs.readFileSync(LIKED_STORE_FILE, 'utf8'));
    if (j && Array.isArray(j.reels)) likedStore = { lastSeenCode: j.lastSeenCode || null, reels: j.reels };
  } catch {}
}
function saveLikedStore() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(LIKED_STORE_FILE, JSON.stringify(likedStore)); } catch {}
}

// Click the "Continue as <user>" re-auth interstitial that the activity pages
// sometimes show, using a real mouse event (Instagram ignores synthetic clicks).
async function passContinueWall(page) {
  const box = await evalVal(page, `(()=>{const b=[...document.querySelectorAll('button,div[role=button],a')].find(e=>e.textContent.trim()==='Continue'&&e.offsetParent);if(!b)return null;b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});})()`);
  if (!box) return false;
  const b = JSON.parse(box);
  await mouseMove(page, b.x, b.y);
  await mouseClick(page, b.x, b.y);
  await sleep(6000);
  return true;
}

// The scrape is slow (clicking through likes one at a time), so it runs as a
// background job the frontend polls for progress; new reels are prepended to
// the store as they're found.
let likedJob = { state: 'idle', scanned: 0, total: LIKED_MAX_TILES, foundNew: 0, error: null, at: 0 };

function startLikedJob(full) {
  if (likedJob.state === 'running') return;
  likedJob = { state: 'running', scanned: 0, total: LIKED_MAX_TILES, foundNew: 0, error: null, at: Date.now() };
  runLikedUpdate(!!full)
    .then((n) => { likedJob = { ...likedJob, state: 'done', foundNew: n, at: Date.now() }; })
    .catch((e) => { likedJob = { ...likedJob, state: 'error', error: (e && e.message) || 'Liked scrape failed', at: Date.now() }; });
}

async function runLikedUpdate(full) {
  if (full) { likedStore = { lastSeenCode: null, reels: [] }; saveLikedStore(); }
  const stopCode = likedStore.lastSeenCode;          // where the last pass got to
  const baseReels = likedStore.reels.slice();        // already-cached reels (newest-first)
  const baseCodes = new Set(baseReels.map((r) => r.code));
  const newReels = []; // newest-first, this pass only
  let newest = null;   // first liked post code seen this pass -> next lastSeenCode

  await serializeSend(() =>
    withBrowserPage(async (page) => {
      await page.call('Page.navigate', { url: LIKES_URL });
      await sleep(4000);
      await passContinueWall(page);
      let ready = false;
      for (let i = 0; i < 40 && !ready; i++) {
        await sleep(400);
        ready = await evalVal(page, `location.pathname.includes('your_activity') && document.querySelectorAll('img').length > 4`);
      }
      if (!ready) throw new ApiError(502, 'Could not open your Likes page (try reconnecting Instagram in Settings).');

      for (let i = 0; i < LIKED_MAX_TILES; i++) {
        // clicking a tile navigated us to the post; make sure we're back on the grid
        const onGrid = await evalVal(page, `location.pathname.includes('your_activity')`);
        if (!onGrid) { await page.call('Page.navigate', { url: LIKES_URL }); await sleep(3000); }
        await evalVal(page, `window.scrollTo(0,0)`);
        await sleep(300);
        // grid is newest-first and stable across back-navigation, so clicking the
        // i-th thumbnail each pass walks down the list
        const tbox = await evalVal(page, `(()=>{
          const imgs=[...document.querySelectorAll('img')].filter(i=>{const r=i.getBoundingClientRect();return r.width>60&&r.height>60&&r.top>80;});
          const t=imgs[${i}]; if(!t) return null; const r=t.getBoundingClientRect();
          return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});
        })()`);
        if (!tbox) break; // ran out of tiles
        const b = JSON.parse(tbox);
        await mouseMove(page, b.x, b.y);
        await mouseClick(page, b.x, b.y);
        await sleep(1800);
        const href = await evalVal(page, `location.href`);
        const mm = href.match(/\/(?:p|reel)\/([^/?#]+)/);
        await evalVal(page, `history.back()`);
        likedJob.scanned = i + 1;
        if (!mm) { await sleep(1400); continue; }
        const code = mm[1];
        if (newest === null) newest = code; // newest liked post this pass
        // reached where we left off last time -> everything below is already cached
        if (stopCode && code === stopCode) break;
        // resolve & keep if it's a reel we don't already have
        if (!baseCodes.has(code) && !newReels.some((n) => n.code === code)) {
          const pk = codeToPk(code);
          if (pk) {
            try {
              const { item } = await apiMedia(pk);
              if (isReelMedia(item)) {
                newReels.push({ code, pk }); // newest-first
                // surface live so new reels appear in the UI as they're found
                likedStore.reels = newReels.concat(baseReels);
                likedJob.foundNew = newReels.length;
              }
            } catch {}
          }
        }
        await sleep(1400);
      }
    })
  );
  // finalize (new reels prepended, newest-first) and persist
  likedStore.reels = newReels.concat(baseReels);
  if (newest) likedStore.lastSeenCode = newest;
  if (likedStore.reels.length > 1000) likedStore.reels = likedStore.reels.slice(0, 1000);
  saveLikedStore();
  return newReels.length;
}

// ---------------------------------------------------------------- http

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) reject(new ApiError(413, 'body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new ApiError(400, 'invalid JSON'));
      }
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;

  if (p === '/api/session' && req.method === 'GET') {
    return sendJson(res, 200, {
      loggedIn: !!(session && session.cookieHeader),
      username: (session && session.username) || null,
    });
  }
  if (p === '/api/session' && req.method === 'POST') {
    const body = await readBody(req);
    const parsed = parseCookiePaste(body.cookies);
    if (!parsed) return sendJson(res, 400, { error: 'Could not find a "sessionid" cookie in what you pasted.' });
    session = { ...parsed, userAgent: (body.userAgent || '').trim() || null, username: null };
    try {
      const me = await apiMe();
      session.username = me.username;
      if (!session.dsUserId) session.dsUserId = me.id;
      saveSession();
      return sendJson(res, 200, { ok: true, username: me.username });
    } catch (e) {
      session = null;
      return sendJson(res, e.status === 401 ? 401 : 502, {
        error: 'Instagram rejected the session: ' + e.message,
      });
    }
  }
  if (p === '/api/session' && req.method === 'DELETE') {
    clearSession();
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/session/check') {
    // Actively confirm the session against Instagram. Used by the frontend to
    // decide whether a 401 from some action means the session is really dead,
    // or just that one endpoint refused (e.g. DM writes 302 to login).
    if (!session || !session.cookieHeader) return sendJson(res, 200, { alive: false });
    try {
      await apiMe();
      return sendJson(res, 200, { alive: true });
    } catch (e) {
      // only a genuine 401 means dead; network/other errors -> assume alive
      return sendJson(res, 200, { alive: e.status !== 401 });
    }
  }
  if (p === '/api/connect/start' && req.method === 'POST') {
    startConnect();
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/connect/status') {
    return sendJson(res, 200, connectState);
  }
  if (p === '/api/connect/cancel' && req.method === 'POST') {
    cancelConnect();
    return sendJson(res, 200, { ok: true });
  }

  // mark reels watched (no session needed; purely local bookkeeping)
  if (p === '/api/seen' && req.method === 'POST') {
    const body = await readBody(req);
    const pks = Array.isArray(body.pks) ? body.pks : body.pk ? [body.pk] : [];
    for (const pk of pks) markSeen(pk);
    return sendJson(res, 200, { ok: true, total: seenReels.size });
  }

  // watch history is reconstructed from the local seen-log; no session needed
  if (p === '/api/history') {
    return sendJson(res, 200, apiHistory(q.get('offset'), q.get('limit')));
  }

  // everything below needs a session
  if (p === '/api/saved') return sendJson(res, 200, await apiSaved(q.get('token') || ''));
  if (p === '/api/liked/start' && req.method === 'POST') {
    if (!session || !session.cookieHeader) return sendJson(res, 401, { error: 'not_configured' });
    startLikedJob(q.get('full') === '1'); // full=1 rebuilds from scratch
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/liked/status') {
    const j = likedJob;
    return sendJson(res, 200, {
      state: j.state, scanned: j.scanned, total: j.total, foundNew: j.foundNew, error: j.error,
      reels: likedStore.reels, // [{ code, pk }], newest-first
      count: likedStore.reels.length,
    });
  }
  if (p === '/api/media') {
    if (!q.get('pk')) return sendJson(res, 400, { error: 'pk required' });
    return sendJson(res, 200, await apiMedia(q.get('pk')));
  }
  if (p === '/api/me') return sendJson(res, 200, await apiMe());
  if (p === '/api/reels') return sendJson(res, 200, await apiReels(q.get('token') || ''));
  if (p === '/api/timeline') return sendJson(res, 200, await apiTimeline(q.get('token') || ''));
  if (p === '/api/explore') return sendJson(res, 200, await apiExplore(q.get('token') || ''));
  if (p === '/api/inbox') return sendJson(res, 200, await apiInbox(q.get('cursor') || ''));
  if (p === '/api/thread') return sendJson(res, 200, await apiThread(q.get('id'), q.get('cursor') || ''));
  if (p === '/api/send' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.threadId || !body.text) return sendJson(res, 400, { error: 'threadId and text required' });
    return sendJson(res, 200, await apiSendText(String(body.threadId), String(body.text), !!body.dryRun));
  }
  if (p === '/api/like' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.pk) return sendJson(res, 400, { error: 'pk required' });
    return sendJson(res, 200, await apiLike(String(body.pk), String(body.ownerId || ''), !!body.on));
  }
  if (p === '/api/share' && req.method === 'POST') {
    const body = await readBody(req);
    const ids = Array.isArray(body.threadIds) ? body.threadIds.map(String) : [];
    if (!ids.length || !body.link) return sendJson(res, 400, { error: 'threadIds and link required' });
    return sendJson(res, 200, await apiShareLink(ids, String(body.link), body.text ? String(body.text) : '', !!body.dryRun));
  }
  if (p === '/api/save' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.pk) return sendJson(res, 400, { error: 'pk required' });
    return sendJson(res, 200, await apiSave(String(body.pk), !!body.on));
  }
  if (p === '/api/react' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.threadId || !body.emoji) return sendJson(res, 400, { error: 'threadId and emoji required' });
    const idx = Number(body.clipFromNewest) || 0;
    return sendJson(res, 200, await apiReact(String(body.threadId), String(body.emoji), idx, !!body.dryRun));
  }
  if (p === '/api/comments') {
    if (!q.get('pk')) return sendJson(res, 400, { error: 'pk required' });
    return sendJson(res, 200, await apiComments(q.get('pk'), q.get('cursor') || ''));
  }
  if (p === '/api/replies') {
    if (!q.get('pk') || !q.get('comment')) return sendJson(res, 400, { error: 'pk and comment required' });
    return sendJson(res, 200, await apiReplies(q.get('pk'), q.get('comment'), q.get('cursor') || ''));
  }
  return sendJson(res, 404, { error: 'unknown api route' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 500;
    if (!(e instanceof ApiError)) console.error(e);
    sendJson(res, status, { error: e.message || 'internal error' });
  }
});

loadSession();
loadSeen();
loadLikedStore();
server.listen(PORT, HOST, () => {
  console.log(`LiteGram running at http://localhost:${PORT}`);
  console.log(session ? `Session loaded for @${session.username || '?'}` : 'No session yet - open Settings to paste your cookies.');
});
