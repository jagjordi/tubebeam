// TV list and settings in chrome.storage.sync (tiny; follows the browser profile).

const KEY_TVS = 'tvs';
const KEY_SETTINGS = 'settings';

export const DEFAULT_SETTINGS = {
  /** Send KEYCODE_WAKEUP before the VIEW intent. */
  wakeTv: true,
  /** With a default TV set, send straight to it instead of showing the picker. */
  alwaysUseDefault: true,
  /** If a TV's stored IP stops answering, look for it on the LAN by serial and retry. */
  autoRelocate: true,
};

/**
 * TV record: { id, name, host, port, targetPackage|null, isDefault, lastSeenOk|null, serial|null, sortOrder }
 * `serial` is the identity read over ADB ("serial:…" or "android_id:…"); it lets us find the TV after an IP change.
 */
export async function getTvs() {
  const { [KEY_TVS]: tvs = [] } = await chrome.storage.sync.get(KEY_TVS);
  return [...tvs].sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name));
}

async function saveTvs(tvs) {
  await chrome.storage.sync.set({ [KEY_TVS]: tvs });
}

export async function addTv({ name, host, port = 5555, targetPackage = null, serial = null }) {
  const tvs = await getTvs();
  const tv = {
    id: crypto.randomUUID(), name: name.trim(), host: host.trim(), port: Number(port) || 5555,
    targetPackage: targetPackage || null, isDefault: false, lastSeenOk: null, serial: serial || null,
    sortOrder: tvs.length ? Math.max(...tvs.map((t) => t.sortOrder ?? 0)) + 1 : 0,
  };
  await saveTvs([...tvs, tv]);
  return tv;
}

export async function updateTv(id, patch) {
  const tvs = await getTvs();
  const i = tvs.findIndex((t) => t.id === id);
  if (i < 0) return null;
  tvs[i] = { ...tvs[i], ...patch };
  await saveTvs(tvs);
  return tvs[i];
}

export async function removeTv(id) {
  await saveTvs((await getTvs()).filter((t) => t.id !== id));
}

/** Makes `id` the default (null clears the default). */
export async function setDefault(id) {
  await saveTvs((await getTvs()).map((t) => ({ ...t, isDefault: t.id === id })));
}

export async function getSettings() {
  const { [KEY_SETTINGS]: s = {} } = await chrome.storage.sync.get(KEY_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...s };
}

export async function saveSettings(patch) {
  const s = { ...(await getSettings()), ...patch };
  await chrome.storage.sync.set({ [KEY_SETTINGS]: s });
  return s;
}

/** Fires whenever TVs or settings change (from any extension page). */
export function onChange(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && (changes[KEY_TVS] || changes[KEY_SETTINGS])) cb(changes);
  });
}

/**
 * The TV to send to without asking, like TubeBeam's share sheet: the only TV, or the default
 * when "always use default" is on. null means a picker is needed (or there are no TVs).
 */
export function pickTarget(tvs, settings) {
  if (tvs.length === 1) return tvs[0];
  if (settings.alwaysUseDefault) return tvs.find((t) => t.isDefault) ?? null;
  return null;
}

export const isValidHost = (h) => /^(\d{1,3})(\.\d{1,3}){3}$/.test(h) && h.split('.').every((n) => Number(n) <= 255)
  || /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(h);
