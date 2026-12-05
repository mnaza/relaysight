# What real cameras do

Everything in this repository that talks RTSP was developed against
`fake_camera`, which answers the five methods the gateway sends and nothing
else. That is enough to test our logic and it cannot tell us what a real
encoder does, which is the half that goes wrong.

This file records what real hardware actually did, one device at a time. Add to
it when you point the gateway at something new.

## Dahua NVR, two channels, H.264

Reached over the internet with only the RTSP port forwarded. Streams at
`/cam/realmonitor?channel=N&subtype=M`, main stream `subtype=0`, substream
`subtype=1`.

| | main | substream |
| --- | --- | --- |
| resolution | 1280x720 | 352x288 |
| H.264 profile | High | Baseline |
| frame rate | 25 | 25 |
| B-frames | none | none |
| colour | `yuvj420p`, full range | same |

Two things worth keeping.

**The substream is CIF.** `select_profiles` will pick it for live view, which is
what we want for TURN bandwidth, but 352x288 is the floor of usable. A site with
this hardware gets a live view that is legible and not much more.

**Full-range colour.** `color_range=pc`, not the `tv` most pipelines assume.
Passthrough does not care. Anything that decodes — snapshots, an AI plugin —
will crush or wash the levels if it assumes limited range.

### The bug this found: a decimal SSRC kills the session

The gateway could not talk to this device at all. It failed at PLAY:

```
200 response to PLAY CSeq=4: Unparseable ssrc 4294938338
```

The device writes the same SSRC two different ways in one session:

```
SETUP  -> Transport: RTP/AVP/TCP;unicast;interleaved=0-1;ssrc=A9556386
PLAY   -> RTP-Info:  url=trackID=0;seq=13279;rtptime=...;ssrc=2840945542
```

`0xA9556386 == 2840945542`. Hex in `Transport`, decimal in `RTP-Info`.

RFC 2326 fixes the radix for `ssrc` in the Transport header — section 12.39,
eight hex digits. It says nothing about the radix in RTP-Info, section 12.33.
Dahua read that gap the other way, and it is not clearly wrong to.

`retina` parses both as hex and returns a hard error on failure, so a session
that set up cleanly dies at PLAY. Note that `rtptime`, two match arms above the
one that fails, warns and continues for exactly the same class of problem.

**Status: upstream since retina 0.4.21** (scottlamb/retina#137, released
2026-10-04): the SSRC in `RTP-Info` is ignored and learned from `Transport` or
the first packet instead. The gateway used a fork with the fix until
2026-12-04 and has built against crates.io since. The fake camera now speaks
this dialect (`FakeCamera::start_dahua`), and a test in `rtsp.rs` fails on
retina 0.4.20 with the same `Unparseable ssrc 2840945542` this device produced.

### What we could not test here

ONVIF. Only the RTSP port is forwarded, so `GetProfiles`, `GetStreamUri` and
device information were unreachable, and WS-Discovery is multicast and does not
cross a routed boundary anyway.

That left a real gap in the gateway, which this device made obvious. There were
two ways in and nothing between them: multicast discovery, which needs the
camera on the same segment, or `CAMERA_RTSP_URL`, which skips ONVIF entirely and
gives up profile selection, the substream and snapshots. A camera reachable by
address but not by multicast — a separate VLAN, a VPN, a port forward — had no
good path.

**Closed by `ONVIF_HOSTS`.** A comma-separated list of addresses the gateway
talks ONVIF to directly. Bare host, `host:port`, or a full URL when the vendor's
path is not the usual one:

```text
ONVIF_HOSTS=192.168.1.50,10.0.0.4:8899,http://10.0.0.9/onvif/device
ONVIF_DISCOVERY_SECONDS=0
```

Setting the wait to zero skips discovery, which on a routed network is three
seconds a cycle spent on a probe that cannot succeed.

A camera found both ways is resolved once. Discovery wins, because its endpoint
reference is a stable identity while an address is only a place — and resolving
the same camera twice would give it two ids and list it twice.

⚠️ **This is still untested against ONVIF hardware.** The device above exposes
only RTSP, so the code path has unit tests and no camera behind it. The first
person to point it at a real camera on a routed network should expect to find
something.

## What twenty hours against that camera looked like

The gateway was left pointed at it overnight. 186 failed probes out of roughly
1900, in **32 separate windows**:

```text
09-04 11:38 -> 17:46   single failures, an hour or two apart
09-04 19:57 -> 23:48   windows of 1-6 minutes, more often
09-05 01:12 -> 06:17   worse: 8, 10, 10, 15 minutes
09-05 07:02 -> 07:26   two windows of 5 minutes, then clear
```

**None of it was the camera and none of it was the gateway.** During an outage a
raw `OPTIONS` to the device answered in 0.08s and an authenticated `DESCRIBE` in
1.12s, so the RTSP server was healthy throughout. The log carries three
`No route to host (os error 113)`, which is a routing failure and not something
an application invents. It was the link, degrading overnight and clearing by
morning.

The gateway recovered from all 32 without intervention and without leaking
anything, which is a soak test nobody planned to run.

**What it did do badly was retry.** A fifteen-minute outage cost twenty-five
probes, each waiting out an eight-second timeout and writing an identical
warning. That is what `backoff.rs` is for now: the wait doubles from the probe
interval up to a five-minute ceiling and resets the moment the camera answers.
The ceiling is deliberately low — a longer one would quieten the log by leaving
the dashboard wrong for most of a recovery.

## Running the real-camera test

```text
RELAYSIGHT_TEST_RTSP_URL='rtsp://user:pass@host:554/path' \
  cargo test -p vms-gateway -- --ignored --nocapture real_camera
```

The URL carries a password, so it is read from the environment and never
printed. Only the redacted endpoint appears in the output, which also exercises
`redacted_endpoint` against a real credentialed URL rather than a synthetic one.

Expect packet loss over the internet. One channel here reported 181 lost packets
at 11 fps and the other 0 at 20 fps, on the same device in the same minute. That
is the link, not the code, and the telemetry reporting it is the point.

Measured again on 2026-12-05, six samples thirty seconds apart with nothing
else dialling: the loss moved between the channels rather than belonging to
one. Channel 1 went from 605 lost packets at 4.8 fps to none at 24.7 fps in
one interval while channel 2 went the other way, and in one sample both were
clean at about 3.3 Mbit/s each. The gateway probes its sources one after
another, so it is not two of its own dials competing for the uplink. It is the
link, or the device shedding load, and one recording that day came back with
only its key frames while the other channel was down to 5 fps
(`docs/ARCHIVE.md`).
