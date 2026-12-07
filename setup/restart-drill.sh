#!/bin/bash
# Server-restart drill: restart the dev container and verify recovery.
#
# The daytime campaign ran this manually (note groups, restart, wait for
# health, check how clients recover). This script makes it re-runnable:
#
#   1. Snapshot the pre-restart state: health, groups (SyncPlay listing),
#      active sessions.
#   2. Restart the container (docker restart jellyfin-dev).
#   3. Wait for /health.
#   4. Re-query: server answers again, the REST surface is sane, a fresh
#      login works (the "client recovery" proxy: any live client that
#      re-issues REST calls sees the same server; group state may be empty
#      after restart - the drill records it either way).
#
# Usage: bash setup/restart-drill.sh
# Env:   BASE (default http://localhost:8096), CONTAINER (default jellyfin-dev)
#
# NOTE: run this only when no campaign/playwright suite is live - it kills
# every connected client's session state.
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
BASE="${BASE:-http://localhost:8096}"
CONTAINER="${CONTAINER:-jellyfin-dev}"

fail() { echo "FAIL: $1" >&2; exit 1; }
note() { echo "== $1"; }

[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health")" = "200" ] || fail "server not healthy before drill"

note "pre-restart state"
TOKEN=$(curl -s -X POST "$BASE/Users/AuthenticateByName" \
    -H 'Content-Type: application/json' \
    -H 'Authorization: MediaBrowser Client="RestartDrill", Device="test-device", DeviceId="restart-drill", Version="1.0.0"' \
    -d '{"Username":"admin","Pw":"adminadmin"}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["AccessToken"])') \
    || fail "pre-restart auth failed"
AUTH="MediaBrowser Token=\"$TOKEN\", Client=\"RestartDrill\", Device=\"test-device\", DeviceId=\"restart-drill\", Version=\"1.0.0\""

PRE_GROUPS=$(curl -s -H "Authorization: $AUTH" "$BASE/SyncPlay/List" -X POST -H 'Content-Type: application/json' -d '{}')
PRE_SESSIONS=$(curl -s -H "Authorization: $AUTH" "$BASE/Sessions" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d))')
echo "groups before: $PRE_GROUPS"
echo "sessions before: $PRE_SESSIONS"

note "restarting $CONTAINER"
docker restart "$CONTAINER" >/dev/null || fail "docker restart failed"

note "waiting for health"
HEALTHY=0
for i in $(seq 1 60); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health")
    if [ "$code" = "200" ]; then HEALTHY=1; break; fi
    sleep 2
done
[ "$HEALTHY" = "1" ] || fail "server did not come back healthy within 120 s"
echo "healthy after restart"

note "post-restart recovery"
# The pre-restart token may or may not survive the restart (config volume
# keeps it: tokens live in the config db). A fresh auth must always work.
FRESH=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/Users/AuthenticateByName" \
    -H 'Content-Type: application/json' \
    -H 'Authorization: MediaBrowser Client="RestartDrill", Device="test-device", DeviceId="restart-drill-2", Version="1.0.0"' \
    -d '{"Username":"admin","Pw":"adminadmin"}')
[ "$FRESH" = "200" ] || fail "fresh login after restart returned $FRESH"
echo "fresh login: 200"

# REST sanity with the fresh token.
FTOKEN=$(curl -s -X POST "$BASE/Users/AuthenticateByName" \
    -H 'Content-Type: application/json' \
    -H 'Authorization: MediaBrowser Client="RestartDrill", Device="test-device", DeviceId="restart-drill-2", Version="1.0.0"' \
    -d '{"Username":"admin","Pw":"adminadmin"}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["AccessToken"])')
FAUTH="MediaBrowser Token=\"$FTOKEN\", Client=\"RestartDrill\", Device=\"test-device\", DeviceId=\"restart-drill-2\", Version=\"1.0.0\""
ITEMS=$(curl -s -H "Authorization: $FAUTH" "$BASE/Items?recursive=true&includeItemTypes=Movie" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["Items"]))')
echo "library visible after restart: $ITEMS movies"
[ "$ITEMS" -ge 1 ] || fail "library empty after restart"

POST_GROUPS=$(curl -s -H "Authorization: $FAUTH" "$BASE/SyncPlay/List" -X POST -H 'Content-Type: application/json' -d '{}')
echo "groups after: $POST_GROUPS"
POST_SESSIONS=$(curl -s -H "Authorization: $FAUTH" "$BASE/Sessions" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d))')
echo "sessions after: $POST_SESSIONS (pre-restart web sessions get reaped or linger; recorded, not asserted)"

# Clean up the drill's own sessions.
curl -s -o /dev/null -X POST "$BASE/Sessions/Logout" -H "Authorization: $AUTH"
curl -s -o /dev/null -X POST "$BASE/Sessions/Logout" -H "Authorization: $FAUTH"

note "PASS: restart drill complete - server healthy, fresh login OK, library intact"
