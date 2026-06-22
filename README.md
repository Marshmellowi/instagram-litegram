# ⚡ LiteGram

A resource-friendly, local Instagram client for Windows (or anywhere Node runs).
Built because the official web app leaks memory on every reel you scroll; this one
keeps RAM flat no matter how long you browse.

**Features:** Reels • Home feed • Explore • **🔖 Saved reels** • **❤️ Liked
reels** • **🕘 Watch history** • DMs (read, send text, react to reels) • like,
save, read comments (incl. GIF comments) • **send-to-friends (share to DM)** on
any post or reel • a 🔗 Copy-link button on every reel/post.

### Saved, Liked and History tabs

- **🔖 Saved** pulls your saved reels straight from Instagram's web API
  (`feed/saved/posts`) — a thumbnail grid; tap any tile to play it with the full
  like / comment / save / send / copy-link controls.
- **❤️ Liked** shows reels you've liked, from a **cache that's saved to disk**
  (`data/liked-reels.json`), so the tab opens instantly. Instagram removed the
  web "liked feed" REST endpoint (it now 400s for everyone, the same way
  un-liking does), and its "Your activity › Likes" page is built to resist
  scraping — the thumbnails carry no links, ids, or media data anywhere
  readable. The one thing that *does* work is that clicking a tile opens the real
  post, so building the cache drives the hidden headless browser to click
  through your likes, read each post's link, and keep the reels among them.
  Because it clicks one item at a time it's slow, so it's **not run on open** —
  instead there are two buttons:
  - **⟳ Update** — scans your newest likes and **stops the moment it reaches the
    last like it already cached**, so after the first build it only pulls in
    reels you've liked since. Usually a few seconds.
  - **↻ Rescan all** — rebuilds the whole list from scratch (use this if you've
    un-liked things and want them gone).

  Both run in the background with a live progress line ("Scanning your likes…
  6/24 · 2 new") and new reels appear as they're found. The first build (or a
  Rescan) takes a minute or two; the cache then persists across restarts.
  Thumbnails are re-fetched on demand (the stored URLs expire), so a tile for a
  since-deleted reel shows dimmed.
  If the headless browser hits a "Continue as …" re-login screen, it clicks
  through automatically; if Liked ever comes back empty unexpectedly, reconnect
  Instagram from Settings and try again.
- **🕘 History** is a *local* watch history: LiteGram already remembers which
  reels you've scrolled past, and this tab groups them by the day you watched
  them (Today / Yesterday / date). Instagram itself exposes no reel-view history
  through the web, so this is reconstructed on your machine and **only covers
  reels watched from this version onward** — it fills in as you browse. Reels
  are re-fetched on demand to replay (their original URLs expire), so a tile for
  a since-deleted reel will show dimmed.

## Why it stays light

- **One `<video>` element, ever, in the reels view.** Each swipe recycles it
  (`pause → remove src → load`), so old video buffers are actually released
  instead of piling up in the DOM like on instagram.com.
- **Hard DOM caps** on Home (25 cards) and Explore (240 tiles): scrolled-past
  content is removed from the top as new content appends.
- The server **slims Instagram's huge API responses** to ~1 KB per item before
  they reach the browser, and in-memory item lists are capped too.
- Zero npm dependencies; the server is a single `node:http` file.

## Setup

1. Install [Node.js](https://nodejs.org) 18+ (you have it if `node --version` works).
2. `node server.js` (or double-click `start.cmd`)
3. Open <http://localhost:3117>
4. Go to **⚙ Settings** → click **🔗 Connect Instagram**. A small browser window
   (your installed Chrome/Edge) opens on instagram.com — log in there as usual.
   The window closes itself once you're in, and the app captures the session
   automatically. The login window uses its own isolated browser profile (in
   `data/browser-profile`), so it remembers you and reconnecting later is instant.

There's also a manual fallback under *Advanced* in Settings (paste your
`cookie:` header from DevTools) in case no Chrome/Edge is installed.

Cookies are stored only in `data/session.json` on your machine and are only ever
sent to `instagram.com`. Use **Forget session** to delete them.

**Reel captions:** tap a reel's description to expand it into a scrollable,
semi-transparent panel (up to 40% of the screen height, anchored at the bottom).
Tap the dimmed area to close; it also closes automatically when you change reels.

## Keyboard shortcuts (Reels)

| Key | Action |
| --- | --- |
| `↓` / `j` / scroll down | next reel |
| `↑` / `k` / scroll up | previous reel |
| `Space` / click | pause / play |
| `m` | mute / unmute |
| `l` | like current reel |
| `s` | save / unsave current reel |
| `f` | send current reel to friends (DM) |
| `c` | copy link to current reel |

On reels the right-hand buttons are like (🤍/❤️), comments (💬, opens a side
drawer), save (🔖), send-to-friends (📨), copy-link (🔗), open-on-IG (↗) and a
**mute button with a volume slider** beneath it. The slider sets the playback
volume (remembered across reels and sessions); dragging it to zero mutes, and
`m` still toggles mute. The chosen volume applies to Home, Explore and the
saved/liked/history players too. Home-feed cards and the Explore/DM media viewer
have the same controls.
**Send to friends** opens a searchable picker of your DM conversations; tick one
or more, add an optional message, and Send.

**Reels in DMs:** a reel shared as a plain link (which is how this app sends
them) arrives with no preview from Instagram, so the DM view detects the reel/post
link, shows it as a thumbnail card, and plays it in place when tapped — instead
of a bare URL. Thumbnails are fetched on demand as messages scroll into view.

### How sending works (and why it's browser-assisted)

Instagram's web app delivers DMs over a realtime websocket, not a REST endpoint
— every REST send route just redirects a server request to the login page. So
**sending a DM or sharing a reel briefly launches a hidden (headless) browser**
using your existing login, opens the chat, types the message, and presses send,
then closes. This only happens when you actually hit Send — scrolling, reels,
and feeds stay fully lightweight. A reel is shared as its link, which Instagram
unfurls into a playable reel card in the chat. Each send also re-syncs your
session cookies, so the headless browser never knocks out your main session.

Sending takes a few seconds per recipient (the browser spin-up); the Send button
shows "Sending…" while it works.

**Reacting to a reel in a DM** works the same way: on a reel in a chat, click the
🙂 button (in the message *or* in the reel preview that opens when you tap the
thumbnail) and pick a reaction. The picker shows the six quick reactions
(❤️ 😂 😮 😢 😡 👍) plus a **＋** that opens a wider grid of facial-expression emojis.
The headless browser hovers the message, opens its react tray (or Instagram's full
emoji picker for the wider set), and taps the emoji. It targets the message by
recency, so it's most reliable on recently-received reels. (The expanded set covers
smileys/expressions; non-face emojis like 🔥/🎉 aren't reachable through the picker
automation and will report back rather than react with the wrong one.)

**Existing reactions are shown** under each message as emoji chips; the ones you
added are highlighted, and the 🙂 button shows your current reaction so you can
see at a glance what you've already reacted to.

### Note on un-liking

Liking and saving work normally. **Un-liking, however, isn't supported from this
client**: Instagram removed the REST un-like endpoint for web sessions (it now
only works through their internal GraphQL, which needs per-page security tokens
this lightweight client doesn't replicate). If you tap an already-liked heart,
it will briefly toggle then revert with a notice. To remove a like, do it in the
official app/site. (Saving/un-saving is unaffected and toggles both ways.)

## Caveats

- This is an **unofficial personal-use client** that talks to the same private
  web API the instagram.com frontend uses. Instagram can change those endpoints
  whenever they like; if a tab stops working, the error banner will say which
  endpoint failed so it can be updated in `server.js`.
- Automated/third-party access is against Instagram's ToS. The app mimics normal
  web-client traffic (same endpoints, headers, and page sizes, no polling or
  bulk fetching), but use it with your own account at your own risk.
- Logging out of Instagram in your browser invalidates the pasted `sessionid` —
  just paste fresh cookies when that happens.
- Media URLs from the API are signed and expire after a few hours; if an old
  item won't play, refresh the feed.
- Liking/unliking the same post many times in quick succession (e.g. rapid
  testing) can trigger a temporary "action blocked" soft-limit from Instagram,
  during which API calls return errors for a few minutes. It clears on its own;
  just don't spam the like button.
