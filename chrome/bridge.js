// Talks to the native messaging helper (host/tubebeam_host.py), which wraps the adb binary.
// Extensions cannot open TCP sockets, so the helper is where the ADB protocol actually happens.

export const HOST_NAME = 'dev.tubebeam.host';

export class HostError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/**
 * One request, one response, optional progress messages in between.
 * Opens a fresh port per call; the helper exits when the port closes.
 */
export function callHost(request, { onProgress, timeoutMs = 30_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (e) {
      reject(new HostError('no_host', notInstalledMessage(e?.message)));
      return;
    }
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch { /* already gone */ }
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new HostError('host_timeout', 'The TubeBeam helper did not answer in time.'))), timeoutMs);
    signal?.addEventListener('abort', () => finish(() => reject(new HostError('cancelled', 'Cancelled.'))), { once: true });

    port.onMessage.addListener((msg) => {
      if (msg && msg.progress !== undefined) {
        onProgress?.(msg);
        return;
      }
      finish(() => {
        if (msg && msg.ok) resolve(msg);
        else reject(new HostError(msg?.error || 'unknown', msg?.message || 'Unknown helper error', msg));
      });
    });
    port.onDisconnect.addListener(() => {
      const why = chrome.runtime.lastError?.message || '';
      finish(() => reject(classifyDisconnect(why)));
    });
    port.postMessage(request);
  });
}

function notInstalledMessage(detail) {
  return `The TubeBeam helper is not installed for this browser (${detail || 'native host not found'}). ` +
    'Run host/install.sh from the extension folder, then reload the extension.';
}

function classifyDisconnect(why) {
  const w = why.toLowerCase();
  if (w.includes('not found')) return new HostError('no_host', notInstalledMessage(why));
  if (w.includes('forbidden')) {
    return new HostError('host_forbidden', `The helper is registered for a different extension ID (${why}). Re-run host/install.sh.`);
  }
  if (w.includes('exited') || w.includes('failed to start') || w.includes('communicating')) {
    return new HostError('host_crashed', `The TubeBeam helper stopped unexpectedly (${why}). Is python3 installed? Try: python3 host/tubebeam_host.py --selftest`);
  }
  return new HostError('host_disconnected', why || 'The TubeBeam helper closed the connection without answering.');
}

/** Cheap TCP reachability of several TVs at once: { "host:port": "open" | "closed" | "unreachable" }. */
export async function probeAll(tvs) {
  if (!tvs.length) return {};
  const r = await callHost({ cmd: 'probe', targets: tvs.map((t) => ({ host: t.host, port: t.port })) }, { timeoutMs: 8_000 });
  return r.results || {};
}
