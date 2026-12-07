// Playing a recording back in the dashboard. A clip cut from a gateway's ring
// keeps the decode times of the recording session it came from, so its video
// can start minutes in: a real NVR's schedule keep began at 572.29s. A player
// that presses play at zero waits there forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { web } from './sources.mjs';

const read = name => readFileSync(join(web, name), 'utf8');
const brand = JSON.parse(read('brand.json'));
const dict = JSON.parse(read('locales/en.json'));
const demoFleet = JSON.parse(read('demo-fleet.json'));

const now = new Date().toISOString();
const cameras = [
  { camera_id: 'cam-1', gateway_id: 'gw-live', site_id: 'site-1', name: 'Yard', status: 'healthy',
    fps: 25, bitrate_kbps: 2000, packet_loss: 0, reconnects: 0, codec: 'H264', width: 1280,
    height: 720, last_seen: now, last_error: null, rtsp_endpoint: 'rtsp://10.0.0.7:554/stream' },
];
const roster = [
  { gateway_id: 'gw-live', site_id: 'site-1', site_name: 'Site', customer_name: 'Customer',
    hostname: 'edge-live', version: '0.1.0', enrolled: true, revoked_at: null,
    last_seen: now, online: true, heartbeat: null },
];
const fleet = {
  generated_at: now, source: 'live',
  customers: [{ id: 'cust-1', name: 'Customer', sites: [{
    id: 'site-1', customer_id: 'cust-1', name: 'Site', city: 'Town',
    cameras: [{ id: 'cam-1', name: 'Yard', site_id: 'site-1', status: 'healthy',
      fps: 25, bitrate_kbps: 2000, last_seen: now }],
  }] }],
};
const recording = {
  recording_id: 'rec-1', camera_id: 'cam-1', started_at: now, codec: 'avc1.640028',
  width: 1280, height: 720, segments: [{ duration_ms: 4795 }, { duration_ms: 4796 }],
};
const manifest = {
  mime_type: 'video/mp4; codecs="avc1.640028"',
  init_url: 'https://storage.test/init.mp4', init_headers: {},
  segments: [
    { url: 'https://storage.test/1.m4s', headers: {} },
    { url: 'https://storage.test/2.m4s', headers: {} },
  ],
};

function stubFetch() {
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    if ((options.method || 'GET') === 'POST') {
      return { ok: true, status: 202, json: async () => ({ command_id: 'cmd-1' }) };
    }
    if (path.startsWith('https://storage.test/')) {
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
    }
    const body =
      path.endsWith('api/v1/fleet') ? fleet
      : path.includes('/playback') ? manifest
      : path.includes('api/v1/cameras') && path.includes('/recordings') ? { recordings: [recording] }
      : path.includes('api/v1/recordings') ? { recordings: [recording] }
      : path.includes('api/v1/cameras') ? cameras
      : path.includes('api/v1/gateways') ? roster
      : path.includes('api/v1/plugins') ? []
      : path.includes('api/v1/sources') || path.includes('api/v1/incidents') ? []
      : path.endsWith('demo-fleet.json') ? demoFleet
      : path.endsWith('demo-plugins.json') ? []
      : undefined;
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
}

/// Enough of Media Source Extensions for the player to run. Every media
/// segment is five seconds from `start` — or from zero, in 'sequence' mode,
/// where a browser lays segments end to end whatever their decode times say; a browser holds at most `quota` of
/// them, refusing more the way a real one does, until some are removed.
/// Playing moves the clock forward through what is buffered, unless the
/// viewer has paused. Attaching a new MediaSource detaches the old one, whose
/// buffers then refuse appends as a browser's do.
function stubMediaSource(window, start, quota) {
  const seen = { currentTime: 0, playedFrom: null, appended: 0, ended: false,
    paused: false, sources: 0 };
  let removed = 0, initDone = false, sequence = false;
  const video = window.document.querySelector('#archive-player');
  const origin = () => (sequence ? 0 : start);
  const end = () => origin() + 5 * seen.appended;
  class FakeSourceBuffer extends window.EventTarget {
    constructor() { super(); this.source = seen.sources; this.modeSet = 'segments'; }
    get mode() { return this.modeSet; }
    set mode(value) {
      if (initDone) throw new window.DOMException('mode set after appending', 'InvalidStateError');
      this.modeSet = value; sequence = value === 'sequence';
    }
    appendBuffer() {
      if (this.source !== seen.sources) {
        throw new window.DOMException('The MediaSource is closed.', 'InvalidStateError');
      }
      if (initDone && seen.appended - removed >= quota) {
        throw new window.DOMException('MediaSource buffer not sufficient.', 'QuotaExceededError');
      }
      if (initDone) seen.appended += 1; else initDone = true;
      setTimeout(() => this.dispatchEvent(new window.Event('updateend')));
    }
    remove(from, to) {
      removed = Math.max(removed, Math.min(seen.appended, Math.floor((to - origin()) / 5)));
      setTimeout(() => this.dispatchEvent(new window.Event('updateend')));
    }
  }
  class FakeMediaSource extends window.EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = 'open';
      seen.sources += 1; seen.appended = 0; seen.ended = false; removed = 0; initDone = false;
      sequence = false;
      setTimeout(() => this.dispatchEvent(new window.Event('sourceopen'))); }
    addSourceBuffer() { return new FakeSourceBuffer(); }
    endOfStream() { this.readyState = 'ended'; seen.ended = true; }
  }
  window.MediaSource = FakeMediaSource;
  globalThis.MediaSource = FakeMediaSource;
  // Unique, as a browser's are: the player tells recordings apart by them.
  URL.createObjectURL = () => `blob:test-${seen.sources}`;
  URL.revokeObjectURL = () => {};

  Object.defineProperty(video, 'buffered', { get: () => ({
    length: seen.appended > removed ? 1 : 0,
    start: () => origin() + 5 * removed, end: () => end() }) });
  Object.defineProperty(video, 'currentTime', {
    get: () => seen.currentTime, set: value => { seen.currentTime = value; } });
  video.play = async () => {
    seen.playedFrom = seen.currentTime;
    if (seen.paused) return;
    clearInterval(seen.clock);
    const clock = seen.clock = setInterval(() => {
      if (seen.ended && seen.currentTime >= end()) return clearInterval(clock);
      seen.currentTime = Math.min(seen.currentTime + 5, end());
      video.dispatchEvent(new window.Event('timeupdate'));
    }, 2);
  };
  return seen;
}

async function openTheArchive(start, { segments = 2, quota = Infinity } = {}) {
  const dom = new JSDOM(read('app.html'), { url: 'https://example.test/app.html' });
  for (const key of ['document', 'window', 'location', 'Event', 'FormData']) {
    globalThis[key] = key === 'document' ? dom.window.document
      : key === 'window' ? dom.window : dom.window[key];
  }
  globalThis.HTMLElement = dom.window.HTMLElement;
  stubFetch();
  manifest.segments = Array.from({ length: segments }, (_, i) =>
    ({ url: `https://storage.test/${i}.m4s`, headers: {} }));
  const seen = stubMediaSource(dom.window, start, quota);
  const { startDashboard } = await import('../dashboard-app.js');
  await startDashboard({ brand, locale: 'en', dict });
  document.querySelector('#fleet-body [data-live]').dispatchEvent(new Event('click', { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 20));
  const play = document.querySelector('[data-play]');
  assert.ok(play, 'a recording is listed with a play button');
  return { seen, play: () => play.dispatchEvent(new Event('click', { bubbles: true })) };
}

async function untilEnded(seen) {
  const deadline = Date.now() + 2000;
  while (!seen.ended && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  // A player that stalled leaves the clock running; a failing test should
  // still finish.
  clearInterval(seen.clock);
  return seen;
}

async function playTheRecording(start, options) {
  const { seen, play } = await openTheArchive(start, options);
  play();
  return untilEnded(seen);
}

test('a clip whose video starts minutes in plays on a clock that starts at zero', async () => {
  // Its decode times are the recording session's: 572.29s in, on a real
  // NVR's schedule keep. A viewer's clock reading 9:32 on a ten-second clip
  // is nonsense, and pressing play at zero used to wait there for ever.
  const seen = await playTheRecording(572.29);
  assert.equal(seen.playedFrom, 0);
  assert.ok(seen.ended);
});

test('a recording that starts at zero is played from zero', async () => {
  const seen = await playTheRecording(0);
  assert.equal(seen.playedFrom, 0);
});

test('a recording larger than the browser will hold plays to its end', async () => {
  // Ten minutes from a real NVR was 126 segments, and Firefox refused the
  // 81st: the player gave up before showing a frame.
  const seen = await playTheRecording(572.29, { segments: 12, quota: 4 });
  assert.equal(seen.playedFrom, 0, 'it starts where the video starts');
  assert.equal(seen.appended, 12, 'every segment reached the browser');
  assert.ok(seen.ended, 'the stream was ended, so the player knows where it stops');
  assert.equal(document.querySelector('#archive-player-status').hidden, true,
    `no error shown: ${document.querySelector('#archive-player-status').textContent}`);
});

test('a recording left for another does not report its own end as an error', async () => {
  // The first is paused with the browser's buffer full, so it is waiting for
  // playback to move. The second is opened, plays, and its clock wakes the
  // first, whose buffer was detached when the second was attached.
  const { seen, play } = await openTheArchive(572.29, { segments: 12, quota: 2 });
  seen.paused = true;
  play();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seen.appended, 2, 'the first is waiting for room');

  seen.paused = false;
  manifest.segments = manifest.segments.slice(0, 2);
  play();
  await untilEnded(seen);
  await new Promise(resolve => setTimeout(resolve, 50));
  const status = document.querySelector('#archive-player-status');
  assert.equal(status.hidden, true, `the second is playing, yet: ${status.textContent}`);
});
