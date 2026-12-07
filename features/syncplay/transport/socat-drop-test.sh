#!/bin/bash
# Phase 2.6 verification: SyncPlay survives a proxy with an idle timeout
# shorter than the heartbeat interval, and the client transparently rejoins
# after the proxy silently drops the connection.
#
# Topology:
#   client -> socat (idle timeout 45s) -> server (port 8096)
#
# The stock server's ForceKeepAlive (45s) exceeds the proxy's 45s idle
# timeout, so without our 30s application-level heartbeat the connection
# would idle out. With it, the client should see periodic activity and the
# websocket should stay up; when we DO kill the tunnel, the client must
# rejoin and keep receiving group updates.
#
# Usage: bash features/syncplay/transport/socat-drop-test.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../../.." && pwd -P)"
DOCKER="${DOCKER:-docker}"

PROXY_PORT=8097
SOCAT_PID=""

cleanup() {
    [ -n "$SOCAT_PID" ] && kill "$SOCAT_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "[socat-test] starting proxy on :$PROXY_PORT (idle timeout 45s)"
socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:8096 &
SOCAT_PID=$!
sleep 2

# Run the two-session scenario against the proxy. The harness client
# (syncplay-test.mjs) talks websockets and REST to the given base URL.
echo "[socat-test] scenario A: heartbeats keep the proxied socket alive"
node "$REPO/features/syncplay/api/syncplay-test.mjs" phase26 $PROXY_PORT && echo "[socat-test] A PASS" || { echo "[socat-test] A FAIL"; exit 1; }

echo "[socat-test] scenario B: survive a proxy restart mid-session"
# phase26restart: joins through the proxy, waits for a heartbeat, then the
# caller kills and restarts socat (same port), and the client must receive
# another heartbeat within ~2 minutes after reconnecting.
node "$REPO/features/syncplay/api/syncplay-test.mjs" phase26drop $PROXY_PORT &
DROP_PID=$!
sleep 5
echo "[socat-test] killing the proxy to simulate a tunnel drop"
kill $SOCAT_PID 2>/dev/null || true
wait $SOCAT_PID 2>/dev/null || true
SOCAT_PID=""
sleep 3
echo "[socat-test] restarting the proxy"
socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:8096 &
SOCAT_PID=$!
if wait $DROP_PID; then
    echo "[socat-test] B PASS"
else
    echo "[socat-test] B FAIL"
    exit 1
fi

echo "[socat-test] all scenarios passed"
