// node --test youtube.test.js   (port of YouTubeLinkParserTest and TargetAppTest)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYouTube, parseSeconds, TargetApp } from './youtube.js';

const id = 'dQw4w9WgXcQ';
const idOf = (t) => parseYouTube(t)?.videoId ?? null;
const canonical = (t) => parseYouTube(t)?.url ?? null;
const start = (t) => parseYouTube(t)?.startSeconds ?? null;

test('video id from every URL shape', () => {
  for (const url of [
    `https://youtu.be/${id}`, `https://www.youtube.com/watch?v=${id}`, `https://youtube.com/watch?v=${id}`,
    `https://m.youtube.com/watch?v=${id}&feature=share`, `https://music.youtube.com/watch?v=${id}&list=RDAMVM${id}`,
    `https://www.youtube.com/shorts/${id}`, `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube.com/embed/${id}`, `https://www.youtube-nocookie.com/embed/${id}`,
    `http://youtu.be/${id}`, `youtu.be/${id}`, `https://www.youtube.com:443/watch?v=${id}`,
    `https://WWW.YouTube.com/watch?v=${id}`,
  ]) assert.equal(idOf(url), id, url);
});

test('tracking params dropped', () => assert.equal(canonical(`https://youtu.be/${id}?si=abc123`), `https://www.youtube.com/watch?v=${id}`));
test('Chrome share with title', () => assert.equal(idOf(`Rick Astley - Never Gonna Give You Up https://www.youtube.com/watch?v=${id}`), id));
test('URL in a sentence with trailing punctuation', () => assert.equal(idOf(`look at this (https://youtu.be/${id}).`), id));
test('first YouTube URL wins', () => assert.equal(idOf(`https://example.com/x https://youtu.be/${id} https://youtu.be/AAAAAAAAAAA`), id));

test('time formats', () => {
  assert.equal(start(`https://youtu.be/${id}?t=90`), 90);
  assert.equal(start(`https://youtu.be/${id}?t=90s`), 90);
  assert.equal(start(`https://youtu.be/${id}?t=1m30s`), 90);
  assert.equal(start(`https://www.youtube.com/watch?v=${id}&t=1h2m3s`), 3723);
  assert.equal(start(`https://www.youtube.com/embed/${id}?start=12`), 12);
  assert.equal(start(`https://youtu.be/${id}#t=30`), 30);
  assert.equal(start(`https://youtu.be/${id}?t=abc`), null);
  assert.equal(canonical(`https://youtu.be/${id}?t=0`), `https://www.youtube.com/watch?v=${id}`);
  assert.equal(parseSeconds(''), null);
  assert.equal(parseSeconds('2h'), 7200);
});

test('canonical with time and list', () =>
  assert.equal(canonical(`https://www.youtube.com/watch?v=${id}&list=PLabc_123&t=42&pp=xyz&si=1`), `https://www.youtube.com/watch?v=${id}&t=42&list=PLabc_123`));
test('playlist kept', () => assert.equal(parseYouTube(`https://youtu.be/${id}?list=PLabc_123`).playlistId, 'PLabc_123'));

test('rejects non-videos', () => {
  for (const t of [
    'https://youtu.be/short', `https://www.youtube.com/watch?v=dQw4w9WgXc!`, 'https://www.youtube.com/@SomeChannel',
    'https://www.youtube.com/playlist?list=PLabc', 'https://vimeo.com/12345678', `https://notyoutube.com/watch?v=${id}`,
    'hello world', '', null, undefined,
  ]) assert.equal(idOf(t), null, String(t));
});

test('TargetApp prefers beta over stable over YouTube', () => {
  const out = 'package:com.google.android.youtube.tv\npackage:com.teamsmart.videomanager.tv\npackage:com.liskovsoft.smarttubetv.beta\npackage:com.android.settings';
  assert.equal(TargetApp.pickFrom(out), TargetApp.SMARTTUBE_BETA);
  assert.equal(TargetApp.pickFrom('package:org.smarttube.stable\npackage:x.y'), TargetApp.SMARTTUBE_STABLE);
  assert.equal(TargetApp.pickFrom('package:com.google.android.youtube.tv\npackage:x.y'), TargetApp.YOUTUBE_TV);
  assert.equal(TargetApp.pickFrom('package:org.example.smarttube.custom\npackage:x.y'), 'org.example.smarttube.custom');
  const mixed = 'package:org.aaa.smarttube.fork\npackage:com.google.android.youtube.tv';
  assert.equal(TargetApp.pickFrom(mixed), TargetApp.YOUTUBE_TV);
  assert.deepEqual(TargetApp.candidatesFrom(mixed), [TargetApp.YOUTUBE_TV, 'org.aaa.smarttube.fork']);
  assert.equal(TargetApp.pickFrom('package:com.android.settings\n'), null);
  // What the author's boxes actually report: stable (exact) beats org.smarttube.beta (fuzzy).
  assert.equal(TargetApp.pickFrom('package:org.smarttube.beta\npackage:org.smarttube.stable\npackage:com.google.android.youtube.tv'), TargetApp.SMARTTUBE_STABLE);
  assert.equal(TargetApp.displayName('org.smarttube.beta'), 'SmartTube (beta)');
  assert.equal(TargetApp.displayName(null), 'auto-detect');
});
