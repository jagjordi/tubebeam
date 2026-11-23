// Port of TubeBeam's YouTubeLinkParser and TargetApp (pure functions, shared with youtube.test.js).

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{2,}$/;
// Any http(s) URL, or a scheme-less YouTube host, up to the next whitespace.
const URL_PATTERN = /(?:https?:\/\/[^\s<>"']+|(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\/[^\s<>"']+)/gi;
const TRAILING_JUNK = /[.,;:!?)\]'"]+$/;
const HMS = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/;
const HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

const before = (s, d) => { const i = s.indexOf(d); return i < 0 ? s : s.slice(0, i); };
const after = (s, d, missing = s) => { const i = s.indexOf(d); return i < 0 ? missing : s.slice(i + d.length); };

/**
 * Finds the first YouTube video URL in `text` (a bare URL, a page title followed by a URL, a
 * sentence...). Returns { videoId, startSeconds, playlistId, url } or null.
 * `url` is canonical: https://www.youtube.com/watch?v=ID[&t=N][&list=L], tracking params dropped.
 */
export function parseYouTube(text) {
  if (text == null || !String(text).trim()) return null;
  for (const m of String(text).matchAll(URL_PATTERN)) {
    const link = parseUrl(m[0].replace(TRAILING_JUNK, ''));
    if (link) return link;
  }
  return null;
}

function parseUrl(raw) {
  const withScheme = /^http/i.test(raw) ? raw : `https://${raw}`;
  const afterScheme = after(withScheme, '://');
  const hostAndPath = before(afterScheme, '#');
  const fragment = after(afterScheme, '#', '');
  const host = before(before(before(hostAndPath, '/'), '?'), ':').toLowerCase();
  if (!HOSTS.has(host)) return null;

  let pathAndQuery = hostAndPath.slice(Math.min(host.length, hostAndPath.length));
  if (pathAndQuery.startsWith(':')) pathAndQuery = '/' + after(pathAndQuery, '/', '');
  const path = before(pathAndQuery, '?').replace(/\/+$/, '');
  const query = { ...parseQuery(after(pathAndQuery, '?', '')), ...parseQuery(fragment) };

  const segments = path.split('/').filter(Boolean);
  let videoId = null;
  if (host.endsWith('youtu.be')) videoId = segments[0] ?? null;
  else if (segments[0] === 'watch') videoId = query.v ?? null;
  else if (segments.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(segments[0])) videoId = segments[1];
  if (!videoId || !VIDEO_ID.test(videoId)) return null;

  const t = query.t ?? query.start;
  const startSeconds = t != null ? parseSeconds(t) : null;
  const playlistId = query.list && PLAYLIST_ID.test(query.list) ? query.list : null;
  return { videoId, startSeconds, playlistId, url: canonicalUrl(videoId, startSeconds, playlistId) };
}

function parseQuery(q) {
  const out = {};
  for (const pair of q.split('&')) {
    if (!pair) continue;
    out[before(pair, '=')] = after(pair, '=', '');
  }
  return out;
}

/** Accepts `90`, `90s`, `1m30s`, `1h2m3s`. Returns null for anything else. */
export function parseSeconds(value) {
  const m = HMS.exec(String(value).trim());
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
  return (Number(m[1] ?? 0) * 3600) + (Number(m[2] ?? 0) * 60) + Number(m[3] ?? 0);
}

export function canonicalUrl(videoId, startSeconds, playlistId) {
  let url = `https://www.youtube.com/watch?v=${videoId}`;
  if (startSeconds > 0) url += `&t=${startSeconds}`;
  if (playlistId) url += `&list=${playlistId}`;
  return url;
}

export function thumbnailUrl(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
}

/** 3723 -> "1:02:03", 90 -> "1:30". */
export function formatSeconds(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? h + ':' : ''}${mm}:${String(sec).padStart(2, '0')}`;
}

/** Which app on the TV should receive the VIEW intent. */
const SMARTTUBE_BETA = 'com.liskovsoft.smarttubetv.beta';
const SMARTTUBE_STABLE = 'org.smarttube.stable';
const SMARTTUBE_STABLE_OLD = 'com.teamsmart.videomanager.tv';
const SMARTTUBE_LEGACY = 'com.liskovsoft.smarttubetv';
const YOUTUBE_TV = 'com.google.android.youtube.tv';
/** Most preferred first. */
const PREFERRED = [SMARTTUBE_BETA, SMARTTUBE_STABLE, SMARTTUBE_STABLE_OLD, SMARTTUBE_LEGACY, YOUTUBE_TV];
/** Anything that smells like a SmartTube fork, used when no exact name matches. */
const FALLBACK = /smarttube|liskovsoft|teamsmart|videomanager/i;

/** All installed packages that could be a player, preferred ones first. */
function candidatesFrom(pmListOutput) {
  const installed = String(pmListOutput || '').split(/\r?\n/)
    .map((l) => l.trim().replace(/^package:/, ''))
    .filter(Boolean);
  const exact = PREFERRED.filter((p) => installed.includes(p));
  const fuzzy = installed.filter((p) => !exact.includes(p) && FALLBACK.test(p)).sort();
  return [...exact, ...fuzzy];
}

function displayName(pkg) {
  switch (pkg) {
    case SMARTTUBE_BETA: case 'org.smarttube.beta': return 'SmartTube (beta)';
    case SMARTTUBE_STABLE: case SMARTTUBE_STABLE_OLD: case SMARTTUBE_LEGACY: return 'SmartTube';
    case YOUTUBE_TV: return 'YouTube';
    case null: case undefined: case '': return 'auto-detect';
    default: return pkg;
  }
}

// Plain functions, no `this`: safe to pass around as callbacks (e.g. list.map(TargetApp.displayName)).
export const TargetApp = {
  SMARTTUBE_BETA, SMARTTUBE_STABLE, SMARTTUBE_STABLE_OLD, SMARTTUBE_LEGACY, YOUTUBE_TV, PREFERRED,
  candidatesFrom,
  pickFrom: (pmListOutput) => candidatesFrom(pmListOutput)[0] ?? null,
  displayName,
};
