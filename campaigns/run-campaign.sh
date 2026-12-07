#!/bin/bash
# Chaos campaign orchestrator: runs a fail-soft long campaign.
#
#   personas (synthetic sessions)  +  web observer (real Chromium clients)
#   +  android observer (phone app in the emulator)  +  health monitor
#
# Everything appends to one JSONL event log per campaign. The only fatal
# condition is the server being unhealthy for ~3 consecutive minutes
# (then everything is stopped and the incident recorded).
#
# Usage:
#   bash campaigns/run-campaign.sh <name> <duration-sec> <direct|cloudflare>
#
# Optional env overrides:
#   ACTORS       persona spec for chaos.mjs (default: gremlins+flapper+zombie+tabs+lurker)
#   WEB_USERS    web observer users (default "w1,w2,w3")
#   TABS_USER    same-login tabs user (default "wt")
#   TABS_N       tabs for that user (default 3)
#   MOVIE        longvideo | testvideo | human (default longvideo)
#   ANDROID      1 = include the phone observer (default 0)
#   ANDROID_E2E  1 = run the android e2e round trip (login->browse->play->
#                  stop) as a one-shot beat; boots the emulator headless if
#                  no device. Mutually exclusive with ANDROID=1 (same app).
#   IMAGE_TAG    server image tag to pin in the campaign meta (default jellyfin-syncplay:dev)
#
# Campaign output: campaigns/runs/<name>-<ts>/ inside the repo (gitignored;
# contains random passwords). Override with CAMPAIGNS_DIR. The cloudflare
# tunnel URL is written to tunnel-url inside it, never printed.

set -u
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
DOCKER="${DOCKER:-docker}"

NAME=${1:?campaign name}
DURATION=${2:?duration seconds}
MODE=${3:?direct|cloudflare}

ACTORS=${ACTORS:-g1:gremlin,g2:gremlin,f1:flapper,z1:zombie,t1:tabs,l1:lurker}
WEB_USERS=${WEB_USERS:-w1,w2,w3}
TABS_USER=${TABS_USER-wt}
TABS_N=${TABS_N:-3}
MOVIE=${MOVIE:-longvideo}
ANDROID=${ANDROID:-0}
ANDROID_E2E=${ANDROID_E2E:-0}
THROTTLE_USER=${THROTTLE_USER-}
IMAGE_TAG=${IMAGE_TAG:-jellyfin-syncplay:dev}
BASE=${BASE:-http://localhost:8096}

TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "${CAMPAIGNS_DIR:-$REPO/campaigns/runs}"
DIR="${CAMPAIGNS_DIR:-$REPO/campaigns/runs}/${NAME}-${TS}"
mkdir -p "$DIR"
chmod 700 "$DIR" 2>/dev/null || true
GROUP="${NAME} group"

# movie name -> library item name
case "$MOVIE" in
    longvideo) MOVIE_NAME=longvideo ;;
    testvideo) MOVIE_NAME=testvideo ;;
    human) MOVIE_NAME=TheHumanEquationFinal ;;
    *) MOVIE_NAME="$MOVIE" ;;
esac

log() { echo "[campaign] $(date -u +%H:%M:%S) $*"; }

cleanup() {
    rc=$?
    [ -n "${TUNNEL:-}" ] && "$DOCKER" rm -f "$TUNNEL" >/dev/null 2>&1
    for pid in ${PIDS:-}; do kill "$pid" >/dev/null 2>&1; done
    log "campaign stopped (rc=$rc)"
}
trap cleanup EXIT

# --- 0. record what we are running -------------------------------------------
"$DOCKER" inspect --format '{{.Config.Image}}' jellyfin-dev > /dev/null 2>&1 \
    && "$DOCKER" inspect --format '{{.Config.Image}}' jellyfin-dev > "$DIR/server-image.txt" \
    || echo "server-not-running" > "$DIR/server-image.txt"
# Build provenance (org.jellyfin-qa.* labels from setup/build-server-image.sh):
# lets a run's meta prove which branches the server+web were built from. A dev
# image silently rebuilt from the wrong branch once invalidated a whole campaign.
PROV=$(docker inspect --format '{{index .Config.Labels "org.jellyfin-qa.server"}}|{{index .Config.Labels "org.jellyfin-qa.web"}}' jellyfin-dev 2>/dev/null)
[ -n "$PROV" ] || PROV="unlabeled-image"
cat > "$DIR/meta.txt" <<EOF
campaign=$NAME
mode=$MODE
started=$(date -u +%FT%TZ)
duration_sec=$DURATION
group=$GROUP
image_pinned=$IMAGE_TAG
image_running=$(cat "$DIR/server-image.txt" 2>/dev/null)
image_provenance=$PROV
actors=$ACTORS
web_users=$WEB_USERS tabs_user=$TABS_USER/$TABS_N
movie=$MOVIE android=$ANDROID
workspace_head=$(git rev-parse --short HEAD 2>/dev/null)
EOF
log "campaign $NAME ($MODE) for ${DURATION}s -> $DIR"

# --- 1. server up? ------------------------------------------------------------
if ! curl -s -o /dev/null --max-time 3 http://localhost:8096/health; then
    log "server down; starting $IMAGE_TAG"
    bash "$REPO/setup/run-server.sh" "$IMAGE_TAG" || { log "FATAL: server would not start"; exit 1; }
fi

# --- 2. users + movie id ------------------------------------------------------
ACTOR_NAMES=$(echo "$ACTORS" | tr ',' '\n' | cut -d: -f1 | paste -sd,)
USERS_CSV=$(echo "$ACTOR_NAMES,$WEB_USERS,$TABS_USER" | tr -s ', ' ',')
# Multi-movie: MOVIE may be a comma-separated list (the web observer then
# picks a random entry for every play action, stressing the banner across
# media switches). Provisioning and the synthetic personas use the first
# entry (they need a single item id).
node "$REPO/campaigns/provision-users.mjs" --out "$DIR/creds.json" --prefix "$NAME" \
    --users "$USERS_CSV" --movie-name "$(echo "$MOVIE_NAME" | cut -d, -f1)" > "$DIR/provision.log" 2>&1 \
    || { log "FATAL: provisioning failed"; exit 1; }
MOVIE_ID=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$DIR/creds.json'))._movie)")
log "provisioned; movie $MOVIE_NAME = ${MOVIE_ID:0:8}..."

# --- 3. optional cloudflare tunnel -------------------------------------------
if [ "$MODE" = "cloudflare" ]; then
    NETWORK=syncplay-tunnel
    TUNNEL=jellyfin-tunnel-$NAME
    "$DOCKER" network inspect "$NETWORK" >/dev/null 2>&1 || "$DOCKER" network create "$NETWORK" >/dev/null
    "$DOCKER" network connect "$NETWORK" jellyfin-dev 2>/dev/null || true
    "$DOCKER" rm -f "$TUNNEL" >/dev/null 2>&1 || true
    "$DOCKER" run -d --name "$TUNNEL" --rm \
        --network "$NETWORK" --cap-drop ALL --security-opt no-new-privileges \
        --read-only --tmpfs /tmp:rw,size=16m \
        cloudflare/cloudflared:latest tunnel --url http://jellyfin-dev:8096 --no-autoupdate >/dev/null
    URL_FILE="$DIR/tunnel-url"
    for _ in $(seq 1 60); do
        "$DOCKER" logs "$TUNNEL" 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | head -1 > "$URL_FILE" || true
        [ -s "$URL_FILE" ] && break
        sleep 2
    done
    [ -s "$URL_FILE" ] || { log "FATAL: tunnel never came up"; exit 1; }
    chmod 600 "$URL_FILE"
    BASE=$(cat "$URL_FILE")
    log "tunnel up (url not printed)"
fi

# --- 4. launch actors ---------------------------------------------------------
PIDS=""

# personas (synthetic sessions)
node "$REPO/features/syncplay/campaigns/personas.mjs" --campaign "$NAME" --out "$DIR" --duration "$DURATION" \
    --base "$BASE" --group "$GROUP" --creds "$DIR/creds.json" --movie "$MOVIE_ID" \
    --actors "$ACTORS" > "$DIR/personas.log" 2>&1 &
PIDS="$PIDS $!"

# web observer (real chromium clients) — short warmup so the group exists first
sleep 10
WEB_ARG=""
[ -n "$WEB_USERS" ] && WEB_ARG="--users $WEB_USERS"
TABS_ARG=""
[ -n "$TABS_USER" ] && TABS_ARG="--tabs-user $TABS_USER --tabs $TABS_N"
THROTTLE_ARG=""
[ -n "$THROTTLE_USER" ] && THROTTLE_ARG="--throttle-user $THROTTLE_USER"
JF_BASE="$BASE" node "$REPO/features/syncplay/campaigns/browser-observer.mjs" --campaign "$NAME" --out "$DIR" \
    --duration "$DURATION" --group "$GROUP" --creds "$DIR/creds.json" \
    $WEB_ARG $TABS_ARG $THROTTLE_ARG --movie "$MOVIE_NAME" > "$DIR/web-observer.log" 2>&1 &
PIDS="$PIDS $!"

# android observer (phone app) — direct connection only
if [ "$ANDROID" = "1" ]; then
    node "$REPO/features/syncplay/campaigns/android-observer.mjs" --campaign "$NAME" --out "$DIR" \
        --duration "$DURATION" --group "$GROUP" > "$DIR/android-observer.log" 2>&1 &
    PIDS="$PIDS $!"
fi

# android e2e round-trip beat — one login->browse->play->stop pass against
# the emulator app, recorded into events.jsonl (steps as beats/incidents).
if [ "$ANDROID_E2E" = "1" ] && [ "$ANDROID" != "1" ]; then
    (
        source "$REPO/clients/android/env.sh"
        node "$REPO/clients/android/e2e-roundtrip.mjs" > "$DIR/android-e2e.log" 2>&1
        rc=$?
        while IFS= read -r line; do
            # step results may embed raw JSON (e.g. item ids) - strip the
            # quotes so the appended line stays valid JSON
            line="${line//\"/}"
            case "$line" in
                "PASS:"*)
                    echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"$NAME\",\"actor\":\"android-e2e\",\"persona\":\"android\",\"kind\":\"beat\",\"detail\":{\"act\":\"e2e-step\",\"result\":\"$line\"}}" >> "$DIR/events.jsonl" ;;
                "FAIL:"*)
                    echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"$NAME\",\"actor\":\"android-e2e\",\"persona\":\"android\",\"kind\":\"incident\",\"detail\":{\"act\":\"e2e-step\",\"result\":\"$line\"}}" >> "$DIR/events.jsonl" ;;
            esac
        done < "$DIR/android-e2e.log"
        echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"$NAME\",\"actor\":\"android-e2e\",\"persona\":\"android\",\"kind\":\"beat\",\"detail\":{\"act\":\"e2e-verdict\",\"exit\":$rc}}" >> "$DIR/events.jsonl"
    ) &
fi

log "launched: personas, web observer$( [ "$ANDROID" = "1" ] && echo ', android observer' )$( [ "$ANDROID_E2E" = "1" ] && echo ', android e2e beat' )"

# --- 5. monitor --------------------------------------------------------------
HEALTH_FAILS=0
START=$(date +%s)
while true; do
    sleep 60
    NOW=$(date +%s)
    ELAPSED=$((NOW - START))

    # campaign duration reached?
    if [ "$ELAPSED" -ge "$DURATION" ]; then
        log "duration reached; waiting for actors to wind down"
        break
    fi

    # health check (direct, always: the server is local even in tunnel mode)
    if curl -s -o /dev/null --max-time 5 http://localhost:8096/health; then
        HEALTH_FAILS=0
    else
        HEALTH_FAILS=$((HEALTH_FAILS + 1))
        echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"$NAME\",\"kind\":\"incident\",\"detail\":{\"act\":\"health-fail\",\"consecutive\":$HEALTH_FAILS}}" >> "$DIR/events.jsonl"
        if [ "$HEALTH_FAILS" -ge 3 ]; then
            log "FATAL: server unhealthy for ~3 minutes; stopping campaign"
            echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"$NAME\",\"kind\":\"incident\",\"detail\":{\"act\":\"campaign-fatal-health\"}}" >> "$DIR/events.jsonl"
            break
        fi
    fi

    # liveness beat every 10 minutes
    if [ $((ELAPSED % 600)) -lt 61 ]; then
        ALIVE=0
        for pid in $PIDS; do kill -0 "$pid" 2>/dev/null && ALIVE=$((ALIVE + 1)); done
        # grep -c prints "0" itself on no match (exiting 1); adding || echo 0 would
# append a SECOND 0 and embed a newline into the monitor event's JSON.
INC=$(grep -c '"kind":"incident"' "$DIR/events.jsonl" 2>/dev/null)
INC=${INC:-0}
        echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"$NAME\",\"kind\":\"beat\",\"detail\":{\"act\":\"monitor\",\"elapsedSec\":$ELAPSED,\"aliveProcs\":$ALIVE,\"incidents\":$INC}}" >> "$DIR/events.jsonl"
        log "t=${ELAPSED}s alive=$ALIVE incidents=$INC"
    fi
done

# --- 6. wind down + summary ---------------------------------------------------
# children have their own --duration and wind down themselves; give them a
# grace window, then force-kill any stragglers.
GRACE=150
ELAPSED_WAIT=0
while [ "$ELAPSED_WAIT" -lt "$GRACE" ]; do
    ANY=0
    for pid in $PIDS; do kill -0 "$pid" 2>/dev/null && ANY=1; done
    [ "$ANY" = "0" ] && break
    sleep 10
    ELAPSED_WAIT=$((ELAPSED_WAIT + 10))
done
for pid in $PIDS; do kill "$pid" >/dev/null 2>&1; done
sleep 3
for pid in $PIDS; do kill -9 "$pid" >/dev/null 2>&1; done

python3 - "$DIR" "$NAME" <<'EOF' > "$DIR/summary.txt"
import json, sys
from collections import Counter
d, name = sys.argv[1], sys.argv[2]
kinds = Counter(); acts = Counter(); actors = Counter()
drifts = []
for line in open(f'{d}/events.jsonl'):
    try: e = json.loads(line)
    except: continue
    kinds[e['kind']] += 1
    actors[e.get('actor', 'orchestrator')] += 1
    a = e['detail'].get('act')
    if a: acts[a] += 1
    if e['kind'] == 'obs' and e['detail'].get('driftS') is not None:
        drifts.append(e['detail']['driftS'])
print(f'campaign {name} summary')
print('events by kind:', dict(kinds))
print('actors:', dict(actors))
print('top acts:', dict(acts.most_common(12)))
if drifts:
    drifts.sort()
    print(f'driftS: n={len(drifts)} median={drifts[len(drifts)//2]:.1f} p95={drifts[int(len(drifts)*0.95)]:.1f} max={drifts[-1]:.1f}')
EOF
cat "$DIR/summary.txt"

# Disk hygiene: prune old run dirs. The prune script never touches a dir
# modified in the last ACTIVE_HOURS, so this run's own dir is protected;
# failures are non-fatal.
bash "$REPO/setup/prune-campaign-runs.sh" || log "prune skipped/failed (non-fatal)"

log "campaign $NAME done"
