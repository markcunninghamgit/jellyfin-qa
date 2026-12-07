#!/bin/bash
# Test media setup. Idempotent.
# - TheHumanEquationFinal.mov must already be in jellyfin-data/media/ (HEVC
#   1080p, forces a transcode for most web clients - the stutter case).
# - Generates a long H.264 1080p file that direct-plays (soak tests).
# - Triggers a library scan and waits until both items are indexed.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
DOCKER="${DOCKER:-docker}"
BASE=${BASE:-http://localhost:8096}
DATA="${DATA_DIR:-$REPO/jellyfin-data}"
MEDIA_DIR="$DATA/media"
LONG_FILE="$MEDIA_DIR/longvideo.mp4"

# 1. Long synthetic video (1 hour, 1080p H.264+AAC, direct-plays everywhere).
if [ ! -f "$LONG_FILE" ]; then
  echo "generating 1h synthetic video (this takes a few minutes)..."
  $DOCKER exec jellyfin-dev /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=duration=3600:size=1920x1080:rate=24" \
    -f lavfi -i "sine=frequency=440:duration=3600" \
    -c:v libx264 -preset ultrafast -crf 28 -c:a aac -b:a 128k -shortest /config/longvideo.mp4
  # the file is owned by the container user; fall back to sudo if mv fails
  mv "$DATA/config/longvideo.mp4" "$LONG_FILE" 2>/dev/null \
    || sudo mv "$DATA/config/longvideo.mp4" "$LONG_FILE"
fi

ls -la "$MEDIA_DIR"

# 2. Auth and rescan.
TOKEN=$(curl -s -X POST "$BASE/Users/AuthenticateByName" \
  -H 'Authorization: MediaBrowser Client="SyncPlayTest", Device="setup", DeviceId="setup-device", Version="1.0.0"' \
  -H 'Content-Type: application/json' \
  -d '{"Username":"admin","Pw":"adminadmin"}' | jq -r .AccessToken)
AUTH="Authorization: MediaBrowser Token=\"$TOKEN\", Client=\"SyncPlayTest\", Device=\"setup\", DeviceId=\"setup-device\", Version=\"1.0.0\""

curl -s -X POST "$BASE/Library/Refresh" -H "$AUTH" >/dev/null
echo "library scan triggered"

# 3. Wait for both movies.
for i in $(seq 1 60); do
  COUNT=$(curl -s "$BASE/Items?recursive=true&includeItemTypes=Movie&limit=10" -H "$AUTH" | jq -r '.TotalRecordCount')
  if [ "$COUNT" != "0" ] && [ -n "$COUNT" ] && [ "$COUNT" -ge 2 ]; then
    echo "media indexed: $COUNT item(s)"
    curl -s "$BASE/Items?recursive=true&includeItemTypes=Movie&limit=10" -H "$AUTH" \
      | jq -r '.Items[] | "\(.Id) \(.Name)"'
    exit 0
  fi
  sleep 2
done
echo "not all media indexed (count=$COUNT)" >&2
exit 1
