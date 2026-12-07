#!/bin/bash
# Run the dev/test server container from a given image tag.
# Usage: bash setup/run-server.sh <image-tag>
#
# Server state lives in jellyfin-data/ inside this repository (config,
# cache, media; gitignored). Override the location with DATA_DIR. The
# directory is created on first run.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
DATA="${DATA_DIR:-$REPO/jellyfin-data}"
mkdir -p "$DATA/config" "$DATA/cache" "$DATA/media"

docker rm -f jellyfin-dev >/dev/null 2>&1 || true
docker run -d --name jellyfin-dev --rm \
  -p 8096:8096 \
  -v "$DATA/config:/config" \
  -v "$DATA/cache:/cache" \
  -v "$DATA/media:/media:ro" \
  "$1" >/dev/null
echo "server starting..."
for i in $(seq 1 30); do
  if curl -s -o /dev/null http://localhost:8096/health; then echo "healthy"; exit 0; fi
  sleep 2
done
echo "server did not become healthy" >&2
exit 1
