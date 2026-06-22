'use strict';

/* ============================================================ utilities */

const $ = (sel, root) => (root || document).querySelector(sel);
const main = $('#main');

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v != null) node.setAttribute(k, v);
    }
  }
  for (const c of children) {
    if (c == null) continue;
    node.append(c.nodeType ? c : document.createTextNode(c));
  }
  return node;
}

let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

async function api(path, opts) {
  const res = await fetch('/api' + path, opts);
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 401) {
    // A single endpoint returning 401 doesn't prove the session is dead — some
    // Instagram endpoints (e.g. DM writes) redirect web sessions to login even
    // when the session is fine. Confirm before logging the user out.
    let alive = false;
    try { alive = (await (await fetch('/api/session/check')).json()).alive; } catch { alive = true; }
    if (!alive) {
      setView('settings');
      toast('Session expired — reconnect from Settings.');
      throw new Error('unauthorized');
    }
    throw new Error((data && data.error) || 'That action isn’t available.');
  }
  if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status);
  return data;
}

function mediaUrl(item) {
  if (!item.code) return null;
  const kind = item.productType === 'clips' || (item.type === 'video' && !item.children) ? 'reel' : 'p';
  return `https://www.instagram.com/${kind}/${item.code}/`;
}

function copyLink(item) {
  const url = mediaUrl(item);
  if (!url) return toast('No shareable link for this item');
  // kkinstagram.com gives a proper embed/preview when pasted into chats
  const kkUrl = url.replace('www.instagram.com', 'www.kkinstagram.com');
  navigator.clipboard.writeText(kkUrl).then(
    () => toast('Link copied ✓'),
    () => toast('Clipboard blocked by browser')
  );
}

async function postJson(path, body) {
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/* Record a reel as watched so it gets filtered out of future reel pages.
   Fire-and-forget — never blocks playback or logs the user out. */
function markReelSeen(pk) {
  if (!pk) return;
  fetch('/api/seen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pk }) }).catch(() => {});
}

/* Render a Giphy comment/sticker: its "GIF" is actually a tiny looping mp4. */
function buildGif(gif) {
  const w = gif.width && gif.height ? Math.min(180, gif.width) : 160;
  if (gif.mp4) {
    const v = el('video', {
      class: 'cgif', autoplay: '', loop: '', muted: '', playsinline: '', referrerpolicy: 'no-referrer',
      width: w, src: gif.mp4,
    });
    v.muted = true; // attribute alone isn't always honored before insertion
    return v;
  }
  return el('img', { class: 'cgif', referrerpolicy: 'no-referrer', loading: 'lazy', width: w, src: gif.webp || '' });
}

/* Render a photo comment (2026 feature). Instagram doesn't serve the image to
   web sessions, so `photo.url` is normally null and we show a placeholder chip;
   if IG ever does include a URL, render it like any other comment image. */
function buildPhoto(photo) {
  if (photo.url) {
    return el('img', { class: 'cphoto', referrerpolicy: 'no-referrer', loading: 'lazy', src: photo.url });
  }
  return el('div', { class: 'cphoto-ph', title: 'Photo comments aren’t available on the web — open the Instagram app to view' },
    '📷 ', photo.placeholder || 'Photo', ' · view in app');
}

/* optimistic like/save toggles; `refresh` re-renders the calling buttons */
async function toggleLike(item, refresh) {
  const on = !item.liked;
  item.liked = on;
  if (item.likes != null) item.likes += on ? 1 : -1;
  refresh();
  try {
    await postJson('/like', { pk: item.pk, ownerId: item.ownerId, on });
  } catch (e) {
    item.liked = !on;
    if (item.likes != null) item.likes += on ? -1 : 1;
    refresh();
    if (e.message === 'unauthorized') return;
    // un-liking has no working web endpoint; give a clear, non-alarming notice
    toast(on ? 'Like failed: ' + e.message : 'Un-liking isn’t supported here — remove it in the Instagram app.');
  }
}

async function toggleSave(item, refresh) {
  const on = !item.saved;
  item.saved = on;
  refresh();
  try {
    await postJson('/save', { pk: item.pk, on });
    toast(on ? 'Saved ✓' : 'Removed from saved');
  } catch (e) {
    item.saved = !on;
    refresh();
    if (e.message !== 'unauthorized') toast('Save failed: ' + e.message);
  }
}

/* ---- comments drawer ---- */

let commentsItem = null; // the media the drawer is currently showing

function commentsOpen() {
  return !$('#cpanel').classList.contains('hidden');
}

/* If the drawer is open, repoint it at `item` (e.g. after scrolling reels). */
function syncComments(item) {
  if (commentsOpen() && item && (!commentsItem || commentsItem.pk !== item.pk)) {
    openComments(item);
  }
}

function closeComments() {
  const p = $('#cpanel');
  p.classList.add('hidden');
  p.replaceChildren();
  commentsItem = null;
}

function openComments(item) {
  const p = $('#cpanel');
  commentsItem = item;
  p.replaceChildren();
  const title = el('span', null, 'Comments');
  const list = el('div', { class: 'clist' });
  p.append(
    el('div', { class: 'chdr' }, title, el('button', { onclick: closeComments }, '✕')),
    list
  );
  p.classList.remove('hidden');

  // Build one comment row. Top-level comments with replies get an expandable
  // "View N replies" thread that lazy-loads and paginates child comments.
  function buildRow(c, isReply) {
    const body = el('div', { class: 'cbody' },
      el('div', null, el('b', null, c.user ? c.user.username : '?'), c.text ? ' ' : null, c.text || null),
      c.gif ? buildGif(c.gif) : null,
      c.photo ? buildPhoto(c.photo) : null,
      el('div', { class: 'cmeta' },
        [fmtTime(c.ts), c.likes ? `${fmtCount(c.likes)} likes` : '']
          .filter(Boolean).join(' · '))
    );
    if (!isReply && c.replies > 0) body.append(buildReplies(c));
    return el('div', { class: 'crow' + (isReply ? ' crow-reply' : '') },
      el('img', { src: (c.user && c.user.pic) || '', referrerpolicy: 'no-referrer', loading: 'lazy' }),
      body
    );
  }

  // Collapsible replies thread for a parent comment.
  function buildReplies(c) {
    const wrap = el('div', { class: 'creplies' });
    const kids = el('div', { class: 'creply-list' });
    let rcursor = null, open = false, loaded = false;
    const toggle = el('button', { class: 'creply-toggle' });
    const setLabel = () => { toggle.textContent = (open ? '⌃ Hide replies' : `⌄ View replies (${fmtCount(c.replies)})`); };
    async function loadReplies() {
      const loading = el('div', { class: 'center-note creply-loading' }, 'Loading…');
      kids.append(loading);
      try {
        const data = await api('/replies?pk=' + encodeURIComponent(item.pk) +
          '&comment=' + encodeURIComponent(c.pk) + '&cursor=' + encodeURIComponent(rcursor || ''));
        loading.remove();
        kids.append(...data.replies.map((r) => buildRow(r, true)));
        rcursor = data.cursor;
        if (data.more && rcursor) {
          const more = el('button', { class: 'creply-toggle', onclick: () => { more.remove(); loadReplies(); } }, 'Load more replies');
          kids.append(more);
        }
      } catch (e) {
        loading.remove();
        if (e.message !== 'unauthorized') kids.append(el('div', { class: 'center-note' }, 'Replies error: ' + e.message));
      }
    }
    toggle.onclick = () => {
      open = !open;
      kids.classList.toggle('hidden', !open);
      setLabel();
      if (open && !loaded) { loaded = true; loadReplies(); }
    };
    setLabel();
    kids.classList.add('hidden');
    wrap.append(toggle, kids);
    return wrap;
  }

  let cursor = null;
  async function load() {
    const loading = el('div', { class: 'center-note' }, 'Loading…');
    list.append(loading);
    try {
      const data = await api('/comments?pk=' + encodeURIComponent(item.pk) + '&cursor=' + encodeURIComponent(cursor || ''));
      loading.remove();
      if (data.count != null) title.textContent = `Comments (${fmtCount(data.count)})`;
      if (!data.comments.length && !list.children.length) {
        list.append(el('div', { class: 'center-note' }, 'No comments yet.'));
      }
      list.append(...data.comments.map((c) => buildRow(c, false)));
      cursor = data.cursor;
      if (data.more) {
        const btn = el('button', { class: 'btn loadmore', onclick: () => { btn.remove(); load(); } }, 'Load more');
        list.append(btn);
      }
    } catch (e) {
      loading.remove();
      if (e.message !== 'unauthorized') list.append(el('div', { class: 'center-note' }, 'Comments error: ' + e.message));
    }
  }
  load();
}

/* ---- share to DM ("send to friends") ---- */

let inboxCache = null;
async function getInbox() {
  if (inboxCache) return inboxCache;
  const data = await api('/inbox');
  inboxCache = data.threads || [];
  return inboxCache;
}

function openShare(item) {
  const link = mediaUrl(item);
  if (!link) return toast('This item has no shareable link');
  const m = $('#modal');
  // reuse the modal layer but with a distinct picker UI
  const picker = el('div', { class: 'sharebox' });
  const search = el('input', { type: 'text', class: 'shsearch', placeholder: 'Search people…' });
  const listWrap = el('div', { class: 'shlist' }, el('div', { class: 'center-note' }, 'Loading chats…'));
  const note = el('input', { type: 'text', class: 'shnote', placeholder: 'Write a message…' });
  const selected = new Set();
  const sendBtn = el('button', { class: 'btn primary', disabled: '' }, 'Send');
  let allThreads = [];

  function threadName(t) {
    return t.title || (t.users || []).map((u) => u.username).join(', ') || 'You';
  }
  function renderList() {
    const q = search.value.trim().toLowerCase();
    const shown = allThreads.filter((t) => !q || threadName(t).toLowerCase().includes(q));
    listWrap.replaceChildren(
      ...shown.map((t) => {
        const on = selected.has(t.id);
        const row = el('button', { class: 'shrow' + (on ? ' on' : '') },
          el('img', { src: (t.users[0] && t.users[0].pic) || '', referrerpolicy: 'no-referrer', loading: 'lazy' }),
          el('span', { class: 'shname' }, threadName(t)),
          el('span', { class: 'shcheck' }, on ? '☑' : '☐')
        );
        row.addEventListener('click', () => {
          if (selected.has(t.id)) selected.delete(t.id);
          else selected.add(t.id);
          sendBtn.disabled = selected.size === 0;
          sendBtn.textContent = selected.size ? `Send to ${selected.size}` : 'Send';
          renderList();
        });
        return row;
      })
    );
    if (!shown.length) listWrap.append(el('div', { class: 'center-note' }, 'No chats found.'));
  }

  search.addEventListener('input', renderList);
  sendBtn.addEventListener('click', async () => {
    if (!selected.size) return;
    const count = selected.size;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending…';
    try {
      const r = await postJson('/share', { threadIds: [...selected], link, text: note.value.trim() });
      closeModal();
      toast(r.failed ? `Sent to ${r.sent}, ${r.failed} failed` : `Sent to ${count} ✓`);
    } catch (e) {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Retry send';
      if (e.message !== 'unauthorized') toast('Share failed: ' + e.message);
    }
  });

  picker.append(
    el('div', { class: 'shhdr' }, el('b', null, 'Send to…'), el('button', { class: 'mclose', style: 'position:static', onclick: closeModal }, '✕')),
    search,
    listWrap,
    note,
    el('div', { class: 'shfoot' },
      el('span', { class: 'shhint' }, 'Sends via a quick background browser — takes a few seconds.'),
      sendBtn
    )
  );
  closeModal();
  m.append(picker);
  m.classList.remove('hidden');

  getInbox().then(
    (threads) => { allThreads = threads; renderList(); },
    (e) => { if (e.message !== 'unauthorized') listWrap.replaceChildren(el('div', { class: 'center-note' }, 'Could not load chats: ' + e.message)); }
  );
}

function fmtCount(n) {
  if (n == null) return '';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/* Fully release a <video>'s decoder + network buffers before discarding it. */
function destroyVideo(v) {
  if (!v) return;
  try {
    v.pause();
    v.removeAttribute('src');
    v.load();
  } catch {}
  v.remove();
}

/* heap meter (Chromium only) */
setInterval(() => {
  if (performance.memory) {
    $('#heap').textContent = Math.round(performance.memory.usedJSHeapSize / 1048576) + ' MB';
  }
}, 5000);

/* ============================================================ state */

const state = {
  view: null,
  cleanup: null, // per-view teardown
  reels: { items: [], idx: 0, token: null, more: true, loading: false },
  home: { items: [], token: null, more: true, loading: false, rendered: 0 },
  explore: { items: [], token: null, more: true, loading: false, rendered: 0 },
  saved: { items: [], token: null, more: true, loading: false },
  liked: { items: [], loaded: false },
  history: { items: [], offset: 0, more: true, loading: false, total: 0 },
  dms: { threads: [], cursor: null, more: true, viewerId: null, active: null },
  muted: localStorage.getItem('lg_muted') !== '0',
  volume: (function () { const v = parseFloat(localStorage.getItem('lg_volume')); return isFinite(v) ? Math.max(0, Math.min(1, v)) : 1; })(),
};

const MAX_REEL_ITEMS = 300;   // metadata cap (slim objects, ~1KB each)
const MAX_FEED_CARDS = 25;    // DOM cap for home feed
const MAX_EXPLORE_TILES = 240;

/* ============================================================ view switching */

const views = {};

function setView(name) {
  if (state.view === name) return;
  if (state.cleanup) { state.cleanup(); state.cleanup = null; }
  closeModal();
  closeComments();
  stopFeedVideo(); // never leave a Home/Explore inline video playing after a tab switch
  main.replaceChildren();
  state.view = name;
  document.querySelectorAll('#nav button').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === name)
  );
  views[name]();
}

document.querySelectorAll('#nav button').forEach((b) =>
  b.addEventListener('click', () => setView(b.dataset.view))
);

/* ============================================================ reactions */

const REACT_EMOJIS = ['❤️', '😂', '😮', '😢', '😡', '👍']; // Instagram's quick reactions
// The full catalog (window.EMOJI_GROUPS, ~3,944 emojis from emoji-data.js) is
// loaded lazily into a single cached panel — see buildEmojiPanel().

let _emojiPanel = null;  // cached full-catalog panel, built once and reused
let _emojiOnPick = null; // pick handler for the currently open picker

// Build the searchable, categorized panel once. It holds every emoji button;
// rebuilding ~3,944 nodes on each open would lag, so we cache and re-append.
function buildEmojiPanel() {
  const groups = window.EMOJI_GROUPS || [];
  const scroll = el('div', { class: 'emojiscroll' });
  const tabs = el('div', { class: 'emojitabs' });
  const sections = [];
  groups.forEach((grp) => {
    const hdr = el('div', { class: 'emojihdr' }, grp.g);
    const grid = el('div', { class: 'reactgrid emojicat' });
    const frag = document.createDocumentFragment();
    grp.e.forEach(([e, n]) => {
      const b = el('button', { class: 'reactopt', title: n });
      b.dataset.e = e; b.dataset.n = n.toLowerCase(); b.textContent = e;
      frag.append(b);
    });
    grid.append(frag);
    scroll.append(hdr, grid);
    sections.push({ hdr, grid });
    tabs.append(el('button', { class: 'emojitab', title: grp.g, type: 'button',
      onclick: (ev) => { ev.stopPropagation(); hdr.scrollIntoView({ block: 'start' }); } },
      grp.e[0] ? grp.e[0][0] : '•'));
  });
  const nores = el('div', { class: 'emojinores hidden' }, 'No emoji found');
  scroll.append(nores);
  // one delegated handler instead of ~3,944 closures
  scroll.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button.reactopt');
    if (!btn || !btn.dataset.e) return;
    ev.stopPropagation();
    const e = btn.dataset.e;
    closeEmojiPicker();
    if (_emojiOnPick) _emojiOnPick(e);
  });
  const search = el('input', { class: 'emojisearch', type: 'text', placeholder: 'Search emoji…' });
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    let any = false;
    sections.forEach(({ hdr, grid }) => {
      let shown = 0;
      grid.querySelectorAll('button.reactopt').forEach((b) => {
        const hit = !q || b.dataset.n.includes(q);
        b.style.display = hit ? '' : 'none';
        if (hit) shown++;
      });
      hdr.style.display = shown ? '' : 'none';
      if (shown) any = true;
    });
    nores.classList.toggle('hidden', any);
    scroll.scrollTop = 0;
  });
  return el('div', { class: 'emojipanel hidden' }, search, tabs, scroll);
}

/* a small emoji popover anchored above `anchor`; calls onPick(emoji).
   Shows the 6 quick reactions plus a ＋ toggle revealing the full catalog. */
function showEmojiPicker(anchor, onPick) {
  closeEmojiPicker();
  _emojiOnPick = onPick;
  const quick = (e) => el('button', { class: 'reactopt', onclick: (ev) => { ev.stopPropagation(); closeEmojiPicker(); onPick(e); } }, e);
  if (!_emojiPanel) _emojiPanel = buildEmojiPanel();
  const panel = _emojiPanel;
  panel.classList.add('hidden');
  const more = el('button', { class: 'reactopt reactmore', title: 'More emojis', onclick: (ev) => { ev.stopPropagation(); panel.classList.toggle('hidden'); } }, '＋');
  const pop = el('div', { class: 'reactpop' },
    el('div', { class: 'reactrow' }, ...REACT_EMOJIS.map(quick), more),
    panel
  );
  // keep clicks inside the popover from triggering the outside-click close
  pop.addEventListener('click', (ev) => ev.stopPropagation());
  const host = anchor.parentElement;
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  host.append(pop);
  setTimeout(() => document.addEventListener('click', closeEmojiPicker, { once: true }), 0);
}
function closeEmojiPicker() {
  document.querySelectorAll('.reactpop').forEach((n) => n.remove());
}

/* ============================================================ modal viewer */

function closeModal() {
  closeEmojiPicker();
  const m = $('#modal');
  m.querySelectorAll('video').forEach(destroyVideo);
  m.replaceChildren();
  m.classList.add('hidden');
}

// opts.react = { current: () => emoji|null, onPick: (emoji) => void } adds a
// reaction button (used when previewing a reel received in a DM).
function openMedia(item, opts = {}) {
  const m = $('#modal');
  closeModal();
  stopFeedVideo(); // don't leave a Home/Explore inline video playing behind the modal
  let mediaEl;
  if (item.type === 'video' && item.video) {
    mediaEl = el('video', { controls: '', autoplay: '', playsinline: '', referrerpolicy: 'no-referrer' });
    mediaEl.src = item.video;
    mediaEl.muted = state.muted;
    mediaEl.volume = state.volume;
  } else {
    mediaEl = el('img', { referrerpolicy: 'no-referrer', src: item.image || '' });
  }
  const bar = el('div', { class: 'mbar' });
  function renderBar() {
    let reactBtn = null;
    if (opts.react) {
      const cur = opts.react.current();
      reactBtn = el('span', { style: 'position:relative' },
        el('button', { class: 'btn' + (cur ? ' primary' : ''), title: 'React to this reel',
          onclick: (ev) => showEmojiPicker(ev.currentTarget, (e) => { opts.react.onPick(e); renderBar(); }) },
          (cur || '🙂') + ' React')
      );
    }
    bar.replaceChildren(
      item.user ? el('b', null, '@' + item.user.username) : null,
      el('button', { class: 'btn' + (item.liked ? ' primary' : ''), onclick: () => toggleLike(item, renderBar) },
        (item.liked ? '❤️' : '🤍') + (item.likes != null ? ' ' + fmtCount(item.likes) : '')),
      el('button', { class: 'btn', onclick: () => openComments(item) },
        '💬' + (item.comments != null ? ' ' + fmtCount(item.comments) : '')),
      el('button', { class: 'btn' + (item.saved ? ' primary' : ''), onclick: () => toggleSave(item, renderBar) }, '🔖'),
      reactBtn,
      el('button', { class: 'btn', onclick: () => openShare(item) }, '📨 Send'),
      el('button', { class: 'btn', onclick: () => copyLink(item) }, '🔗 Copy link'),
      mediaUrl(item)
        ? el('a', { href: mediaUrl(item), target: '_blank', class: 'btn', style: 'text-decoration:none' }, '↗ Open on IG')
        : null
    );
  }
  renderBar();
  m.append(
    el('button', { class: 'mclose', onclick: closeModal }, '✕'),
    mediaEl,
    bar
  );
  m.classList.remove('hidden');
  syncComments(item); // if the comments drawer is open, point it at this media
}

$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#cpanel').classList.contains('hidden')) closeComments();
  else if (!$('#modal').classList.contains('hidden')) closeModal();
});

/* ============================================================ REELS */

views.reels = function () {
  const s = state.reels;
  const wrap = el('div', { id: 'reelwrap' });
  const vid = el('video', { id: 'reelvid', playsinline: '', loop: '', referrerpolicy: 'no-referrer' });
  vid.muted = state.muted;
  vid.volume = state.volume;
  const counter = el('div', { id: 'reelcounter' });
  const info = el('div', { id: 'reelinfo' });
  const side = el('div', { id: 'reelside' });
  // expandable caption overlay (tap the caption to read the full description)
  const capContent = el('div', { class: 'capcontent' });
  capContent.addEventListener('click', (e) => e.stopPropagation());
  const capPanel = el('div', { id: 'reelcap', class: 'hidden' }, capContent);
  capPanel.addEventListener('click', closeCaption);
  wrap.append(vid, counter, info, side, capPanel);
  main.append(wrap);

  function showCaption(item) {
    capContent.replaceChildren(
      el('div', { class: 'capuser' }, item.user ? '@' + item.user.username : ''),
      el('div', { class: 'captext' }, item.caption || '')
    );
    capPanel.classList.remove('hidden');
  }
  function closeCaption() {
    capPanel.classList.add('hidden');
  }

  function setMuted(m) {
    state.muted = m;
    // unmuting at zero volume would be silent — nudge it up to something audible
    if (!m && state.volume === 0) setVolumeValue(0.5);
    vid.muted = m;
    localStorage.setItem('lg_muted', m ? '1' : '0');
    render();
  }

  function setVolumeValue(v) {
    state.volume = Math.max(0, Math.min(1, v));
    localStorage.setItem('lg_volume', String(state.volume));
    vid.volume = state.volume;
  }

  let volBtn = null; // the mute button in the side panel, updated in place

  function setVolume(v) {
    setVolumeValue(v);
    // dragging the slider implies intent to hear (or silence) it
    state.muted = state.volume === 0;
    vid.muted = state.muted;
    localStorage.setItem('lg_muted', state.muted ? '1' : '0');
    // update only the icon in place — re-rendering the panel here would replace
    // the slider element mid-drag and abort the drag.
    if (volBtn) { volBtn.textContent = volIcon(); volBtn.title = state.muted ? 'Unmute (m)' : 'Mute (m)'; }
  }

  function volIcon() {
    if (state.muted || state.volume === 0) return '🔇';
    return state.volume < 0.5 ? '🔉' : '🔊';
  }

  function render() {
    const item = s.items[s.idx];
    counter.textContent = s.items.length ? `${s.idx + 1} / ${s.items.length}` : '';
    side.replaceChildren();
    info.replaceChildren();
    if (!item) return;
    side.append(
      el('button', { class: 'rbtn' + (item.liked ? ' on' : ''), title: 'Like (l)', onclick: () => toggleLike(item, render) }, item.liked ? '❤️' : '🤍'),
      el('div', { class: 'rcount' }, fmtCount(item.likes)),
      el('button', { class: 'rbtn', title: 'Comments', onclick: () => openComments(item) }, '💬'),
      el('div', { class: 'rcount' }, fmtCount(item.comments)),
      el('button', { class: 'rbtn' + (item.saved ? ' on' : ''), title: item.saved ? 'Unsave (s)' : 'Save (s)', onclick: () => toggleSave(item, render) }, '🔖'),
      el('button', { class: 'rbtn', title: 'Send to friends (f)', onclick: () => openShare(item) }, '📨'),
      el('button', { class: 'rbtn', title: 'Copy link (c)', onclick: () => copyLink(item) }, '🔗'),
      el('button', { class: 'rbtn', title: 'Open on Instagram', onclick: () => window.open(mediaUrl(item), '_blank') }, '↗'),
      el('div', { class: 'rvol' },
        (volBtn = el('button', { class: 'rbtn', title: state.muted ? 'Unmute (m)' : 'Mute (m)', onclick: () => setMuted(!state.muted) }, volIcon())),
        el('input', {
          type: 'range', class: 'rvolslider', min: '0', max: '1', step: '0.05',
          value: String(state.muted ? 0 : state.volume), title: 'Volume',
          oninput: (e) => setVolume(parseFloat(e.target.value)),
        })
      )
    );
    const rcap = el('div', { class: 'rcap' }, item.caption || '');
    if (item.caption) {
      rcap.title = 'Tap to expand';
      rcap.style.cursor = 'pointer';
      rcap.addEventListener('click', () => showCaption(item));
    }
    info.append(
      el('div', { class: 'ruser' }, item.user ? '@' + item.user.username : ''),
      rcap
    );
  }

  function show(i) {
    if (i < 0 || i >= s.items.length) return;
    s.idx = i;
    const item = s.items[i];
    // Recycle the single video element: drop old buffers, then load new src.
    vid.pause();
    vid.removeAttribute('src');
    vid.load();
    vid.poster = item.image || '';
    vid.src = item.video;
    vid.play().catch(() => {});
    closeCaption();
    render();
    markReelSeen(item.pk); // remember it so it won't reappear next time
    syncComments(item); // keep an open comments drawer pointed at this reel
    if (s.idx >= s.items.length - 4) loadMore();
  }

  function go(dir) {
    const next = s.idx + dir;
    if (next >= 0 && next < s.items.length) show(next);
    else if (dir > 0) loadMore();
  }

  async function loadMore() {
    if (s.loading || !s.more) return;
    s.loading = true;
    try {
      const data = await api('/reels?token=' + encodeURIComponent(s.token || ''));
      const hadNone = s.items.length === 0;
      const seen = new Set(s.items.map((x) => x.pk));
      s.items.push(...data.items.filter((x) => !seen.has(x.pk)));
      s.token = data.token;
      s.more = data.more && !!data.token;
      // Cap metadata so an hours-long session can't grow unbounded.
      if (s.items.length > MAX_REEL_ITEMS) {
        const drop = s.items.length - MAX_REEL_ITEMS;
        s.items.splice(0, drop);
        s.idx = Math.max(0, s.idx - drop);
      }
      if (hadNone && s.items.length) show(0);
      else render();
    } catch (e) {
      if (e.message !== 'unauthorized') toast('Reels: ' + e.message);
    } finally {
      s.loading = false;
    }
  }

  // input: wheel / keys / click-to-pause
  let wheelLock = 0;
  const onWheel = (e) => {
    e.preventDefault();
    const now = Date.now();
    if (now - wheelLock < 350 || Math.abs(e.deltaY) < 10) return;
    wheelLock = now;
    go(e.deltaY > 0 ? 1 : -1);
  };
  const onKey = (e) => {
    if (state.view !== 'reels' || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); go(1); }
    else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); go(-1); }
    else if (e.key === ' ') { e.preventDefault(); vid.paused ? vid.play() : vid.pause(); }
    else if (e.key === 'm') setMuted(!state.muted);
    else if (e.key === 'c') { const it = s.items[s.idx]; if (it) copyLink(it); }
    else if (e.key === 'l') { const it = s.items[s.idx]; if (it) toggleLike(it, render); }
    else if (e.key === 's') { const it = s.items[s.idx]; if (it) toggleSave(it, render); }
    else if (e.key === 'f') { const it = s.items[s.idx]; if (it) openShare(it); }
  };
  wrap.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKey);
  vid.addEventListener('click', () => (vid.paused ? vid.play() : vid.pause()));
  vid.addEventListener('error', () => {
    if (vid.getAttribute('src')) toast('Video failed to load (URL may have expired) — try the next one');
  });

  state.cleanup = () => {
    document.removeEventListener('keydown', onKey);
    destroyVideo(vid);
  };

  if (s.items.length) show(s.idx);
  else loadMore();
};

/* ============================================================ shared feed video
   Only one inline feed/explore video exists at a time. */

let activeFeedVideo = null;
let activeFeedObserver = null;

function stopFeedVideo() {
  if (activeFeedObserver) { activeFeedObserver.disconnect(); activeFeedObserver = null; }
  if (activeFeedVideo) {
    const holder = activeFeedVideo._holder;
    const btn = activeFeedVideo._btn;
    destroyVideo(activeFeedVideo);
    if (holder) holder.style.display = '';
    if (btn) btn.classList.remove('hidden'); // back to the "tap to play" poster state
    activeFeedVideo = null;
  }
}

function playInline(container, item, posterEl, btn) {
  stopFeedVideo();
  const v = el('video', { autoplay: '', playsinline: '', loop: '', referrerpolicy: 'no-referrer' });
  v.muted = state.muted;
  v.volume = state.volume;
  v.src = item.video;
  v._holder = posterEl;
  v._btn = btn;
  if (posterEl) posterEl.style.display = 'none';
  if (btn) btn.classList.add('hidden');
  // click toggles play/pause; the centered play button only shows while paused
  v.addEventListener('click', () => { v.paused ? v.play() : v.pause(); });
  v.addEventListener('play', () => btn && btn.classList.add('hidden'));
  v.addEventListener('pause', () => btn && btn.classList.remove('hidden'));
  container.append(v);
  activeFeedVideo = v;
  // auto-release the decoder when scrolled out of view
  activeFeedObserver = new IntersectionObserver((entries) => {
    if (entries[0] && !entries[0].isIntersecting) stopFeedVideo();
  }, { threshold: 0.1 });
  activeFeedObserver.observe(container);
}

/* ============================================================ HOME feed */

function buildMediaArea(item) {
  const area = el('div', { class: 'cmedia' });

  function renderSlide(slide, withPlay) {
    const img = el('img', { loading: 'lazy', referrerpolicy: 'no-referrer', src: slide.image || '' });
    area.append(img);
    if (withPlay && slide.video) {
      const btn = el('button', { class: 'playbtn' }, '▶');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        // if this slide's video is already up, toggle it; otherwise start it
        if (activeFeedVideo && activeFeedVideo._btn === btn && area.contains(activeFeedVideo)) {
          activeFeedVideo.paused ? activeFeedVideo.play() : activeFeedVideo.pause();
        } else {
          playInline(area, slide, img, btn);
        }
      });
      area.append(btn);
      img._playBtn = btn;
    }
    return img;
  }

  if (item.type === 'carousel' && item.children && item.children.length) {
    let i = 0;
    let cur = renderSlide(item.children[0], true);
    const dots = el('div', { class: 'carousel-dots' });
    const setDots = () => (dots.textContent = item.children.map((_, j) => (j === i ? '●' : '○')).join(' '));
    setDots();
    const swap = (dir) => {
      stopFeedVideo();
      i = (i + dir + item.children.length) % item.children.length;
      cur.remove();
      if (cur._playBtn) cur._playBtn.remove();
      cur = renderSlide(item.children[i], true);
      setDots();
      area.append(dots);
    };
    area.append(
      dots,
      el('button', { class: 'carousel-nav', style: 'left:8px', onclick: () => swap(-1) }, '‹'),
      el('button', { class: 'carousel-nav', style: 'right:8px', onclick: () => swap(1) }, '›')
    );
  } else if (item.type === 'video') {
    renderSlide(item, true);
  } else {
    const img = renderSlide(item, false);
    img.style.cursor = 'zoom-in';
    img.addEventListener('click', () => openMedia(item));
  }
  return area;
}

function buildCard(item) {
  const cap = el('div', { class: 'ccap clamped' }, item.caption || '');
  cap.addEventListener('click', () => cap.classList.toggle('clamped'));
  const actions = el('div', { class: 'cstats' });
  function renderActions() {
    actions.replaceChildren(
      el('button', { class: 'iconbtn' + (item.liked ? ' on' : ''), title: item.liked ? 'Unlike' : 'Like', onclick: () => toggleLike(item, renderActions) },
        (item.liked ? '❤️ ' : '🤍 ') + (item.likes != null ? fmtCount(item.likes) : '')),
      el('button', { class: 'iconbtn', title: 'Comments', onclick: () => openComments(item) },
        '💬 ' + (item.comments != null ? fmtCount(item.comments) : '')),
      el('button', { class: 'iconbtn' + (item.saved ? ' on' : ''), title: item.saved ? 'Unsave' : 'Save', onclick: () => toggleSave(item, renderActions) }, '🔖'),
      el('button', { class: 'iconbtn', title: 'Send to friends', onclick: () => openShare(item) }, '📨'),
      item.views != null ? el('span', null, `▶ ${fmtCount(item.views)}`) : null
    );
  }
  renderActions();
  return el('div', { class: 'card' },
    el('div', { class: 'chead' },
      item.user && item.user.pic ? el('img', { src: item.user.pic, referrerpolicy: 'no-referrer', loading: 'lazy' }) : null,
      el('span', { class: 'cuser' }, item.user ? item.user.username : ''),
      item.suggested ? el('span', { class: 'sugg' }, 'Suggested') : null,
      el('span', { style: 'margin-left:auto' },
        el('button', { class: 'iconbtn', title: 'Copy link', onclick: () => copyLink(item) }, '🔗'),
        mediaUrl(item) ? el('button', { class: 'iconbtn', title: 'Open on IG', onclick: () => window.open(mediaUrl(item), '_blank') }, '↗') : null
      )
    ),
    buildMediaArea(item),
    el('div', { class: 'cfoot' },
      actions,
      item.caption ? cap : null
    )
  );
}

/**
 * Generic infinite list with a hard DOM cap: as new nodes append at the
 * bottom, old ones are removed from the top (scroll position compensated),
 * so the DOM never grows past `cap` regardless of how far you scroll.
 */
function makeCappedList(pane, listEl, cap) {
  return function appendNodes(nodes) {
    listEl.append(...nodes);
    while (listEl.children.length > cap) {
      const first = listEl.firstElementChild;
      const h = first.offsetHeight + parseFloat(getComputedStyle(first).marginBottom || 0);
      first.remove();
      pane.scrollTop -= h;
    }
  };
}

views.home = function () {
  const s = state.home;
  const pane = el('div', { class: 'scrollpane' });
  const list = el('div', { class: 'feedlist' });
  const sentinel = el('div', { class: 'sentinel' });
  pane.append(list, sentinel);
  main.append(pane);
  const appendCapped = makeCappedList(pane, list, MAX_FEED_CARDS);

  async function loadMore() {
    if (s.loading || !s.more) return;
    s.loading = true;
    try {
      const data = await api('/timeline?token=' + encodeURIComponent(s.token || ''));
      s.token = data.token;
      s.more = data.more && !!data.token;
      const seen = new Set(s.items.map((x) => x.pk));
      const fresh = data.items.filter((x) => !seen.has(x.pk));
      s.items.push(...fresh);
      if (s.items.length > 100) s.items.splice(0, s.items.length - 100);
      appendCapped(fresh.map(buildCard));
      if (!list.children.length) list.append(el('div', { class: 'center-note' }, 'Feed is empty.'));
    } catch (e) {
      if (e.message !== 'unauthorized') {
        list.append(el('div', { class: 'center-note' }, 'Home feed error: ' + e.message,
          el('div', null, el('button', { class: 'btn', style: 'margin-top:10px', onclick: () => { s.more = true; loadMore(); } }, 'Retry'))));
        s.more = false;
      }
    } finally {
      s.loading = false;
    }
  }

  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) loadMore(); }, { root: pane, rootMargin: '600px' });
  io.observe(sentinel);

  state.cleanup = () => { io.disconnect(); stopFeedVideo(); };

  if (s.items.length) appendCapped(s.items.slice(-MAX_FEED_CARDS).map(buildCard));
  else loadMore();
};

/* ============================================================ EXPLORE */

views.explore = function () {
  const s = state.explore;
  const pane = el('div', { class: 'scrollpane' });
  const grid = el('div', { class: 'exgrid' });
  const sentinel = el('div', { class: 'sentinel' });
  pane.append(grid, sentinel);
  main.append(pane);
  const appendCapped = makeCappedList(pane, grid, MAX_EXPLORE_TILES);

  function buildTile(item) {
    return el('button', { class: 'extile', onclick: () => openMedia(item) },
      el('img', { loading: 'lazy', referrerpolicy: 'no-referrer', src: item.image || '' }),
      el('span', { class: 'badge' }, item.type === 'video' ? '▶' : item.type === 'carousel' ? '⧉' : '')
    );
  }

  async function loadMore() {
    if (s.loading || !s.more) return;
    s.loading = true;
    try {
      const data = await api('/explore?token=' + encodeURIComponent(s.token || ''));
      s.token = data.token;
      s.more = data.more && !!data.token;
      const seen = new Set(s.items.map((x) => x.pk));
      const fresh = data.items.filter((x) => !seen.has(x.pk));
      s.items.push(...fresh);
      if (s.items.length > 400) s.items.splice(0, s.items.length - 400);
      appendCapped(fresh.map(buildTile));
    } catch (e) {
      if (e.message !== 'unauthorized') {
        grid.after(el('div', { class: 'center-note' }, 'Explore error: ' + e.message));
        s.more = false;
      }
    } finally {
      s.loading = false;
    }
  }

  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) loadMore(); }, { root: pane, rootMargin: '800px' });
  io.observe(sentinel);
  state.cleanup = () => { io.disconnect(); stopFeedVideo(); };

  if (s.items.length) appendCapped(s.items.slice(-MAX_EXPLORE_TILES).map(buildTile));
  else loadMore();
};

/* ============================================================ SAVED / LIKED / HISTORY
   Three reel grids that all reuse the modal player (openMedia). Saved & Liked
   items arrive with fresh, playable URLs; History items are just {pk, ts} and
   are resolved on demand (their original URLs have long since expired). */

// pk -> resolved slim media, so re-scrolling/replaying doesn't re-hit the API.
const reelCache = new Map();
async function resolveReel(pk) {
  if (reelCache.has(pk)) return reelCache.get(pk);
  const data = await api('/media?pk=' + encodeURIComponent(pk));
  reelCache.set(pk, data.item);
  return data.item;
}

/* A tile for an item that already has its media (saved/liked). */
function readyReelTile(item) {
  return el('button', { class: 'extile', onclick: () => openMedia(item) },
    el('img', { loading: 'lazy', referrerpolicy: 'no-referrer', src: item.image || '' }),
    el('span', { class: 'badge' }, '▶')
  );
}

/* A tile that only knows a pk (history); its thumbnail and playback are
   resolved lazily via /api/media. `fillObs` fills the thumbnail when visible. */
function lazyReelTile(pk) {
  const img = el('img', { loading: 'lazy', referrerpolicy: 'no-referrer' });
  const tile = el('button', { class: 'extile' }, img, el('span', { class: 'badge' }, '▶'));
  tile._pk = pk;
  tile._img = img;
  tile.addEventListener('click', async () => {
    try {
      tile._item = tile._item || await resolveReel(pk);
      openMedia(tile._item);
    } catch (e) {
      if (e.message !== 'unauthorized') toast('That reel is unavailable now (it may have been deleted).');
    }
  });
  return tile;
}

views.saved = function () {
  const s = state.saved;
  const pane = el('div', { class: 'scrollpane' });
  const grid = el('div', { class: 'exgrid' });
  const sentinel = el('div', { class: 'sentinel' });
  pane.append(grid, sentinel);
  main.append(pane);
  const appendCapped = makeCappedList(pane, grid, MAX_EXPLORE_TILES);

  async function loadMore() {
    if (s.loading || !s.more) return;
    s.loading = true;
    try {
      const data = await api('/saved?token=' + encodeURIComponent(s.token || ''));
      s.token = data.token;
      s.more = data.more && !!data.token;
      const seen = new Set(s.items.map((x) => x.pk));
      const fresh = data.items.filter((x) => !seen.has(x.pk));
      s.items.push(...fresh);
      if (s.items.length > 400) s.items.splice(0, s.items.length - 400);
      appendCapped(fresh.map(readyReelTile));
      if (!grid.children.length) grid.append(el('div', { class: 'center-note' }, 'No saved reels found.'));
    } catch (e) {
      if (e.message !== 'unauthorized') { grid.after(el('div', { class: 'center-note' }, 'Saved error: ' + e.message)); s.more = false; }
    } finally {
      s.loading = false;
    }
  }

  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) loadMore(); }, { root: pane, rootMargin: '800px' });
  io.observe(sentinel);
  state.cleanup = () => { io.disconnect(); stopFeedVideo(); };

  if (s.items.length) appendCapped(s.items.slice(-MAX_EXPLORE_TILES).map(readyReelTile));
  else loadMore();
};

views.liked = function () {
  const pane = el('div', { class: 'scrollpane' });
  const bar = el('div', { class: 'subbar' });
  const grid = el('div', { class: 'exgrid' });
  const note = el('div', { class: 'center-note', style: 'display:none' });
  pane.append(bar, grid, note);
  main.append(pane);

  let pollTimer = null;
  let active = true;
  // lazily fill thumbnails for tiles in view (cache stores only {code, pk})
  const fillObs = new IntersectionObserver(async (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const t = e.target;
      fillObs.unobserve(t);
      try { t._item = t._item || await resolveReel(t._pk); if (t._item.image) t._img.src = t._item.image; }
      catch { t.classList.add('dead'); }
    }
  }, { root: pane, rootMargin: '400px' });
  state.cleanup = () => { active = false; clearTimeout(pollTimer); fillObs.disconnect(); stopFeedVideo(); };

  // append only reels we haven't rendered yet; new ones are prepended (newest-first)
  let rendered = new Set();
  function renderReels(reels, replace) {
    if (replace) { grid.replaceChildren(); rendered = new Set(); }
    const fresh = reels.filter((r) => !rendered.has(r.pk));
    // reels is newest-first; prepend in reverse so the newest ends up on top
    for (const r of fresh.slice().reverse()) {
      rendered.add(r.pk);
      const tile = lazyReelTile(r.pk);
      grid.prepend(tile);
      fillObs.observe(tile);
    }
  }

  function setBar(count, isRunning, scanned, total, foundNew) {
    if (isRunning) {
      const found = foundNew ? ` · ${foundNew} new` : '';
      bar.replaceChildren(
        el('span', { class: 'hint spin' }, `Scanning your likes… ${scanned}/${total}${found}`),
        el('button', { class: 'btn', disabled: '' }, '⟳ Updating…')
      );
    } else {
      bar.replaceChildren(
        el('span', { class: 'hint' }, count ? `${count} liked reel${count === 1 ? '' : 's'} cached` : 'No liked reels cached yet'),
        el('button', { class: 'btn', title: 'Scan for likes added since the last update', onclick: () => update(false) }, '⟳ Update'),
        el('button', { class: 'btn', title: 'Rebuild the whole list from scratch', onclick: () => update(true) }, '↻ Rescan all')
      );
    }
  }

  async function poll() {
    if (!active) return;
    let st;
    try { st = await api('/liked/status'); }
    catch (e) { if (e.message !== 'unauthorized') { note.style.display = ''; note.textContent = 'Liked error: ' + e.message; } return; }
    if (!active) return;
    renderReels(st.reels || [], false);
    if (st.state === 'running') {
      setBar(st.count, true, st.scanned, st.total, st.foundNew);
      note.style.display = (st.reels && st.reels.length) ? 'none' : '';
      if (!st.reels || !st.reels.length) note.textContent = 'Clicking through your likes in a background browser — new reels appear here as they\'re found (takes a minute or two).';
      pollTimer = setTimeout(poll, 1500);
    } else {
      setBar(st.count, false);
      if (st.state === 'error') { note.style.display = ''; note.textContent = st.error || 'Couldn\'t read your likes. Try reconnecting Instagram in Settings.'; }
      else if (!st.count) { note.style.display = ''; note.textContent = 'No liked reels cached yet. Hit “Update” to scan your recent likes (takes a minute or two).'; }
      else note.style.display = 'none';
    }
  }

  async function update(full) {
    clearTimeout(pollTimer);
    if (full) renderReels([], true); // clear the grid for a full rebuild
    setBar(rendered.size, true, 0, 24, 0);
    note.style.display = 'none';
    try { await postJson('/liked/start' + (full ? '?full=1' : ''), {}); }
    catch (e) { if (e.message !== 'unauthorized') { note.style.display = ''; note.textContent = 'Couldn\'t start: ' + e.message; } setBar(rendered.size, false); return; }
    poll();
  }

  poll(); // show the cached list instantly (and pick up an in-progress scan)
};

views.history = function () {
  const s = state.history;
  const pane = el('div', { class: 'scrollpane' });
  const wrap = el('div', { class: 'histwrap' });
  const sentinel = el('div', { class: 'sentinel' });
  pane.append(wrap, sentinel);
  main.append(pane);

  // fill a lazy tile's thumbnail once it scrolls near the viewport
  const fillObs = new IntersectionObserver(async (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const t = e.target;
      fillObs.unobserve(t);
      try {
        t._item = t._item || await resolveReel(t._pk);
        if (t._item.image) t._img.src = t._item.image;
      } catch { t.classList.add('dead'); }
    }
  }, { root: pane, rootMargin: '400px' });

  function dayLabel(ts) {
    const d = new Date(ts);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const that = new Date(ts); that.setHours(0, 0, 0, 0);
    const diff = Math.round((today - that) / 86400000);
    const rel = diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : null;
    const full = d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
    return rel ? `${rel} · ${full}` : full;
  }

  let lastDay = null;
  let curGrid = null;
  function appendItems(items) {
    for (const it of items) {
      const day = new Date(it.ts).toDateString();
      if (day !== lastDay) {
        lastDay = day;
        wrap.append(el('div', { class: 'dayhdr' }, dayLabel(it.ts)));
        curGrid = el('div', { class: 'exgrid' });
        wrap.append(curGrid);
      }
      const tile = lazyReelTile(it.pk);
      curGrid.append(tile);
      fillObs.observe(tile);
    }
  }

  async function loadMore() {
    if (s.loading || !s.more) return;
    s.loading = true;
    try {
      const data = await api('/history?offset=' + s.offset + '&limit=30');
      s.offset = data.offset;
      s.more = data.more;
      s.total = data.total;
      if (!data.items.length && !s.items.length) {
        wrap.append(el('div', { class: 'center-note' },
          'No watch history yet. Scroll through some reels and they\'ll appear here, grouped by the day you watched them.'));
        s.more = false;
        return;
      }
      s.items.push(...data.items);
      appendItems(data.items);
    } catch (e) {
      if (e.message !== 'unauthorized') { wrap.append(el('div', { class: 'center-note' }, 'History error: ' + e.message)); s.more = false; }
    } finally {
      s.loading = false;
    }
  }

  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) loadMore(); }, { root: pane, rootMargin: '700px' });
  io.observe(sentinel);
  state.cleanup = () => { io.disconnect(); fillObs.disconnect(); stopFeedVideo(); };

  if (s.items.length) appendItems(s.items);
  else loadMore();
};

/* ============================================================ DMs */

views.dms = function () {
  const s = state.dms;
  const side = el('div', { class: 'dmside' });
  const msgs = el('div', { class: 'dmmsgs' });
  const input = el('input', { type: 'text', placeholder: 'Message…' });
  const sendBtn = el('button', { class: 'btn primary' }, 'Send');
  const sendBar = el('div', { class: 'dmsend' }, input, sendBtn);
  const mainPane = el('div', { class: 'dmmain' }, msgs, sendBar);
  sendBar.style.display = 'none';
  main.append(el('div', { class: 'dmwrap' }, side, mainPane));

  // Reels shared as a plain permalink (e.g. sent from this app) come back as
  // link messages with no preview. Lazily resolve the thumbnail when visible.
  const reelObs = new IntersectionObserver(async (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const t = e.target;
      reelObs.unobserve(t);
      try { t._item = t._item || await resolveReel(t._pk); if (t._item.image) t.src = t._item.image; }
      catch { t.classList.add('dead'); }
    }
  }, { root: msgs, rootMargin: '300px' });

  function threadName(t) {
    if (t.title) return t.title;
    return t.users.map((u) => u.username).join(', ') || 'You';
  }

  function renderThreads() {
    side.replaceChildren(
      ...s.threads.map((t) => {
        const btn = el('button', { class: 'dmthread' + (t.unread ? ' unread' : '') + (s.active === t.id ? ' active' : '') },
          el('img', { src: (t.users[0] && t.users[0].pic) || '', referrerpolicy: 'no-referrer', loading: 'lazy' }),
          el('div', { class: 'tmeta' },
            el('div', { class: 'ttitle' }, threadName(t)),
            el('div', { class: 'tlast' }, t.last || '')
          )
        );
        btn.addEventListener('click', () => openThread(t));
        return btn;
      })
    );
    if (s.more) {
      side.append(el('button', { class: 'btn loadmore', onclick: loadThreads }, 'Load older chats'));
    }
  }

  // index of a clip message among all clips in the thread, counted from newest
  function clipFromNewest(m) {
    const clips = ordered.filter((x) => x.type === 'clip');
    const pos = clips.indexOf(m);
    return pos < 0 ? 0 : clips.length - 1 - pos;
  }

  const myReaction = (m) => {
    const r = (m.reactions || []).find((x) => x.uid === s.viewerId);
    return r ? r.emoji : null;
  };

  // map message -> its badge re-render fn, so a reaction made from the modal
  // updates the bubble in place
  const msgRenderers = new WeakMap();

  function reactToMessage(m, emoji) {
    const idx = clipFromNewest(m);
    const prev = (m.reactions || []).slice();
    // optimistic: replace the viewer's reaction
    m.reactions = (m.reactions || []).filter((x) => x.uid !== s.viewerId).concat([{ emoji, uid: s.viewerId }]);
    const rerender = msgRenderers.get(m);
    if (rerender) rerender();
    postJson('/react', { threadId: s.active, emoji, clipFromNewest: idx }).then(
      () => toast('Reacted ' + emoji),
      (e) => {
        m.reactions = prev; // roll back
        if (rerender) rerender();
        if (e.message !== 'unauthorized') toast('Reaction failed: ' + e.message);
      }
    );
  }

  function buildMsg(m, users) {
    const own = m.uid === s.viewerId;
    const wrap = el('div', { class: 'msg' + (own ? ' own' : '') + (m.system ? ' system' : '') });
    if (!own && !m.system && users[m.uid]) {
      wrap.append(el('div', { class: 'msender' }, users[m.uid].username));
    }
    const isClip = m.type === 'clip';
    const reactBtn = isClip ? el('button', { class: 'iconbtn', title: 'React to this reel' }, '🙂') : null;
    const badge = el('div', { class: 'mreacts' });

    function renderReacts() {
      const list = m.reactions || [];
      badge.replaceChildren(
        ...list.map((r) => el('span', { class: 'mreact' + (r.uid === s.viewerId ? ' me' : '') }, r.emoji))
      );
      if (reactBtn) reactBtn.textContent = myReaction(m) || '🙂';
    }
    msgRenderers.set(m, renderReacts);

    if (m.media) {
      const thumb = el('img', { class: 'mthumb', referrerpolicy: 'no-referrer', loading: 'lazy', src: m.media.image || '' });
      thumb.addEventListener('click', () =>
        openMedia(m.media, isClip ? { react: { current: () => myReaction(m), onPick: (e) => reactToMessage(m, e) } } : {})
      );
      wrap.append(thumb);
      const label = el('div', { class: 'mmedialabel' },
        m.media.user ? '@' + m.media.user.username : (m.media.type === 'video' ? 'video' : 'photo'),
        m.media.code ? el('button', { class: 'iconbtn', title: 'Copy link', onclick: () => copyLink(m.media) }, '🔗') : null,
        reactBtn
      );
      if (reactBtn) reactBtn.addEventListener('click', (ev) => { ev.stopPropagation(); showEmojiPicker(ev.currentTarget, (e) => reactToMessage(m, e)); });
      wrap.append(label);
    }
    if (m.reel) {
      // a shared reel that arrived as a bare link — render it like a clip card
      const thumb = el('img', { class: 'mthumb', referrerpolicy: 'no-referrer', loading: 'lazy', style: 'cursor:pointer' });
      thumb._pk = m.reel.pk;
      thumb.addEventListener('click', async () => {
        try { thumb._item = thumb._item || await resolveReel(m.reel.pk); openMedia(thumb._item); }
        catch { toast('That reel isn’t available anymore.'); }
      });
      reelObs.observe(thumb);
      wrap.append(thumb);
      wrap.append(el('div', { class: 'mmedialabel' },
        m.reel.kind === 'p' ? '🖼 Post' : '🎬 Reel',
        el('button', { class: 'iconbtn', title: 'Copy link', onclick: () => copyLink({ code: m.reel.code, productType: m.reel.kind === 'reel' ? 'clips' : null, type: 'video' }) }, '🔗')
      ));
    }
    if (m.text) {
      if (m.link) wrap.append(el('a', { href: m.link, target: '_blank', style: 'color:inherit' }, m.text));
      else wrap.append(el('div', null, m.text));
    }
    if (!m.text && !m.media && !m.reel) wrap.append(el('div', null, '[' + m.type + ']'));
    wrap.append(badge);
    renderReacts();
    wrap.title = fmtTime(m.ts);
    return wrap;
  }

  let thread = null; // current thread detail
  let ordered = []; // full thread messages, oldest-first (for clip indexing)

  async function openThread(t, cursor) {
    s.active = t.id;
    renderThreads();
    if (!cursor) msgs.replaceChildren(el('div', { class: 'center-note' }, 'Loading…'));
    try {
      const data = await api('/thread?id=' + encodeURIComponent(t.id) + '&cursor=' + encodeURIComponent(cursor || ''));
      if (data.viewerId) s.viewerId = data.viewerId;
      if (cursor && thread) {
        // prepend older messages, keep scroll anchored
        ordered = data.messages.concat(ordered);
        const oldHeight = msgs.scrollHeight;
        const nodes = data.messages.map((m) => buildMsg(m, data.users));
        msgs.querySelector('.loadmore')?.remove();
        msgs.prepend(...nodes);
        if (data.more) msgs.prepend(olderBtn(t, data.cursor));
        msgs.scrollTop += msgs.scrollHeight - oldHeight;
        thread.cursor = data.cursor;
      } else {
        thread = data;
        ordered = data.messages.slice();
        msgs.replaceChildren();
        if (data.more) msgs.append(olderBtn(t, data.cursor));
        msgs.append(...data.messages.map((m) => buildMsg(m, data.users)));
        msgs.scrollTop = msgs.scrollHeight;
        sendBar.style.display = '';
        input.focus();
      }
    } catch (e) {
      if (e.message !== 'unauthorized') msgs.replaceChildren(el('div', { class: 'center-note' }, 'Thread error: ' + e.message));
    }
  }

  function olderBtn(t, cursor) {
    return el('button', { class: 'btn loadmore' , onclick: (e) => { e.target.remove(); openThread(t, cursor); } }, 'Load older messages');
  }

  async function send() {
    const text = input.value.trim();
    if (!text || !s.active) return;
    sendBtn.disabled = true;
    try {
      await api('/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: s.active, text }),
      });
      input.value = '';
      msgs.append(buildMsg({ uid: s.viewerId, text, type: 'text', ts: Date.now() }, {}));
      msgs.scrollTop = msgs.scrollHeight;
    } catch (e) {
      if (e.message !== 'unauthorized') toast('Send failed: ' + e.message);
    } finally {
      sendBtn.disabled = false;
    }
  }
  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });

  async function loadThreads() {
    try {
      const data = await api('/inbox?cursor=' + encodeURIComponent(s.cursor || ''));
      s.viewerId = data.viewerId || s.viewerId;
      const seen = new Set(s.threads.map((t) => t.id));
      s.threads.push(...data.threads.filter((t) => !seen.has(t.id)));
      s.cursor = data.cursor;
      s.more = data.more && !!data.cursor;
      renderThreads();
    } catch (e) {
      if (e.message !== 'unauthorized') side.append(el('div', { class: 'center-note' }, 'Inbox error: ' + e.message));
    }
  }

  state.cleanup = () => { reelObs.disconnect(); stopFeedVideo(); };

  if (s.threads.length) renderThreads();
  else loadThreads();
  if (!s.active) msgs.append(el('div', { class: 'center-note' }, 'Pick a conversation'));
};

/* ============================================================ SETTINGS */

views.settings = function () {
  /* ---- one-click connect ---- */
  const connectBtn = el('button', { class: 'btn primary', style: 'font-size:15px;padding:12px 22px' }, '🔗 Connect Instagram');
  const cancelBtn = el('button', { class: 'btn', style: 'margin-left:8px;display:none' }, 'Cancel');
  const connectStatus = el('div', { style: 'margin:12px 0;min-height:20px' });
  let pollTimer = null;

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
    connectBtn.disabled = false;
    cancelBtn.style.display = 'none';
  }

  async function pollConnect() {
    try {
      const st = await (await fetch('/api/connect/status')).json();
      if (st.state === 'waiting') {
        connectStatus.textContent = 'A browser window has opened — log in to Instagram there. Waiting for login…';
        return;
      }
      stopPolling();
      connectStatus.replaceChildren(
        st.state === 'done'
          ? el('span', { class: 'ok' }, `✓ Connected as @${st.username}! Taking you to Reels…`)
          : el('span', { class: 'err' }, st.error || 'Connection failed.')
      );
      if (st.state === 'done') {
        refreshWho();
        setTimeout(() => setView('reels'), 1200);
      }
    } catch {}
  }

  connectBtn.addEventListener('click', async () => {
    connectBtn.disabled = true;
    cancelBtn.style.display = '';
    connectStatus.textContent = 'Opening a login window…';
    await fetch('/api/connect/start', { method: 'POST' });
    pollTimer = setInterval(pollConnect, 1500);
  });
  cancelBtn.addEventListener('click', () => fetch('/api/connect/cancel', { method: 'POST' }));

  /* ---- manual fallback ---- */
  const ta = el('textarea', { placeholder: 'Paste your instagram.com cookies here…\ne.g.  sessionid=…; csrftoken=…; ds_user_id=…; mid=…' });
  const ua = el('input', { type: 'text', placeholder: '(optional) paste your browser\'s User-Agent — keeps the session looking like the browser it came from' });
  const status = el('div', { style: 'margin:10px 0;min-height:20px' });
  const saveBtn = el('button', { class: 'btn primary' }, 'Save & test session');
  const logoutBtn = el('button', { class: 'btn', style: 'margin-left:8px' }, 'Forget session');

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    status.textContent = 'Checking with Instagram…';
    status.className = '';
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: ta.value, userAgent: ua.value }),
      });
      const data = await res.json();
      if (res.ok) {
        status.innerHTML = '';
        status.append(el('span', { class: 'ok' }, `✓ Logged in as @${data.username}. Pick a tab above.`));
        ta.value = '';
      } else {
        status.append(el('span', { class: 'err' }, data.error || 'Failed'));
      }
    } catch (e) {
      status.append(el('span', { class: 'err' }, String(e)));
    } finally {
      saveBtn.disabled = false;
    }
  });

  logoutBtn.addEventListener('click', async () => {
    await fetch('/api/session', { method: 'DELETE' });
    status.textContent = 'Session forgotten (cookies deleted from disk). This does not log you out of Instagram itself.';
    refreshWho();
  });

  const who = el('div', { class: 'kv', style: 'margin-bottom:14px' });
  async function refreshWho() {
    try {
      const sess = await (await fetch('/api/session')).json();
      who.textContent = sess.loggedIn ? `Current session: @${sess.username || 'unknown'}` : 'No session configured.';
    } catch {}
  }
  refreshWho();

  main.append(el('div', { class: 'scrollpane' }, el('div', { class: 'settings' },
    el('h2', null, 'Settings'),
    who,
    el('h3', null, 'Connect your Instagram account'),
    el('p', { class: 'kv' },
      'Click the button below — a small browser window opens on instagram.com. Log in there as usual ',
      '(it remembers you next time), and the window closes itself once you\'re in.'),
    el('div', null, connectBtn, cancelBtn),
    connectStatus,
    el('details', { style: 'margin-top:28px' },
      el('summary', { style: 'cursor:pointer;color:var(--dim)' }, 'Advanced: paste session cookies manually'),
      el('ol', null,
        el('li', null, 'Log in to instagram.com in your normal browser.'),
        el('li', null, 'Press F12 → Network tab → reload the page → click any request to instagram.com.'),
        el('li', null, 'In Request Headers, find the "cookie:" line, copy its whole value and paste it below.')
      ),
      ta,
      el('div', { style: 'margin-top:8px' }, ua),
      status,
      el('div', null, saveBtn)
    ),
    el('div', { style: 'margin-top:20px' }, logoutBtn),
    el('p', { class: 'kv', style: 'margin-top:24px' },
      'Cookies are stored only in data/session.json on this machine and are sent only to instagram.com. ',
      'This is an unofficial personal-use client: Instagram may change its private endpoints at any time, and unusual traffic patterns can trigger account checkpoints — this app deliberately uses the same endpoints and page sizes as the official web app to stay boring.')
  )));

  state.cleanup = stopPolling;

  // resume polling if a connect was already in progress (e.g. page reloaded)
  (async () => {
    try {
      const st = await (await fetch('/api/connect/status')).json();
      if (st.state === 'waiting') {
        connectBtn.disabled = true;
        cancelBtn.style.display = '';
        connectStatus.textContent = 'A browser window is open — log in to Instagram there. Waiting for login…';
        pollTimer = setInterval(pollConnect, 1500);
      }
    } catch {}
  })();
};

/* ============================================================ boot */

(async function boot() {
  try {
    const sess = await (await fetch('/api/session')).json();
    setView(sess.loggedIn ? 'reels' : 'settings');
  } catch {
    setView('settings');
  }
})();
