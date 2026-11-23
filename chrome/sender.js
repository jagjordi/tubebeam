// Port of VideoSender + SendCoordinator: send to a saved TV honouring settings, record success,
// and heal a changed IP by finding the TV again on the LAN.

import { callHost, HostError } from './bridge.js';
import { getSettings, updateTv } from './store.js';

const SEND_TIMEOUT_MS = 20_000;
const FIND_TIMEOUT_MS = 45_000;

/**
 * Resolves to { packageUsed, durationMs, host, relocated } or rejects with a HostError.
 * onProgress gets { phase: 'sending' | 'searching' | 'relocated', ... }.
 */
export async function sendToTv(tv, url, { enqueue = false, onProgress } = {}) {
  const settings = await getSettings();
  let device = tv;
  onProgress?.({ phase: 'sending', tv });
  let res;
  try {
    res = await attempt(device, url, settings.wakeTv, enqueue);
  } catch (e) {
    if (!(isUnreachable(e) && settings.autoRelocate && tv.serial)) throw e;
    onProgress?.({ phase: 'searching', tv });
    const found = await callHost(
      { cmd: 'find', identity: tv.serial, port: tv.port, exclude: tv.host },
      { timeoutMs: FIND_TIMEOUT_MS, onProgress: (p) => onProgress?.({ phase: 'searching', tv, detail: p }) },
    ).catch(() => null);
    if (!found?.host) throw e;
    onProgress?.({ phase: 'relocated', tv, host: found.host });
    device = { ...tv, host: found.host };
    res = await attempt(device, url, settings.wakeTv, enqueue);
    await updateTv(tv.id, { host: found.host });
  }
  const patch = { lastSeenOk: Date.now() };
  if (!tv.serial && res.identity) patch.serial = res.identity;
  await updateTv(tv.id, patch);
  return { packageUsed: res.packageUsed ?? null, durationMs: res.durationMs, host: device.host, relocated: device.host !== tv.host };
}

function attempt(tv, url, wake, enqueue) {
  return callHost({
    cmd: 'send', host: tv.host, port: tv.port, url,
    package: tv.targetPackage || null, wake, enqueue, readIdentity: !tv.serial,
  }, { timeoutMs: SEND_TIMEOUT_MS });
}

const isUnreachable = (e) => e instanceof HostError && (e.code === 'unreachable' || e.code === 'timeout');

/** UI copy for a failed send; nothing below the UI shows raw exceptions. */
export function friendlyError(e, tv) {
  const name = tv?.name || 'the TV';
  const code = e instanceof HostError ? e.code : 'unknown';
  switch (code) {
    case 'unreachable': return `Can't reach ${name}. Is it on and on the same network as this computer?`;
    case 'refused': return `Network debugging seems off on ${name}: nothing answers on port ${tv?.port ?? 5555}. Some TVs disable it after a reboot.`;
    case 'unauthorized': return `${name} hasn't trusted this computer yet. Open TubeBeam options, press Connect, and accept the prompt on the TV.`;
    case 'timeout': return `Timed out waiting for ${name}.`;
    case 'offline': return `${name} is connected but adb reports it offline. Try again in a moment.`;
    case 'no_player': return `Neither SmartTube nor the YouTube app is installed on ${name}.`;
    case 'no_adb': return 'adb was not found on this computer. Install Android platform-tools (or set TUBEBEAM_ADB) and try again.';
    case 'bad_url': return 'That is not a YouTube video link.';
    default: return e?.message || String(e);
  }
}

export function successText(tv, result, enqueue) {
  const verb = enqueue ? 'Queued on' : 'Sent to';
  const where = result.relocated ? ` (found at ${result.host})` : '';
  return `${verb} ${tv.name}${where}`;
}
