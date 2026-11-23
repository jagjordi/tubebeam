// Toolbar popup: TubeBeam's share sheet. One TV (or a default) sends at once and closes;
// otherwise it is a picker with reachability dots and "Remember my choice".
import { parseYouTube, thumbnailUrl, formatSeconds } from './youtube.js';
import { getTvs, getSettings, setDefault, pickTarget } from './store.js';
import { probeAll } from './bridge.js';
import { sendToTv, friendlyError, successText } from './sender.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search); // ?url=…&nosend for manual testing
let video = null;
let tvs = [];
let settings;
let interacted = false;
let closeTimer = null;

init().catch((e) => setStatus(e.message || String(e), true));

async function init() {
  [tvs, settings] = await Promise.all([getTvs(), getSettings()]);
  video = await detectVideo();
  renderVideo();
  renderTvs();

  $('options').onclick = (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
  $('addtv').onclick = () => chrome.runtime.openOptionsPage();
  $('pasteform').onsubmit = (e) => {
    e.preventDefault();
    const v = parseYouTube($('paste').value);
    if (!v) return setStatus('Not a YouTube video link', true);
    video = { ...v, title: null };
    setStatus('');
    renderVideo();
  };
  for (const ev of ['pointerdown', 'keydown']) {
    document.addEventListener(ev, () => { interacted = true; clearTimeout(closeTimer); });
  }

  probe();
  const target = video && !params.has('nosend') ? pickTarget(tvs, settings) : null;
  if (target) send(target, false, true);
}

async function detectVideo() {
  if (params.get('url')) {
    const v = parseYouTube(params.get('url'));
    return v && { ...v, title: params.get('title') };
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const v = parseYouTube(tab?.url);
    return v && { ...v, title: cleanTitle(tab.title) };
  } catch {
    return null;
  }
}

const cleanTitle = (t) => (t || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube( Music)?$/, '').trim();

function renderVideo() {
  $('video').hidden = !video;
  $('novideo').hidden = !!video;
  if (video) {
    $('thumb').src = thumbnailUrl(video.videoId);
    $('title').textContent = video.title || video.url;
    const bits = [`youtube.com/watch?v=${video.videoId}`];
    if (video.startSeconds > 0) bits.push(`from ${formatSeconds(video.startSeconds)}`);
    if (video.playlistId) bits.push('in a playlist');
    $('sub').textContent = bits.join(' · ');
  }
  for (const b of document.querySelectorAll('li.tv button')) b.disabled = !video;
}

function renderTvs() {
  const list = $('tvs');
  list.textContent = '';
  $('empty').hidden = tvs.length > 0;
  $('rememberwrap').hidden = tvs.length < 2;
  for (const tv of tvs) {
    const li = document.createElement('li');
    li.className = 'tv';
    li.dataset.id = tv.id;
    li.innerHTML = `
      <div class="main">
        <span class="dot" title="Checking…"></span>
        <div class="info"><div class="name"></div><div class="addr"></div></div>
        <button class="send primary small">Send</button>
        <button class="queue small" title="Add to SmartTube's playback queue">Queue</button>
      </div>
      <div class="row-status status"></div>`;
    li.querySelector('.name').textContent = tv.name + (tv.isDefault ? ' ★' : '');
    li.querySelector('.addr').textContent = `${tv.host}${tv.port !== 5555 ? ':' + tv.port : ''}`;
    li.querySelector('.send').onclick = () => send(tv, false, false);
    li.querySelector('.queue').onclick = () => send(tv, true, false);
    for (const b of li.querySelectorAll('button')) b.disabled = !video;
    list.appendChild(li);
  }
}

async function probe() {
  if (!tvs.length) return;
  try {
    const results = await probeAll(tvs);
    for (const tv of tvs) {
      const dot = rowOf(tv.id)?.querySelector('.dot');
      const state = results[`${tv.host}:${tv.port}`] || 'unknown';
      if (!dot) continue;
      dot.className = `dot ${state}`;
      dot.title = { open: 'Reachable', closed: 'Nothing listens on the ADB port (network debugging off?)', unreachable: "Can't reach this address" }[state] || 'Unknown';
    }
  } catch (e) {
    // Most likely the helper is not installed; say so once, up front.
    setStatus(friendlyError(e), true);
  }
}

const rowOf = (id) => document.querySelector(`li.tv[data-id="${id}"]`);

async function send(tv, enqueue, auto) {
  if (!video) return;
  const row = rowOf(tv.id);
  const buttons = row.querySelectorAll('button');
  for (const b of buttons) b.disabled = true;
  rowStatus(row, enqueue ? `Queueing on ${tv.name}…` : `Sending to ${tv.name}…`, 'busy');
  try {
    const result = await sendToTv(tv, video.url, {
      enqueue,
      onProgress: (p) => {
        if (p.phase === 'searching') rowStatus(row, `${tv.host} doesn't answer, looking for ${tv.name} on the network…`, 'busy');
        if (p.phase === 'relocated') rowStatus(row, `Found at ${p.host}, retrying…`, 'busy');
      },
    });
    rowStatus(row, `${successText(tv, result, enqueue)} ✓`, 'ok');
    if ($('remember').checked && tvs.length > 1) await setDefault(tv.id);
    if (auto && !interacted) closeTimer = setTimeout(() => window.close(), 1400);
  } catch (e) {
    const retry = document.createElement('button');
    retry.className = 'link';
    retry.textContent = 'Retry';
    retry.onclick = () => send(tv, enqueue, false);
    rowStatus(row, friendlyError(e, tv), 'err', retry);
    if (['no_host', 'host_forbidden', 'host_crashed', 'unauthorized', 'no_adb'].includes(e.code)) {
      const opt = document.createElement('button');
      opt.className = 'link';
      opt.textContent = 'Open options';
      opt.onclick = () => chrome.runtime.openOptionsPage();
      row.querySelector('.row-status').appendChild(opt);
    }
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

function rowStatus(row, text, kind, extra) {
  const el = row.querySelector('.row-status');
  el.className = `row-status status ${kind || ''}`;
  el.textContent = text;
  if (extra) el.appendChild(extra);
}

function setStatus(text, isError) {
  const el = $('status');
  el.textContent = text;
  el.className = isError ? 'err' : '';
}
