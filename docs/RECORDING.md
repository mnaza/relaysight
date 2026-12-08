# Recording: what is kept, and what it costs

Recording used to be one command at a time: the dashboard asked for thirty
seconds, the gateway dialled the camera and uploaded the result. Nobody could
say "record this entrance during working hours", nobody could save what had
already happened, and a camera that went dark took the minutes before it went
dark with it.

A camera now has a *recording policy*, and a gateway with one keeps a ring
buffer on its own disk. Only what a policy, an operator, a plugin or an
incident asks for is ever uploaded.

## The two halves

**The ring** is on the gateway. A camera set to record continuously is
recorded the whole time into fMP4 segments under `RECORDING_DIR`, inside a
byte budget that drops the oldest when it is full. Nothing leaves the site.

**A kept clip** is a stretch of that ring uploaded through the storage plugin
and filed in the archive, where it plays like any other recording.

That split is the whole design. Uploading everything would cost roughly
650 GB a month per 2 Mbit/s stream, per camera, whether or not anyone ever
watches it. Keeping it on the gateway costs a disk.

## Setting a policy

*Recording* on each camera's card in the dashboard:

| | |
| --- | --- |
| **Only when asked** | the default: nothing is recorded until a command asks |
| **Continuously** | the gateway keeps a ring for this camera |
| **Keep from … until …** | a window of the day to upload, in the site's own time |
| the day checkboxes | which days that window applies to; all of them means every day |
| **Keep for (days)** | how long a kept clip lives in the cloud |

Continuous with no window fills the ring and keeps nothing on its own, which
is what you want for a camera you only ever clip by hand.

The gateway polls its policies beside its source list. A list is state rather
than an event: a restart loses nothing, a removal arrives on its own, and an
API that cannot be reached leaves a site recording exactly as it was.

## The four ways video gets kept

- **A schedule.** The window is cut into clips of at most ten minutes once it
  has passed. A window still running keeps its tail back — cutting whatever
  has piled up on every poll would turn a morning into a hundred clips the
  length of the poll interval. Overlapping rules are merged, so the same
  minute is never uploaded twice.
- **Save the last five minutes**, on the camera's card. The one thing only a
  ring can do. Asking for more than the ring kept is not an error: you get
  what it has, and the recording says which range it really covers.
- **An incident.** A camera that stops answering leaves the minutes before the
  silence behind, and the first minutes after it comes back. The gateway is
  what notices — it is the one dialling — so this happens before the cloud
  knows anything is wrong. A camera answering *badly* is not an incident:
  packet loss is a different conversation.
- **A plugin.** "Ask this plugin every thirty seconds, and when it is sure
  enough about something, keep the video around that moment." The gateway has
  no analysis of its own and is not getting any. The snapshot it takes is not
  stored: a camera looked at every thirty seconds is two and a half thousand
  images a day, and the point of looking is the clip.

## What it costs a site box

| | |
| --- | --- |
| `RECORDING_DIR` | where the ring lives; defaults to `ring/` inside the state directory |
| `RECORDING_BUDGET_BYTES` | disk per camera, default 2 GiB |

A continuous policy means one RTSP session per camera, always. Live view of
the same stream joins it rather than dialling again, and so does a clip
(`docs/LIVE.md`); the probe still dials on its own. A camera with a substream
shows that live, which is a second stream on the camera. A pushed source (RTMP
or SRT) costs nothing extra: it is already arriving.

The budget is a promise about disk, not about hours. How many hours it buys
depends on the bitrate: 2 GiB is about two and a half hours of a 2 Mbit/s
stream, and about twenty minutes of a 15 Mbit/s one. The journal says how much
each camera's ring actually holds every time a recording session ends.

**The filesystem is a second budget, and it wins.** A budget larger than the
disk is an easy thing to configure — four cameras at 2 GiB on a 4 GB box, or
something else on the machine growing into the space. When a write runs out
of room, the ring drops its oldest video and writes again, however far inside
its configured budget it is. It keeps what fits, which is the point of a ring;
before this it stopped recording at the first ENOSPC and left the disk full
with nothing being kept. There is a line in the journal each time this
happens, because a ring that is being cut short by the disk is something an
operator should be told about rather than discover.

## How a clip is cut

Segments start on keyframes, so a clip asked for mid-segment widens backwards
to the keyframe before it: a clip that began mid-GOP would not decode. A clip
may not span a change of resolution — no player would sit through that as one
file — and the error says to ask either side of it.

The directory is the index. Each segment's name carries its start, its length
and which init segment decodes it, so a gateway killed mid-write recovers by
reading the directory rather than trusting a file it may not have finished.
Segments are renamed into place, so a reader never sees half of one.

## What has met real hardware

- **The ring has recorded a real camera since 2026-12-05**, and not before.
  This page used to say the recorder was "the one a Dahua NVR proved over
  twenty hours"; what that NVR had proved was the RTSP dial and the health
  probe (`docs/HARDWARE-NOTES.md`). The first time anything recorded it,
  every recording failed with `Missing 'chroma_format' field in 'avcC' box`:
  its main stream is High profile, an MP4 `avcC` box for anything but
  Baseline, Main and Extended has to carry the chroma format and bit depths,
  and they were always left out — every fixture in the test suite was
  Baseline. They are read out of the SPS now, and the same NVR then recorded
  continuously into the ring: High, 1280x720, segments that ffmpeg decodes
  frame for frame, while a browser watching the same camera live shared the
  recorder's dial. The same day a clip cut from that ring, and a recording
  made on request, went through the storage plugin into MinIO and played
  back in Firefox (`docs/ARCHIVE.md`). No site has run any of it.
- **A day against that NVR, from 2026-12-05.** One camera on a continuous
  policy with a 512 MiB ring, which at its 3 Mbit/s turns over about every
  24 minutes. The ring reached its budget in 21 minutes and held it — 510 of
  512 MiB at every hourly check, the oldest dropped, no gap inside what it
  kept, the newest segment decoding cleanly each time. Half an hour in,
  the NVR fell off the network for 2h21m (a TCP connect to it timed out
  while the rest of the internet answered in 20ms), and the recorder picked
  it up again on its own the moment it answered, with the gateway never
  restarted. What it did badly in between was dial it every thirteen
  seconds: 582 identical warnings, at a device with no headroom. It backs
  off now as the probe does, five seconds doubling to five minutes, and
  logs an outage once. A camera that accepts the dial and then ends the
  stream at once backs off the same way: it used to count as having
  answered, which put the wait back to five seconds every time. Only a
  session that stays up for thirty seconds starts the count again. That
  one is tested, and has not been seen on this NVR. Over the first 24 hours the gateway was never
  restarted except to deploy that change, every hourly look at the ring
  found it at its budget with the newest segment decoding cleanly, and the
  NVR went away a second time at 10:42Z on the 6th — still not accepting a
  TCP connection three hours later, while the internet answered. So of the
  day, about nineteen and a half hours were there to record, and were.
- **The second night found the worst bug yet.** After the NVR ended the
  stream at 04:31Z on the 7th and was dialled again, the ring wrote one
  segment for three hours: 3.4 GB against the 512 MiB budget, with
  everything older deleted to make room and the minutes either side of
  two outages lost with it, because an unfinished segment is not on disk
  to keep. Its keyframes were all there. A segment closes on a keyframe
  once the stream's clock is four seconds past its first frame, so the
  clock either went back or stood still; which one cannot be read back out
  of the file. Both are handled now: a clock going back more than a second
  ends the segment and starts a new timeline placed after the old one, and
  a segment closes on the next keyframe past 32 MiB whatever the clock
  says. Tested with a clock that goes back three hours and one that never
  moves. When the NVR next came back, at 14:57Z the same day after seven
  and a half hours away, the ring went straight back to segments of 4.8
  seconds and about 2 MB, filled its 512 MiB in twenty minutes and held
  it, and the three-hour file was pruned like any other. The clock did not
  go back that time, so the jump itself has still only met the tests.
- **Schedules** have been run across a daylight-saving change, both against
  the IANA database compiled into the tests and against the machine's own
  (`make check-dst`). That found a real bug: the window was worked out by
  adding minutes to an instant rather than to the clock on the wall, so on
  the Sunday the clocks go back a "09:00 to 17:00" rule quietly became 08:00
  to 16:00 — twice a year, an hour of the day the operator asked for was
  never kept. Windows are now wall-clock at both ends: the hour that happens
  twice makes the night longer, the hour that never happens makes it shorter,
  and a window starting inside the missing hour starts as soon as it can.
  No box has had its clock actually step through a transition while
  recording. A real camera has had a window kept: 08:35 to 08:45 on
  2026-12-06, uploaded 38 seconds after it closed, ten minutes that played
  to the end in Firefox — after two playback bugs that window found were
  fixed (`docs/ARCHIVE.md`).
- **Incident keeps** are tested by unplugging a camera mid-recording, and a
  real camera going dark produced one on 2026-12-06: the NVR's second
  outage above. Its video stopped at 10:42:35Z, the probe noticed at
  10:43:19Z, the keep fired in the same pass, and the clip played to its end
  in Firefox. It held 19 seconds, though, not the minute the rule asked for:
  the pre-roll was counted back from when the gateway noticed rather than
  from the last frame it had, so the time it takes to notice — a probe
  interval and a DESCRIBE timeout — came out of the pre-roll, and could
  take all of it. It is counted back from where the camera's ring ends now,
  as long as that is within five minutes of noticing; a ring whose newest
  video is older was not recording when the camera went quiet, and the
  keep falls back to the moment it was noticed. That met the NVR three
  times in the night of the 7th to the 8th: the probe noticed 30 to 50
  seconds after the last frame, and each of the three clips still ended on
  that frame and held a full minute — 18:16:00Z to 18:17:02Z for an
  outage the probe saw at 18:17:51Z, where the old rule would have kept
  about eleven seconds. The minute after it came back was kept
  at 13:20Z, the recorder having redialled a minute before the probe
  noticed. The next comeback found the other order: the probe saw the
  camera answer at 17:45:52Z, the recorder was between dials until
  17:49:26Z, and a minute counted from the probe held nothing. The minute
  after now starts where the ring's video resumes, and is handed over as
  it stands if the recorder has not resumed ten minutes after it would
  have ended. It met the NVR at 14:57Z on the 7th, in the first order
  again: the recorder redialled at 14:57:22Z, the probe saw the camera
  answer fourteen seconds later, and the minute kept ran from 14:57:42Z to
  14:58:44Z — a full minute of video, starting from the probe's pass
  rather than from the first frame back, which is the rule. The same
  night then gave the other order twice: the probe saw the camera at
  05:52:28Z and 09:51:31Z, the recorder was still backing off and resumed
  at 05:55:00Z and 09:53:41Z, and the minutes kept started at 05:55:01Z
  and 09:53:42Z — a full minute each, where the old rule would have kept
  the gap. All six of that night's clips are in the archive, and the last
  of them played to its end in Firefox, 62.58 seconds from zero. It also
  showed what "decodes cleanly" does not: it holds a frame and a half a
  second where the camera runs at 25. After its outages that morning the
  NVR sent keyframes only, four to a 4.8-second segment, for most of the
  next eight hours, and went back to the whole stream at about 14:11Z on
  its own. The ring kept what it was sent; whether the NVR dropped the
  rest for a slow uplink or for a reader it thought was slow has not been
  caught yet, because nothing was watching the socket while it happened.
- **Plugin-driven keeps** have run against a plugin that always sees a person.
  No real detector has ever driven one.
- **A filesystem has actually been filled.** `make check-ring-full` mounts an
  8 MiB tmpfs in a user namespace and records twenty minutes of video into a
  ring configured for 64 GiB of it. The ring ends up holding about five
  minutes, the newest five, on a filesystem reporting 100% full — and the
  recording never stopped. That is where the ENOSPC behaviour above came
  from: the first run of that check ended the recording outright.
  What still has not happened is a *real* camera filling a *real* disk over a
  fortnight, which is a question about bitrate and wear, not about ENOSPC.
