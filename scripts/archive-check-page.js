// The browser half of `make check-archive-play`, injected into a copy of the
// real dashboard ahead of its own module, the way wall-check-page.js is.
// @PASSWORD@ and @CAMERA@ are replaced with the run's password and camera.
// It logs in, so it is served out of a temporary directory, never web/.
//
// It presses play on the one recording there is and watches what a viewer
// would: where playback starts, whether it reaches the end, how many frames
// were shown, and whether the player put an error up. jsdom has no media stack
// and no buffer quota, which is how both of the player's bugs from the first
// real-camera soak got past web/tests: a ring clip starts minutes in, and a
// recording larger than the browser's buffer was refused outright.
const say = message => { try { dump('CHECKARCHIVE ' + message + '\n'); } catch (error) { /* not Firefox */ } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
window.addEventListener('error', event => say(`page-error ${event.message} at ${event.filename}:${event.lineno}`));
window.addEventListener('unhandledrejection', event => say(`page-rejection ${event.reason}`));

// How often the browser refused an append for want of room. The check lowers
// Firefox's buffer so a short clip does not fit, and a run in which this stays
// at zero did not test what it was written to test.
let refusals = 0;
const append = SourceBuffer.prototype.appendBuffer;
SourceBuffer.prototype.appendBuffer = function counted(...args) {
  try {
    return append.apply(this, args);
  } catch (error) {
    if (error?.name === 'QuotaExceededError') refusals += 1;
    throw error;
  }
};

async function until(waitingFor, what, seconds = 40) {
  for (let attempt = 0; attempt < seconds * 10; attempt += 1) {
    const found = what();
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${waitingFor}`);
}

// Where a box of this type starts in `bytes`, its header included, looking
// only between `from` and `to`; the boxes on the way down are named. Only
// 32-bit box sizes, which is all the gateway writes: not a general parser.
function box(bytes, path, from = 0, to = bytes.length) {
  const [type, ...rest] = path;
  for (let at = from; at + 8 <= to;) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + at).getUint32(0);
    const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (size < 8) return null;
    if (name === type) return rest.length ? box(bytes, rest, at + 8, at + size) : at;
    at += size;
  }
  return null;
}

// The decode time the clip's own first segment carries, in seconds: the
// recording session's clock, which is what the player has to cope with.
async function sourceStart(recordingId) {
  const manifest = await (await fetch(`/api/v1/recordings/${recordingId}/playback`)).json();
  const get = async (url, headers) => new Uint8Array(await (await fetch(url, { headers })).arrayBuffer());
  const init = await get(manifest.init_url, manifest.init_headers);
  const media = await get(manifest.segments[0].url, manifest.segments[0].headers);
  const mdhd = box(init, ['moov', 'trak', 'mdia', 'mdhd']);
  if (mdhd === null) throw new Error('no moov/trak/mdia/mdhd in the init segment');
  const mdhdView = new DataView(init.buffer, init.byteOffset + mdhd);
  const timescale = mdhdView.getUint32(mdhdView.getUint8(8) === 1 ? 28 : 20);
  const tfdt = box(media, ['moof', 'traf', 'tfdt']);
  if (tfdt === null) throw new Error('no moof/traf/tfdt in the first media segment');
  const tfdtView = new DataView(media.buffer, media.byteOffset + tfdt);
  const decode = tfdtView.getUint8(8) === 1 ? Number(tfdtView.getBigUint64(12)) : tfdtView.getUint32(12);
  return decode / timescale;
}

const ranges = buffered => Array.from({ length: buffered.length },
  (_, i) => `${buffered.start(i).toFixed(2)}-${buffered.end(i).toFixed(2)}`).join(',') || '-';

// Signed in through the login form, as a person is. Logging in with fetch
// from up here races the dashboard: a second module script does not wait for
// this one's top-level await, so its session check can be answered 401 before
// the login lands, and the page then sits at the form.
(async () => {
  try {
    const form = await until('the login form', () => document.querySelector('#login-view.open #login-form'));
    form.elements.email.value = 'admin@localhost';
    form.elements.password.value = '@PASSWORD@';
    form.requestSubmit();
    await until('the session', () => !document.querySelector('#login-view.open'));
    say('signed-in');

    const recordings = (await (await fetch('/api/v1/cameras/@CAMERA@/recordings')).json()).recordings || [];
    const clip = recordings[0];
    const seconds = (clip?.segments || []).reduce((sum, s) => sum + s.duration_ms, 0) / 1000;
    say(`recordings=${recordings.length} clip_seconds=${seconds.toFixed(2)} segments=${clip?.segments?.length || 0}`);
    if (clip) say(`source_start=${(await sourceStart(clip.recording_id)).toFixed(2)}`);

    // The fleet row's handler arrives with the dashboard's first render, so
    // keep opening the site until its cameras' recordings are listed.
    await until('the fleet', () => document.querySelector('#fleet-body [data-live]')).catch(error => {
      say(`at=${location.pathname} title=${document.title} body=${(document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 200)} fleet=${(document.querySelector('#fleet-body')?.innerText || 'none').replace(/\s+/g, ' ').slice(0, 200)}`);
      throw error;
    });
    let pressed = 0;
    const play = await until('a recording to play', () => {
      // Opening the site again starts its timeline over, so not too often.
      if (pressed++ % 30 === 0) document.querySelector('#fleet-body [data-live]')?.click();
      return document.querySelector('[data-play]');
    }).catch(error => {
      say(`sites=${document.querySelectorAll('#fleet-body [data-live]').length} cameras=${document.querySelector('#camera-telemetry-list')?.innerText.replace(/\s+/g, ' ').slice(0, 300)}`);
      throw error;
    });
    const video = document.querySelector('#archive-player');
    const status = document.querySelector('#archive-player-status');

    let ended = false;
    video.addEventListener('playing', () => {
      say(`playing at=${video.currentTime.toFixed(2)} buffered=${ranges(video.buffered)}`);
    }, { once: true });
    video.addEventListener('ended', () => { ended = true; });
    play.click();

    // Real time: the clip plays at its own speed, and a stall is what is being
    // looked for, so there is no fast-forwarding past one.
    const deadline = Date.now() + (seconds + 60) * 1000;
    let last = -1;
    let still = 0;
    while (!ended && Date.now() < deadline) {
      await sleep(1000);
      const error = !status.hidden && /fail|error/i.test(status.textContent) ? status.textContent : '';
      say(`t=${video.currentTime.toFixed(2)} buffered=${ranges(video.buffered)} ready=${video.readyState} refusals=${refusals}${error ? ` error=${error}` : ''}`);
      if (error) break;
      // Ten seconds without moving is a player that has stopped, not a slow one.
      still = video.currentTime === last ? still + 1 : 0;
      last = video.currentTime;
      if (still >= 10) { say('stalled'); break; }
    }
    const quality = video.getVideoPlaybackQuality();
    say(`result ended=${ended} at=${video.currentTime.toFixed(2)} duration=${video.duration.toFixed(2)} frames=${quality.totalVideoFrames} dropped=${quality.droppedVideoFrames} refusals=${refusals} video=${video.videoWidth}x${video.videoHeight}`);
    say(`status hidden=${status.hidden} text=${status.textContent.trim().slice(0, 160)}`);
  } catch (error) {
    say(`ERROR ${error}`);
  }
  say('done');
})();
