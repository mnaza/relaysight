#!/usr/bin/env bash
# Play a clip cut from a gateway's ring in a real browser, to its end.
#
#   make check-archive-play
#
# The dashboard's player failed every ring clip the first time a real camera
# was recorded (2026-12-05), and nothing in web/tests could have said so. A
# clip cut from the ring keeps the decode times of the session it was recorded
# in, so its video starts minutes in, and the player pressed play at zero and
# waited there. And it appended a whole recording before playing, which
# Firefox refuses past its buffer — about 150 MB, the 81st segment of ten
# minutes from that NVR. jsdom has neither a media stack nor a quota, and
# ffmpeg decoding a file is not a browser playing it.
#
# So this runs the chain as separate processes: ffmpeg publishing the
# committed fixture, the real gateway recording it into its ring, the real
# control plane, the storage plugin with MinIO behind it, and a headless
# Firefox driving the shipped dashboard. The gateway is asked to keep the last
# forty seconds of a ring that has seventy, so the clip starts well past zero,
# and Firefox's buffer is lowered to a few hundred kilobytes so forty seconds
# of the fixture does not fit in it — the same refusal ten minutes from a real
# camera gets at the default. It fails unless the clip plays from where its
# video starts to where it ends, frames and all, with no error on the page.
#
# Needs: docker (MinIO), firefox, ffmpeg, and the reference storage plugin
# beside this repository. boto3 goes into a venv under ~/.cache the first time.
#
# No credentials are committed: the admin password, the gateway and plugin
# tokens and MinIO's keys are generated per run.
set -euo pipefail

cd "$(dirname "$0")/.."

need() {
    command -v "$1" >/dev/null || { echo "$1 is not on PATH; $2" >&2; exit 1; }
}
need ffmpeg "it stands in for the camera here"
need firefox "this check is about a real browser, so there is nothing to fall back to"
need docker "MinIO runs in a container"

PLUGIN="${STORAGE_PLUGIN:-../relaysight-plugins/storage-s3/plugin.py}"
[ -f "$PLUGIN" ] || { cat >&2 <<EOF
the storage plugin is not at $PLUGIN.
Reference plugins live in their own repository; clone it beside this one, or
point STORAGE_PLUGIN at plugin.py.
EOF
exit 1; }
MINIO_IMAGE="${MINIO_IMAGE:-cgr.dev/chainguard/minio:latest}"

# boto3 is the plugin's one dependency. Kept between runs, outside the repo.
venv="${XDG_CACHE_HOME:-$HOME/.cache}/relaysight/storage-s3-venv"
if ! "$venv/bin/python" -c 'import boto3' 2>/dev/null; then
    echo "0/8 putting boto3 in $venv, once"
    python3 -m venv "$venv"
    "$venv/bin/pip" install -q -r "$(dirname "$PLUGIN")/requirements.txt"
fi

work="$(mktemp -d)"
minio="rs-check-archive-$$"
api_pid=""; gw_pid=""; ff_pid=""; web_pid=""; plugin_pid=""; browser_pid=""; tailer=""
cleanup() {
    # The publisher and the browser are pipelines in their own sessions: kill
    # the group, or cat, ffmpeg and Firefox outlive the check.
    for group in "$ff_pid" "$browser_pid"; do
        [ -n "$group" ] && kill -- "-$group" 2>/dev/null || true
    done
    for pid in "$tailer" "$web_pid" "$gw_pid" "$api_pid" "$plugin_pid"; do
        [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
    done
    docker rm -f "$minio" >/dev/null 2>&1 || true
    wait 2>/dev/null || true
    rm -rf "$work"
}
trap cleanup EXIT

free_port() {
    python3 - <<'PY'
import socket
with socket.socket() as s:
    s.bind(("127.0.0.1", 0))
    print(s.getsockname()[1])
PY
}

wait_for() {
    local what="$1" tries="${2:-60}"
    for _ in $(seq 1 "$tries"); do
        eval "$what" >/dev/null 2>&1 && return 0
        sleep 1
    done
    return 1
}

secret() { head -c 12 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9'; }

API_PORT="$(free_port)"; RTMP_PORT="$(free_port)"; WEB_PORT="$(free_port)"
MINIO_PORT="$(free_port)"; PLUGIN_PORT="$(free_port)"
ADMIN_PASSWORD="check-archive-$(secret)"
GATEWAY_TOKEN="check-archive-token-$(secret)"
PLUGIN_TOKEN="check-archive-plugin-$(secret)"
MINIO_USER="check$(secret)"; MINIO_PASSWORD="check-$(secret)$(secret)"
STREAM_KEY="checkarchive"
API="http://127.0.0.1:$API_PORT"
# Seventy seconds in the ring, the last forty kept: the clip's video starts
# about thirty seconds in, which is the case a clip made on request never is.
RING_SECONDS=70
CLIP_SECONDS=40
# Forty seconds of the fixture is about a megabyte; Firefox's default is about
# 150 MB, which a ten-minute clip from a real camera does not fit in either.
BUFFER_BYTES=300000

cookie="$work/cookie"
login() {
    curl -fs -c "$cookie" -H 'content-type: application/json' \
        -d "{\"email\":\"admin@localhost\",\"password\":\"$ADMIN_PASSWORD\"}" \
        -o /dev/null "$API/api/v1/auth/login"
}

camera_id() {
    curl -fs -b "$cookie" "$API/api/v1/cameras" | python3 -c "
import json, sys
for camera in json.load(sys.stdin):
    if camera.get('status') == 'healthy':
        print(camera['camera_id'])
        break
"
}

echo "1/8 building the control plane and the gateway"
cargo build -q -p vms-api -p vms-gateway

echo "2/8 starting MinIO on $MINIO_PORT and the storage plugin on $PLUGIN_PORT"
docker run -d --rm --name "$minio" -p "127.0.0.1:$MINIO_PORT:9000" \
    -e MINIO_ROOT_USER="$MINIO_USER" -e MINIO_ROOT_PASSWORD="$MINIO_PASSWORD" \
    "$MINIO_IMAGE" server /data >/dev/null
wait_for "curl -fs -o /dev/null http://127.0.0.1:$MINIO_PORT/minio/health/live" \
    || { echo "MinIO did not come up" >&2; docker logs "$minio" 2>&1 | tail -n 5 >&2; exit 1; }
export AWS_ACCESS_KEY_ID="$MINIO_USER" AWS_SECRET_ACCESS_KEY="$MINIO_PASSWORD" AWS_REGION=us-east-1
"$venv/bin/python" -I -c "
import boto3, sys
boto3.client('s3', endpoint_url=sys.argv[1]).create_bucket(Bucket='vms')
" "http://127.0.0.1:$MINIO_PORT"
# Every audience signs for the same address: the gateway, the control plane
# and the browser are all on this machine.
PLUGIN_TOKEN="$PLUGIN_TOKEN" PORT="$PLUGIN_PORT" S3_BUCKET=vms \
S3_ENDPOINT="http://127.0.0.1:$MINIO_PORT" S3_ADDRESSING_STYLE=path \
    "$venv/bin/python" -I "$PLUGIN" >"$work/plugin.log" 2>&1 &
plugin_pid=$!
wait_for "curl -fs -o /dev/null -H 'authorization: Bearer $PLUGIN_TOKEN' http://127.0.0.1:$PLUGIN_PORT/v1/plugin/health" \
    || { echo "the storage plugin did not come up" >&2; tail -n 5 "$work/plugin.log" >&2; exit 1; }
mkdir -p "$work/plugins.d"
cat > "$work/plugins.d/storage-s3.json" <<JSON
{
  "endpoint": "http://127.0.0.1:$PLUGIN_PORT",
  "enabled": true,
  "token_env": "STORAGE_PLUGIN_TOKEN",
  "manifest": {
    "id": "storage-s3", "name": "S3 Compatible Storage", "version": "0.2.0",
    "protocol_version": 1, "vendor": "example",
    "description": "Presigned S3/MinIO/B2 storage connector.",
    "capabilities": ["storage_blob"]
  },
  "placement": "control_plane"
}
JSON

echo "3/8 starting the control plane on $API_PORT"
API_BIND="127.0.0.1:$API_PORT" \
DATABASE_URL="sqlite:$work/vms.db" \
ADMIN_PASSWORD="$ADMIN_PASSWORD" \
GATEWAY_TOKEN="$GATEWAY_TOKEN" \
PLUGIN_DIR="$work/plugins.d" \
STORAGE_PLUGIN_TOKEN="$PLUGIN_TOKEN" \
RTC_STUN_URLS="" \
RUST_LOG=warn \
    ./target/debug/vms-api >"$work/api.log" 2>&1 &
api_pid=$!
wait_for "curl -fs -o /dev/null $API/healthz" || { echo "the control plane did not come up" >&2; tail -n 5 "$work/api.log" >&2; exit 1; }

echo "4/8 starting the gateway and publishing the fixture over RTMP on $RTMP_PORT"
API_URL="$API" \
GATEWAY_ID=check-archive \
SITE_ID=check-archive \
GATEWAY_TOKEN="$GATEWAY_TOKEN" \
GATEWAY_STATE_DIR="$work/gateway" \
RTMP_LISTEN="127.0.0.1:$RTMP_PORT" \
ONVIF_DISCOVERY_SECONDS=0 \
CAMERA_PROBE_INTERVAL_SECONDS=5 \
RUST_LOG=warn \
    ./target/debug/vms-gateway >"$work/gateway.log" 2>&1 &
gw_pid=$!

wait_for login || { echo "could not log in as the seeded owner" >&2; exit 1; }
wait_for "curl -fs -b $cookie $API/api/v1/gateways | grep -q check-archive" \
    || { echo "the gateway never reported in" >&2; tail -n 5 "$work/gateway.log" >&2; exit 1; }
curl -fs -b "$cookie" -H 'content-type: application/json' \
    -d "{\"gateway_id\":\"check-archive\",\"name\":\"Check archive\",\"kind\":\"rtmp\",\"address\":\"$STREAM_KEY\"}" \
    -o /dev/null "$API/api/v1/sources"
# The gateway refuses a publisher on a key it has not been told about.
wait_for "curl -fs -b $cookie $API/api/v1/cameras | grep -q 'Check archive'" 60 \
    || { echo "the gateway never picked up the pushed source" >&2; tail -n 5 "$work/gateway.log" >&2; exit 1; }
# Through a pipe, because raw H.264 cannot be seeked for -stream_loop (see
# check-live.sh); setsid so the pipeline can be killed as one group.
setsid bash -c "while :; do cat edge/gateway/fixtures/camera.h264; done \
    | ffmpeg -hide_banner -loglevel error -re -f h264 -framerate 25 -i pipe:0 -c copy \
      -f flv 'rtmp://127.0.0.1:$RTMP_PORT/live/$STREAM_KEY'" \
    >"$work/ffmpeg.log" 2>&1 &
ff_pid=$!
wait_for "test -n \"\$(camera_id)\"" 90 \
    || { echo "the pushed stream never became a healthy camera" >&2; head -n 12 "$work/ffmpeg.log" >&2; exit 1; }
CAMERA="$(camera_id)"
echo "    camera $CAMERA is healthy"

echo "5/8 recording it continuously until the ring holds ${RING_SECONDS}s"
curl -fs -b "$cookie" -H 'content-type: application/json' \
    -d '{"mode":"continuous","retention_days":1,"keep":[]}' \
    -o /dev/null "$API/api/v1/cameras/$CAMERA/recording-policy"
ring_seconds() {
    python3 - "$work/gateway/ring/$CAMERA" <<'PY'
import os, sys
spans = []
for name in os.listdir(sys.argv[1]) if os.path.isdir(sys.argv[1]) else []:
    if name.endswith(".m4s"):
        start, length = name.split("-")[:2]
        spans.append((int(start), int(start) + int(length)))
print(int((max(e for _, e in spans) - min(s for s, _ in spans)) / 1000) if spans else 0)
PY
}
wait_for "[ \$(ring_seconds) -ge $RING_SECONDS ]" $((RING_SECONDS + 60)) \
    || { echo "the ring holds $(ring_seconds)s after waiting; is the gateway recording?" >&2; grep -iE "record|ring" "$work/gateway.log" | tail -n 8 >&2; exit 1; }
echo "    the ring holds $(ring_seconds)s"

echo "6/8 keeping the last ${CLIP_SECONDS}s, through the storage plugin into MinIO"
curl -fs -b "$cookie" -H 'content-type: application/json' \
    -d "{\"seconds\":$CLIP_SECONDS}" -o /dev/null "$API/api/v1/cameras/$CAMERA/clips"
recorded() {
    curl -fs -b "$cookie" "$API/api/v1/cameras/$CAMERA/recordings" | python3 -c "
import json, sys
recordings = json.load(sys.stdin).get('recordings') or []
sys.exit(0 if recordings and recordings[0].get('segments') else 1)
"
}
wait_for recorded 90 || {
    echo "the clip never arrived as a recording" >&2
    echo "--- gateway:" >&2; grep -iE "clip|upload|storage" "$work/gateway.log" | tail -n 8 >&2
    echo "--- plugin:" >&2; tail -n 5 "$work/plugin.log" >&2
    exit 1
}
echo "    kept"

echo "7/8 playing it in a real Firefox, through the shipped dashboard"
# The shipped dashboard out of web/, with one module injected ahead of its own
# to log in and to watch the player. Everything else on the page is what ships.
mkdir -p "$work/web"
cp -r web/. "$work/web/"
rm -rf "$work/web/node_modules" "$work/web/tests" "$work/web/package.json" "$work/web/package-lock.json"
sed -e "s|@PASSWORD@|$ADMIN_PASSWORD|" -e "s|@CAMERA@|$CAMERA|" \
    scripts/archive-check-page.js > "$work/web/archive-check.js"
python3 - "$work/web/app.html" <<'PY'
import io, sys
path = sys.argv[1]
html = io.open(path, encoding="utf-8").read()
anchor = '<script type="module" src="dashboard.js"></script>'
assert anchor in html, "app.html no longer loads dashboard.js; the check cannot inject its driver"
io.open(path, "w", encoding="utf-8").write(
    html.replace(anchor, '<script type="module" src="archive-check.js"></script>\n  ' + anchor, 1))
PY
cp "$work/web/app.html" "$work/web/index.html"
python3 scripts/same-origin.py "$work/web" "$WEB_PORT" "$API" >"$work/web.log" 2>&1 &
web_pid=$!
wait_for "curl -fs -o /dev/null http://127.0.0.1:$WEB_PORT/" || { echo "the dashboard did not come up" >&2; exit 1; }

profile="$work/profile"
mkdir -p "$profile"
cat > "$profile/prefs.js" <<PREFS
user_pref("browser.dom.window.dump.enabled", true);
// A page pressing play without a person's click is what this check is, and a
// viewer's click is what the real player gets.
user_pref("media.autoplay.default", 0);
user_pref("media.autoplay.blocking_policy", 0);
// The buffer a source may hold before Firefox refuses an append. Lowered so a
// short clip meets the refusal a long one meets at the default.
user_pref("media.mediasource.eviction_threshold.video", $BUFFER_BYTES);
PREFS
# Headless Firefox ignores window.close(), so the browser is ended here on the
# driver's last line rather than left to run out its timeout.
: > "$work/browser.log"
setsid bash -c "timeout $((CLIP_SECONDS + 150)) firefox --headless --profile '$profile' --no-remote \
    'http://127.0.0.1:$WEB_PORT/' 2>&1 | grep --line-buffered '^CHECKARCHIVE' >'$work/browser.log'" &
browser_pid=$!
tail -f "$work/browser.log" --pid "$browser_pid" | sed -u 's/^CHECKARCHIVE /    /' &
tailer=$!
wait_for "grep -q 'CHECKARCHIVE done' '$work/browser.log' || ! kill -0 $browser_pid" $((CLIP_SECONDS + 160)) || true
kill -- "-$browser_pid" 2>/dev/null || true
browser_pid=""
sleep 1; kill "$tailer" 2>/dev/null || true

echo "8/8 what the viewer got"
python3 - "$work/browser.log" "$CLIP_SECONDS" <<'PY'
import re, sys

text = open(sys.argv[1]).read()
asked = float(sys.argv[2])


def last(pattern, cast=float):
    found = re.findall(pattern, text)
    return cast(found[-1]) if found else None


clip = last(r"clip_seconds=([\d.]+)")
started = last(r"playing at=([\d.]+)")
source_start = last(r"source_start=([\d.]+)")
ended = last(r"result ended=(\w+)", str) == "true"
at = last(r"result ended=\w+ at=([\d.]+)")
duration = last(r"duration=([\d.]+|NaN|Infinity)", str)
frames = last(r"frames=(\d+)", int) or 0
refusals = last(r"refusals=(\d+)", int) or 0
status = last(r"status hidden=\w+ text=(.*)", str) or ""
errors = [a or b or c for a, b, c in re.findall(r"error=(.*)|ERROR (.*)|page-(?:error|rejection) (.*)", text)]

problems = []
if not clip:
    problems.append("the dashboard listed no recording to play")
if source_start is None or source_start < 5:
    problems.append(f"the clip's own decode times start at {source_start}s: it was meant to start "
                    "well past zero, and a clip that does not is not the case this check is for")
if started is None:
    problems.append("playback never started")
elif started > 0.5:
    problems.append(f"the viewer's clock started at {started:.2f}s, not at zero: "
                    "the clip's decode times came through to the player's timeline")
if clip and at is not None and abs(at - clip) > 1:
    problems.append(f"the clock ended at {at:.2f}s on a {clip:.1f}s clip")
if refusals < 1:
    problems.append("Firefox never refused an append: the lowered buffer did not bite, "
                    "so the check no longer covers a recording larger than the buffer")
if not ended:
    problems.append(f"playback did not reach the end (stopped at {at}s of {duration})")
# A floor rather than a count: what matters is that the frames were shown,
# and the fixture's rate is whatever its encoder wrote into it.
if clip and frames < 20 * clip:
    problems.append(f"{frames} frames shown in a {clip:.1f}s clip")
if errors or re.search(r"fail", status, re.I):
    problems.append(f"the player reported an error: {status or errors[0]}")

if problems:
    print()
    for problem in problems:
        print(f"FAIL {problem}", file=sys.stderr)
    sys.exit(1)
print(f"\na {clip:.1f}s ring clip whose own clock starts at {source_start:.2f}s played in Firefox "
      f"from {started:.2f}s to its end at {at}s: "
      f"{frames} frames, {refusals} appends refused for room and waited out")
PY
