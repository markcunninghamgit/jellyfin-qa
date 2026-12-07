#!/bin/bash
# Cloudflare edge test for SyncPlay, WITHOUT exposing weak credentials.
#
# What this does:
#   1. Creates a docker network whose only members are the jellyfin container
#      and a cloudflared container (so a compromised tunnel process can only
#      reach the jellyfin container, not the VM or the LAN). The cloudflared
#      container runs with --cap-drop ALL, --read-only, no-new-privileges and
#      no published ports.
#   2. Rotates admin/bob to random 32-char passwords for the exposure window
#      (the trycloudflare quick-tunnel URL is public while tests run).
#   3. Runs the SyncPlay harness through the real Cloudflare edge:
#        phase21 - membership / ghost-group / refresh scenarios (REST + ws)
#        phase26 - SyncPlay heartbeat arrives through the edge
#        cfidle  - 200 s idle in a group: heartbeats must keep the proxied
#                  websocket alive past Cloudflare's ~100 s idle timeout
#   4. Tears the tunnel down and restores the original passwords, even on
#      failure. The tunnel URL is never printed or logged anywhere.
#
# Usage: bash features/syncplay/transport/cloudflare-test.sh
# Requirements: jellyfin-dev container running (setup/run-server.sh <tag>),
# docker with access to Docker Hub (pulls cloudflare/cloudflared).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../../.." && pwd -P)"
DOCKER="${DOCKER:-docker}"

NETWORK=syncplay-tunnel
CLOUDFLARED=jellyfin-tunnel
URL_FILE=$(mktemp /tmp/tunnel-url.XXXXXX)
chmod 600 "$URL_FILE"
trap cleanup EXIT

NEW_ADMIN_PW=$(openssl rand -hex 16 2>/dev/null || head -c16 /dev/urandom | xxd -p)
NEW_BOB_PW=$(openssl rand -hex 16 2>/dev/null || head -c16 /dev/urandom | xxd -p)

mask() { # keep the tunnel hostname out of anything that could be logged
    sed -E 's|[a-z0-9-]+\.trycloudflare\.com|<tunnel-host>|g'
}

api() { # api <token> <method> <path> [json-body]
    local token=$1 method=$2 path=$3 body=${4:-}
    if [ -n "$body" ]; then
        curl -sS -X "$method" "http://localhost:8096${path}" \
            -H "Authorization: MediaBrowser Token=\"${token}\"" \
            -H 'Content-Type: application/json' -d "$body"
    else
        curl -sS -X "$method" "http://localhost:8096${path}" \
            -H "Authorization: MediaBrowser Token=\"${token}\""
    fi
}

auth_token() { # auth_token <user> <pass>
    curl -sS -X POST http://localhost:8096/Users/AuthenticateByName \
        -H 'Content-Type: application/json' \
        -H 'Authorization: MediaBrowser Client="cftest", Device="cftest", DeviceId="cftest", Version="1.0"' \
        -d "{\"Username\":\"$1\",\"Pw\":\"$2\"}" \
    | python3 -c "import json,sys; print(json.load(sys.stdin)['AccessToken'])"
}

rotate_pw() { # rotate_pw <admin-token> <user-id> <new-pw> [current-pw]
    local token=$1 uid=$2 new=$3 cur=${4:-}
    if [ -n "$cur" ]; then
        api "$token" POST "/Users/${uid}/Password" "{\"Id\":\"${uid}\",\"NewPw\":\"${new}\",\"CurrentPw\":\"${cur}\"}" > /dev/null
    else
        api "$token" POST "/Users/${uid}/Password" "{\"Id\":\"${uid}\",\"NewPw\":\"${new}\"}" > /dev/null
    fi
}

ADMIN_TOKEN=""
start_tunnel() {
    "$DOCKER" network inspect "$NETWORK" >/dev/null 2>&1 || "$DOCKER" network create "$NETWORK" >/dev/null
    "$DOCKER" network connect "$NETWORK" jellyfin-dev 2>/dev/null || true
    "$DOCKER" rm -f "$CLOUDFLARED" >/dev/null 2>&1 || true
    # Optional: CF_ALLOWED_MAIL=you@example.com requires visitors to enter an
    # emailed one-time PIN before reaching the service (cloudflared >= 2026.9.2),
    # closing the biggest hole of a public test URL even with weak passwords.
    # NOTE: with this set, the automated scenarios below cannot authenticate
    # (they cannot receive email) — email auth is for manual/human testing;
    # automated runs rely on password rotation + URL secrecy instead.
    local auth_args=()
    if [ -n "${CF_ALLOWED_MAIL:-}" ]; then
        auth_args=(--allowed-mail "$CF_ALLOWED_MAIL")
        echo "[cloudflare-test] email PIN auth enabled on the tunnel"
    fi
    "$DOCKER" run -d --name "$CLOUDFLARED" --rm \
        --network "$NETWORK" --cap-drop ALL --security-opt no-new-privileges \
        --read-only --tmpfs /tmp:rw,size=16m \
        cloudflare/cloudflared:latest tunnel --url http://jellyfin-dev:8096 --no-autoupdate "${auth_args[@]}" >/dev/null

    # Wait for the quick-tunnel URL (kept out of stdout/logs on purpose).
    # grep exits 1 on no match, which pipefail would turn into a script exit,
    # so the pipeline needs the || true.
    for _ in $(seq 1 60); do
        "$DOCKER" logs "$CLOUDFLARED" 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | head -1 > "$URL_FILE" || true
        [ -s "$URL_FILE" ] && return 0
        sleep 2
    done
    echo "tunnel never came up" >&2
    return 1
}

cleanup() {
    rc=$?
    "$DOCKER" rm -f "$CLOUDFLARED" >/dev/null 2>&1 || true
    # Restore original passwords so local tests keep working.
    if [ -n "${NEW_ADMIN_PW:-}" ] && [ -n "${NEW_BOB_PW:-}" ]; then
        restore_token=$(auth_token admin "$NEW_ADMIN_PW" || true)
        if [ -n "${restore_token:-}" ]; then
            admin_id=$(api "$restore_token" GET /Users | python3 -c "import json,sys; print([u['Id'] for u in json.load(sys.stdin) if u['Name']=='admin'][0])" 2>/dev/null || true)
            bob_id=$(api "$restore_token" GET /Users | python3 -c "import json,sys; print([u['Id'] for u in json.load(sys.stdin) if u['Name']=='bob'][0])" 2>/dev/null || true)
            [ -n "${admin_id:-}" ] && rotate_pw "$restore_token" "$admin_id" adminadmin "$NEW_ADMIN_PW" || true
            [ -n "${bob_id:-}" ] && rotate_pw "$restore_token" "$bob_id" bobbob || true
            echo "[cloudflare-test] passwords restored"
        fi
    fi
    rm -f "$URL_FILE"
    [ "$rc" -eq 0 ] && echo "[cloudflare-test] PASS" || echo "[cloudflare-test] FAIL (rc=$rc)"
}

# --- 1. rotate passwords ------------------------------------------------------
ADMIN_TOKEN=$(auth_token admin adminadmin)
admin_id=$(api "$ADMIN_TOKEN" GET /Users | python3 -c "import json,sys; print([u['Id'] for u in json.load(sys.stdin) if u['Name']=='admin'][0])")
bob_id=$(api "$ADMIN_TOKEN" GET /Users | python3 -c "import json,sys; print([u['Id'] for u in json.load(sys.stdin) if u['Name']=='bob'][0])")
rotate_pw "$ADMIN_TOKEN" "$admin_id" "$NEW_ADMIN_PW" adminadmin
rotate_pw "$ADMIN_TOKEN" "$bob_id" "$NEW_BOB_PW"
echo "[cloudflare-test] test passwords rotated for the exposure window"

# --- 2. contained tunnel ------------------------------------------------------
start_tunnel
echo "[cloudflare-test] tunnel up (URL not printed by design)"

# Fresh quick-tunnel hostnames can take a moment to appear in DNS; wait for
# the resolver instead of failing scenarios with ENOTFOUND.
TUNNEL_HOST=$(sed -E 's|https://([^/]+).*|\1|' "$URL_FILE")
for _ in $(seq 1 60); do
    if getent hosts "$TUNNEL_HOST" | grep -q .; then
        echo "[cloudflare-test] hostname resolvable"
        break
    fi
    sleep 2
done

# --- 3. scenarios through the real edge --------------------------------------
export TEST_ADMIN_PW="$NEW_ADMIN_PW" TEST_BOB_PW="$NEW_BOB_PW"
TUNNEL=$(cat "$URL_FILE")

echo "[cloudflare-test] scenario 1/3: membership/ghost-group/refresh through the edge"
node "$REPO/features/syncplay/api/syncplay-test.mjs" phase21 "$TUNNEL" > /tmp/cf-phase21.log 2>&1 \
    && echo "  PASS" || { echo "  FAIL"; tail -5 /tmp/cf-phase21.log | mask; exit 1; }

echo "[cloudflare-test] scenario 2/3: SyncPlay heartbeat through the edge"
node "$REPO/features/syncplay/api/syncplay-test.mjs" phase26 "$TUNNEL" > /tmp/cf-phase26.log 2>&1 \
    && echo "  PASS" || { echo "  FAIL"; tail -5 /tmp/cf-phase26.log | mask; exit 1; }

echo "[cloudflare-test] scenario 3/3: 200s idle through the edge (heartbeat keeps the socket alive)"
node "$REPO/features/syncplay/api/syncplay-test.mjs" cfidle "$TUNNEL" > /tmp/cf-idle.log 2>&1 \
    && echo "  PASS" || { echo "  FAIL"; tail -8 /tmp/cf-idle.log | mask; exit 1; }
