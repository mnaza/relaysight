# Archive / recording pipeline

This slice adds short on-demand H.264 recordings using fragmented MP4 (fMP4/CMAF-style media segments) without transcoding.

## Data path

```text
Browser
  | POST /cameras/:id/recordings
  v
Core API -- queues outbound command --> Gateway
                                      |
                                      | RTSP H.264 (Retina, FrameFormat::MP4)
                                      v
                                fMP4 segmenter
                                      |
                                      | asks Core API for signed PUT URLs
                                      v
                              Storage plugin
                                      |
                                      | signed PUT (media bypasses Core API)
                                      v
                             S3 / MinIO / B2

Core API stores only the recording manifest/index.
```

The gateway starts on an H.264 random-access frame, creates one initialization segment (`init.mp4`) and one or more media segments (`seg-xxxxx.m4s`). Segment boundaries are aligned to keyframes after the target segment duration is reached.

## Playback

`GET /api/v1/recordings/:recording_id/playback` resolves each stored object through the configured storage plugin and returns short-lived signed GET URLs plus the RFC 6381 codec string. The dashboard uses MediaSource Extensions: it appends the init segment, starts playing after the first media segment, and appends the rest behind playback.

Two things about that are not obvious, and both were bugs until 2026-12-06:

- **A clip cut from a gateway's ring does not start at zero.** Its segments keep the decode times of the recording session they came from, so a schedule keep's first frame was at 572.29 seconds. The player used to press play at zero and wait there for ever; then it sought to where the video started, and its clock read 9:32 on a ten-second clip. It now puts the browser's buffer in `sequence` mode, which lays the segments end to end from zero whatever their decode times say, so a clip's clock runs from 0:00 to its length — and a gap inside a clip no longer stalls playback at its edge. Recordings made on request do start at zero, which is why nothing had shown any of it.
- **A long recording does not fit in the browser.** Ten minutes at 3 Mbit/s is 244 MB, and Firefox refused the 81st of 126 segments with `QuotaExceededError`. The player used to append everything before playing, so anything over about six and a half minutes failed with an error. When the buffer is full it now drops what has been watched (keeping ten seconds to step back into) or waits for playback to move on. Firefox evicts played data itself once playback has moved, so the waiting is what matters there.

`make check-archive-play` holds both, in a real browser, because nothing in `web/tests` can: jsdom has neither a media stack nor a buffer quota, and ffmpeg decoding a file is not a browser playing it. It publishes the committed fixture into a real gateway, records seventy seconds into the ring, keeps the last forty through the storage plugin into MinIO, and has a headless Firefox play that clip through the shipped dashboard — signed in at the real login form. Firefox's buffer is lowered to about 300 KB (`media.mediasource.eviction_threshold.video`; the default is the 150 MB a real camera's ten minutes ran into), so forty seconds of a small fixture meets the same refusal. It reads the decode time of the clip's first segment out of the file itself (`tfdt`, 32 seconds on the fixture) and fails unless that is well past zero — the case it is for — while the viewer's clock starts at zero and ends at the clip's length, playback reaches the end, shows its frames and puts no error up. Run against the player as it was before either fix, it fails with Firefox's own `MediaSource buffer not sufficient`; without the seek, it sits at zero saying "Loading archive…", which is exactly what the NVR's clips did; without `sequence` mode, the clock runs from 32 to 72.5 seconds on a 40.5-second clip.

For browser playback, the storage origin must allow CORS for `GET` / `HEAD`. The included MinIO dev profile needs no rule for it: MinIO answers cross-origin `GET`s without one. The profile uses Chainguard's MinIO images, because MinIO stopped publishing `minio/minio` and `minio/mc` to Docker Hub in October 2025 and both stopped pulling.

**Met by a real camera on 2026-12-05.** A Dahua NVR's High-profile main stream was recorded through this path into MinIO and played back in Firefox by the same MediaSource sequence the dashboard uses: 1280x720, 100 frames in four seconds, none dropped. Once, out of five recordings, the NVR delivered only key frames for six seconds — six IDR frames and one P frame — while the other camera on it had fallen to 5 fps. Nothing on the gateway's path drops P frames, and a subscriber falling behind would have been logged, so it reads as the device shedding load; it was not seen again in three more.

**A schedule keep on 2026-12-06.** The same NVR, recording continuously into a 512 MiB ring, had a 08:35 to 08:45 window. The gateway cut it out of the ring and uploaded it 38 seconds after the window closed: 126 segments, 607.5 seconds, High 1280x720, 14369 frames that ffmpeg decodes without an error. Firefox played all of it to the end with none dropped — once the two playback bugs above were fixed, because before that it played none of it.

## API

```text
POST /api/v1/cameras/:camera_id/recordings
GET  /api/v1/cameras/:camera_id/recordings
GET  /api/v1/commands/:command_id
GET  /api/v1/recordings/:recording_id/playback
```

The gateway uses authenticated outbound polling only:

```text
GET  /api/v1/gateways/:gateway_id/commands/next
POST /api/v1/gateways/:gateway_id/commands/:command_id/complete
```

No inbound port is required on the customer LAN.

Example request:

```json
{
  "duration_seconds": 10,
  "segment_seconds": 2,
  "storage_plugin_id": "storage-s3"
}
```

## Retention

`DEFAULT_RETENTION_DAYS` defaults to `30`. The API applies `delete_after` server-side when a gateway completes a recording. A prototype retention worker periodically calls the same storage plugin's delete capability for the init segment and all media segments. Set `DEFAULT_RETENTION_DAYS=0` to disable automatic deletion.

Production should persist retention policies per organization/site/camera rather than using one process-wide default.

## Current limitations

- H.264 only for this zero-transcode path.
- Archive index and command queue are in memory and disappear when the API restarts.
- Audio is not muxed yet.
- Streams that change H.264 parameters mid-recording are deliberately rejected; a new init segment/recording boundary is required.
- Cameras using B-frames need explicit decode/composition timestamp handling before being declared fully supported.
- Continuous recording keeps a ring on the gateway and uploads only what a policy asks for (`docs/RECORDING.md`); nothing streams to storage continuously.
- External object storage must expose suitable browser CORS for direct playback.

These constraints keep the first recording path deterministic while preserving the architecture needed for continuous recording later.
