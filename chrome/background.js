// Service worker: context menus, keyboard command, notifications. The popup and options pages
// talk to the helper directly; this file only handles entry points that have no UI of their own.

import { parseYouTube } from './youtube.js';
import { getTvs, getSettings, onChange, pickTarget } from './store.js';
import { sendToTv, friendlyError, successText } from './sender.js';

const VIDEO_PATTERNS = [
  '*://*.youtube.com/watch*', '*://*.youtube.com/shorts/*', '*://*.youtube.com/live/*',
  '*://*.youtube.com/embed/*', '*://youtu.be/*', '*://*.youtube-nocookie.com/embed/*',
];
// Two copies of every entry: on links to videos anywhere, and on a video page itself.
// YouTube replaces the context menu on its own player, so there right-click next to it or shift+right-click.
const SCOPES = {
  link: { contexts: ['link'], targetUrlPatterns: VIDEO_PATTERNS },
  page: { contexts: ['page', 'frame', 'video'], documentUrlPatterns: VIDEO_PATTERNS },
};
const ACTIONS = { send: 'Send to TV', queue: 'Queue on TV' };

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await rebuildMenus();
  if (reason === 'install' && !(await getTvs()).length) chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(rebuildMenus);
onChange(rebuildMenus);

let rebuilding = null;
function rebuildMenus() {
  // Serialise: storage can change several times in a row and removeAll/create must not interleave.
  rebuilding = (rebuilding || Promise.resolve()).then(doRebuildMenus).catch((e) => console.warn('menus', e));
  return rebuilding;
}

async function doRebuildMenus() {
  const tvs = await getTvs();
  await chrome.contextMenus.removeAll();
  for (const [scope, opts] of Object.entries(SCOPES)) {
    if (tvs.length === 0) {
      chrome.contextMenus.create({ id: `${scope}-setup`, title: 'Send to TV (add a TV first)…', ...opts });
      continue;
    }
    for (const [action, title] of Object.entries(ACTIONS)) {
      if (tvs.length === 1) {
        chrome.contextMenus.create({ id: `${scope}-${action}:${tvs[0].id}`, title, ...opts });
      } else {
        const parentId = `${scope}-${action}`;
        chrome.contextMenus.create({ id: parentId, title, ...opts });
        for (const tv of tvs) {
          chrome.contextMenus.create({ id: `${parentId}:${tv.id}`, parentId, title: tv.isDefault ? `${tv.name} ★` : tv.name, ...opts });
        }
      }
    }
  }
}

chrome.contextMenus.onClicked.addListener(async (info) => {
  const m = /^(?:link|page)-(setup|send|queue)(?::(.+))?$/.exec(String(info.menuItemId));
  if (!m) return;
  if (m[1] === 'setup') return chrome.runtime.openOptionsPage();
  const video = [info.linkUrl, info.frameUrl, info.pageUrl].map(parseYouTube).find(Boolean);
  if (!video) return notify('Not a YouTube video', info.linkUrl || info.pageUrl || '');
  const tv = (await getTvs()).find((t) => t.id === m[2]);
  if (!tv) return notify('TV not found', 'That TV was removed. Right-click again.');
  await sendWithNotification(tv, video.url, m[1] === 'queue');
});

// Keyboard shortcut: send the current tab's video to the TV TubeBeam would pick on its own.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'send-current') return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const video = parseYouTube(tab?.url);
  if (!video) return notify('Not a YouTube video', 'Open a YouTube video first, then press the shortcut.');
  const tvs = await getTvs();
  if (!tvs.length) { chrome.runtime.openOptionsPage(); return; }
  const tv = pickTarget(tvs, await getSettings());
  if (tv) return sendWithNotification(tv, video.url, false);
  try { await chrome.action.openPopup(); } catch { notify('Choose a TV', 'Several TVs are set up and none is the default. Use the toolbar button to pick one.'); }
});

async function sendWithNotification(tv, url, enqueue) {
  const nid = notify(enqueue ? `Queueing on ${tv.name}…` : `Sending to ${tv.name}…`, url);
  try {
    const result = await sendToTv(tv, url, {
      enqueue,
      onProgress: (p) => {
        if (p.phase === 'searching') notify(`${tv.name} moved?`, 'Looking for it on the network…', nid);
        if (p.phase === 'relocated') notify(`Found ${tv.name} at ${p.host}`, 'Retrying…', nid);
      },
    });
    notify(`${successText(tv, result, enqueue)} ✓`, url, nid);
  } catch (e) {
    notify(enqueue ? 'Queue failed' : 'Send failed', friendlyError(e, tv), nid);
  }
}

function notify(title, message, id) {
  const nid = id || `tubebeam-${Date.now()}`;
  const opts = { type: 'basic', iconUrl: 'icons/icon128.png', title, message: String(message).slice(0, 300) };
  if (id) chrome.notifications.update(nid, opts); else chrome.notifications.create(nid, opts);
  return nid;
}
