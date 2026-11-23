// Options: helper status, TV list (test / wake / find / default / edit / remove), the Add-TV
// trust flow (port of AddTvScreen), settings and help.
import { TargetApp } from './youtube.js';
import { getTvs, addTv, updateTv, removeTv, setDefault, getSettings, saveSettings, onChange, isValidHost } from './store.js';
import { callHost, HostError } from './bridge.js';
import { sendToTv, friendlyError, successText } from './sender.js';

const $ = (id) => document.getElementById(id);
const TEST_VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const CONNECT_WAIT_MS = 60_000;

let helper = null;      // last ping answer
const cardStatus = new Map(); // tv id -> { text, kind }: survives re-renders triggered by storage changes
let editing = null;     // TV being edited, or null when adding
let connectAbort = null;

init();

async function init() {
  $('ext-id').textContent = chrome.runtime.id;
  $('helper-recheck').onclick = checkHelper;
  $('tvform').onsubmit = (e) => { e.preventDefault(); connectFlow(); };
  $('f-save').onclick = saveWithoutConnecting;
  $('f-cancel').onclick = resetForm;
  $('connect-cancel').onclick = () => connectAbort?.abort();
  for (const [id, key] of Object.entries({ 's-wake': 'wakeTv', 's-default': 'alwaysUseDefault', 's-relocate': 'autoRelocate' })) {
    $(id).onchange = () => saveSettings({ [key]: $(id).checked });
  }
  onChange(() => { renderTvs(); loadSettings(); });
  await Promise.all([checkHelper(), renderTvs(), loadSettings(), showShortcut()]);
}

// ----------------------------------------------------------------- helper

async function checkHelper() {
  const el = $('helper-status');
  el.className = 'status busy';
  el.textContent = 'Checking…';
  try {
    helper = await callHost({ cmd: 'ping' }, { timeoutMs: 8_000 });
    if (!helper.adb) {
      el.className = 'status err';
      el.textContent = `Helper ${helper.version} runs, but adb was not found. Install Android platform-tools, or set TUBEBEAM_ADB.`;
      return;
    }
    el.className = 'status ok';
    el.textContent = `Helper ${helper.version} OK · ${helper.adbVersion || 'adb'} at ${helper.adb}` +
      (helper.fingerprint ? ` · this computer's ADB key: ${helper.fingerprint}` : '');
  } catch (e) {
    helper = null;
    el.className = 'status err';
    el.textContent = friendlyError(e);
    $('helper-install').open = true;
  }
}

// ----------------------------------------------------------------- TV list

async function renderTvs() {
  const tvs = await getTvs();
  const list = $('tv-list');
  list.textContent = '';
  $('no-tvs').hidden = tvs.length > 0;
  for (const tv of tvs) list.appendChild(card(tv));
  for (const [id, st] of cardStatus) {
    const el = list.querySelector(`.card[data-id="${id}"] .status`);
    if (el) { el.className = `status ${st.kind}`; el.textContent = st.text; }
  }
}

function setCardStatus(id, text, kind) {
  cardStatus.set(id, { text, kind });
  const el = document.querySelector(`.card[data-id="${id}"] .status`);
  if (el) { el.className = `status ${kind}`; el.textContent = text; }
}

function setCardBusy(id, busy) {
  for (const b of document.querySelectorAll(`.card[data-id="${id}"] button`)) b.disabled = busy;
}

function card(tv) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = tv.id;
  el.innerHTML = `
    <div class="head">
      <span class="name"></span>
      <span class="addr"></span>
      <span class="badge player"></span>
      <span class="badge default" hidden>default</span>
      <span class="badge seen"></span>
    </div>
    <div class="status"></div>
    <div class="actions row">
      <button class="small" data-act="test">Test</button>
      <button class="small" data-act="send">Send test video</button>
      <button class="small" data-act="wake">Wake</button>
      <button class="small" data-act="find" title="Look for this TV on the network by serial">Find on network</button>
      <button class="small" data-act="default"></button>
      <button class="small" data-act="edit">Edit</button>
      <button class="small" data-act="remove">Remove</button>
    </div>`;
  el.querySelector('.name').textContent = tv.name;
  el.querySelector('.addr').textContent = `${tv.host}:${tv.port}`;
  el.querySelector('.player').textContent = TargetApp.displayName(tv.targetPackage);
  el.querySelector('.player').title = tv.targetPackage || 'Detected on the TV at send time';
  el.querySelector('.badge.default').hidden = !tv.isDefault;
  el.querySelector('.seen').textContent = tv.lastSeenOk ? `last OK ${relative(tv.lastSeenOk)}` : 'never used';
  if (tv.serial) el.querySelector('.seen').title = tv.serial;
  el.querySelector('[data-act=default]').textContent = tv.isDefault ? 'Clear default' : 'Make default';
  el.querySelector('[data-act=find]').disabled = !tv.serial;
  if (!tv.serial) el.querySelector('[data-act=find]').title = 'Run Test once so the TV\'s serial is known';
  el.querySelector('.actions').onclick = (e) => {
    const act = e.target.dataset?.act;
    if (act) action(act, tv);
  };
  return el;
}

async function action(act, tv) {
  const busy = (text) => { setCardStatus(tv.id, text, 'busy'); setCardBusy(tv.id, true); };
  const done = (text, ok = true) => { setCardStatus(tv.id, text, ok ? 'ok' : 'err'); setCardBusy(tv.id, false); };
  if (act === 'default') return setDefault(tv.isDefault ? null : tv.id);
  if (act === 'edit') return startEdit(tv);
  if (act === 'remove') {
    if (confirm(`Remove ${tv.name}?`)) await removeTv(tv.id);
    return;
  }
  try {
    if (act === 'test') {
      busy(`Connecting to ${tv.host}…`);
      const r = await callHost({ cmd: 'test', host: tv.host, port: tv.port, timeoutMs: CONNECT_WAIT_MS }, {
        timeoutMs: CONNECT_WAIT_MS + 5_000,
        onProgress: (p) => { if (p.progress === 'waiting_for_approval') busy(`Look at ${tv.name}: tick "Always allow from this computer" and press OK.`); },
      });
      const patch = { lastSeenOk: Date.now() };
      if (!tv.serial && r.identity) patch.serial = r.identity;
      if (!tv.targetPackage && r.package) patch.targetPackage = r.package;
      await updateTv(tv.id, patch);
      done(`${r.model || 'TV'} · Android ${r.androidVersion || '?'} · ${r.candidates.length ? r.candidates.map(TargetApp.displayName).join(', ') : 'no player app found'}`, r.candidates.length > 0);
    } else if (act === 'send') {
      busy(`Sending a test video to ${tv.name}…`);
      const r = await sendToTv(tv, TEST_VIDEO, { onProgress: (p) => { if (p.phase === 'searching') busy('Not at the stored address, searching the network…'); } });
      done(`${successText(tv, r, false)} ✓ (${r.durationMs} ms, ${TargetApp.displayName(r.packageUsed)})`);
    } else if (act === 'wake') {
      busy(`Waking ${tv.name}…`);
      await callHost({ cmd: 'wake', host: tv.host, port: tv.port }, { timeoutMs: 15_000 });
      await updateTv(tv.id, { lastSeenOk: Date.now() });
      done('Wake sent ✓');
    } else if (act === 'find') {
      busy('Sweeping the local network for TVs with ADB on…');
      const r = await callHost({ cmd: 'find', identity: tv.serial, port: tv.port, exclude: null }, {
        timeoutMs: 60_000,
        onProgress: (p) => { if (p.progress === 'verifying') busy(`Checking ${p.count} candidate${p.count === 1 ? '' : 's'}…`); },
      });
      if (r.host !== tv.host) await updateTv(tv.id, { host: r.host, lastSeenOk: Date.now() });
      done(r.host === tv.host ? `Found at the stored address ${r.host} ✓` : `Found at ${r.host}, address updated ✓`);
    }
  } catch (e) {
    done(friendlyError(e, tv), false);
  }
}

function relative(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// ----------------------------------------------------------------- add / edit form

function readForm() {
  const name = $('f-name').value.trim();
  const host = $('f-host').value.trim();
  const port = Number($('f-port').value) || 5555;
  if (!name) throw new Error('Give the TV a name.');
  if (!isValidHost(host)) throw new Error('Enter the TV\'s IP address, e.g. 192.168.1.50.');
  return { name, host, port };
}

function startEdit(tv) {
  editing = tv;
  $('form-title').textContent = `Edit ${tv.name}`;
  $('f-name').value = tv.name;
  $('f-host').value = tv.host;
  $('f-port').value = tv.port;
  fillPackages(tv.targetPackage ? [tv.targetPackage] : [], tv.targetPackage);
  $('f-pkg-wrap').hidden = false;
  $('f-save').hidden = false;
  $('f-cancel').hidden = false;
  $('f-hint').textContent = 'Connect re-checks the TV; Save keeps your edits as they are.';
  $('add').scrollIntoView({ behavior: 'smooth' });
}

function resetForm() {
  editing = null;
  $('form-title').textContent = 'Add a TV';
  $('tvform').reset();
  $('f-port').value = 5555;
  $('f-pkg-wrap').hidden = true;
  $('f-save').hidden = true;
  $('f-cancel').hidden = true;
  $('f-hint').textContent = 'Connect checks the TV, detects SmartTube and saves it.';
  $('connect-panel').hidden = true;
  $('connect-result').hidden = true;
}

function fillPackages(candidates, selected) {
  const sel = $('f-pkg');
  sel.textContent = '';
  const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; sel.appendChild(o); };
  add('', 'auto-detect at send time');
  const seen = new Set();
  for (const p of [...candidates, ...TargetApp.PREFERRED]) {
    if (seen.has(p)) continue;
    seen.add(p);
    add(p, `${TargetApp.displayName(p)} (${p})${candidates.includes(p) ? ' · installed' : ''}`);
  }
  sel.value = selected || '';
}

async function saveWithoutConnecting() {
  try {
    const f = readForm();
    const targetPackage = $('f-pkg').value || null;
    if (editing) await updateTv(editing.id, { ...f, targetPackage });
    else await addTv({ ...f, targetPackage });
    resetForm();
  } catch (e) {
    showResult(e.message, false);
  }
}

async function connectFlow() {
  let f;
  try { f = readForm(); } catch (e) { return showResult(e.message, false); }
  const panel = $('connect-panel');
  panel.hidden = false;
  $('connect-result').hidden = true;
  $('connect-title').textContent = `Connecting to ${f.host}…`;
  $('connect-msg').className = 'status busy';
  $('connect-msg').textContent = 'Opening an ADB connection.';
  $('connect-fp').hidden = true;
  $('f-connect').disabled = true;
  connectAbort = new AbortController();
  try {
    const r = await callHost({ cmd: 'test', host: f.host, port: f.port, timeoutMs: CONNECT_WAIT_MS }, {
      timeoutMs: CONNECT_WAIT_MS + 5_000,
      signal: connectAbort.signal,
      onProgress: (p) => {
        if (p.progress === 'waiting_for_approval') {
          $('connect-title').textContent = 'Look at your TV';
          $('connect-msg').textContent = 'It is asking whether to allow debugging from this computer. Tick "Always allow from this computer" and press OK.';
          if (helper?.fingerprint) {
            $('connect-fp').hidden = false;
            $('connect-fp').textContent = `The fingerprint on the TV should read ${helper.fingerprint}`;
          }
        } else if (p.progress === 'reading') {
          $('connect-title').textContent = 'Connected';
          $('connect-msg').textContent = 'Reading the TV\'s details…';
        }
      },
    });
    const targetPackage = editing ? ($('f-pkg').value || r.package || null) : (r.package || null);
    const patch = { ...f, targetPackage, serial: r.identity || editing?.serial || null, lastSeenOk: Date.now() };
    const tv = editing ? await updateTv(editing.id, patch) : await addTv(patch);
    panel.hidden = true;
    const what = `${r.model || 'TV'} (Android ${r.androidVersion || '?'}), player: ${r.candidates.length ? TargetApp.displayName(r.package) : 'none found'}`;
    const btn = document.createElement('button');
    btn.className = 'small primary';
    btn.textContent = 'Send a test video';
    btn.onclick = () => action('send', tv);
    showResult(`Connected to ${what}. Saved as “${tv.name}”.`, r.candidates.length > 0, btn);
    const wasEditing = !!editing;
    resetForm();
    if (wasEditing) $('connect-result').hidden = true;
  } catch (e) {
    panel.hidden = true;
    let msg = friendlyError(e, { name: f.name, port: f.port });
    if (e instanceof HostError && e.code === 'refused') msg += ' Only the classic port-5555 network debugging is supported (not Android 11+ Wireless debugging).';
    if (e instanceof HostError && e.code === 'unauthorized') msg = 'The TV did not approve this computer in time. Press Connect again and accept the prompt on the TV.';
    showResult(msg, false);
  } finally {
    $('f-connect').disabled = false;
    connectAbort = null;
  }
}

function showResult(text, ok, extra) {
  const el = $('connect-result');
  el.hidden = false;
  el.className = `row status ${ok ? 'ok' : 'err'}`;
  el.textContent = text;
  if (extra) el.appendChild(extra);
}

// ----------------------------------------------------------------- settings

async function loadSettings() {
  const s = await getSettings();
  $('s-wake').checked = s.wakeTv;
  $('s-default').checked = s.alwaysUseDefault;
  $('s-relocate').checked = s.autoRelocate;
}

async function showShortcut() {
  try {
    const cmd = (await chrome.commands.getAll()).find((c) => c.name === 'send-current');
    $('shortcut').textContent = cmd?.shortcut || 'unset';
  } catch { /* not available */ }
}
