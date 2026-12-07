#!/bin/bash
# Build a combined Jellyfin server+web Docker image from source, using the
# official packaging Dockerfile (jellyfin/jellyfin-packaging docker/Dockerfile,
# which expects a build context containing jellyfin-server/ and jellyfin-web/).
#
# Usage:
#   bash setup/build-server-image.sh <image-tag> [--clone]
#
# Source checkouts (override via env; defaults live under sources/ inside
# this repository, gitignored):
#   SERVER_DIR     jellyfin/jellyfin            @ SERVER_TAG    (default sources/jellyfin)
#   WEB_DIR        jellyfin/jellyfin-web        @ WEB_TAG       (default sources/jellyfin-web)
#   PACKAGING_DIR  jellyfin/jellyfin-packaging @ PACKAGING_TAG (default sources/jellyfin-packaging)
#
# Pinned versions (the v12.4 stable line; the line the harness was built on):
#   SERVER_TAG=v12.4  WEB_TAG=v12.4  PACKAGING_TAG=v12.4-202610261649
#
# --clone: shallow-clone any missing checkout from the upstream repos at the
# pinned tag. Without it, a missing checkout is an error.
#
# To build from your own forks/branches instead, just point the *_DIR env vars
# at checkouts of those branches (e.g. a SyncPlay feature branch); nothing else
# changes.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
DOCKER="${DOCKER:-docker}"

SERVER_TAG=${SERVER_TAG:-v12.4}
WEB_TAG=${WEB_TAG:-v12.4}
PACKAGING_TAG=${PACKAGING_TAG:-v12.4-202610261649}

SERVER_DIR=${SERVER_DIR:-$REPO/sources/jellyfin}
WEB_DIR=${WEB_DIR:-$REPO/sources/jellyfin-web}
PACKAGING_DIR=${PACKAGING_DIR:-$REPO/sources/jellyfin-packaging}

TAG=${1:?image tag}
[ "${2:-}" = "--clone" ] && CLONE=1 || CLONE=0

clone_at() { # $1 = dir, $2 = url, $3 = tag
  if [ ! -d "$1" ]; then
    if [ "$CLONE" != "1" ]; then
      echo "missing checkout: $1 (re-run with --clone, or set the *_DIR env)" >&2
      exit 1
    fi
    echo "cloning $2 @ $3 ..."
    git clone --branch "$3" --depth 1 "$2" "$1"
  fi
}

clone_at "$SERVER_DIR"    https://github.com/jellyfin/jellyfin.git           "$SERVER_TAG"
clone_at "$WEB_DIR"       https://github.com/jellyfin/jellyfin-web.git       "$WEB_TAG"
clone_at "$PACKAGING_DIR" https://github.com/jellyfin/jellyfin-packaging.git "$PACKAGING_TAG"

CONTEXT="$REPO/docker-build-context"
mkdir -p "$CONTEXT/jellyfin-server" "$CONTEXT/jellyfin-web"
EXCLUDES=(--exclude .git --exclude node_modules --exclude dist --exclude bin --exclude obj)
rsync -a --delete "${EXCLUDES[@]}" "$SERVER_DIR/" "$CONTEXT/jellyfin-server/"
rsync -a --delete "${EXCLUDES[@]}" "$WEB_DIR/"    "$CONTEXT/jellyfin-web/"

echo "building image $TAG (BuildKit; takes 20-60 min on 8+ cores)..."
DOCKER_BUILDKIT=1 $DOCKER build \
  --build-arg PACKAGE_ARCH=amd64 \
  --build-arg DOTNET_ARCH=x64 \
  --build-arg IMAGE_ARCH=amd64 \
  --build-arg TARGET_ARCH=amd64 \
  --build-arg JELLYFIN_VERSION=12.4 \
  --build-arg DOTNET_VERSION=10.0 \
  --build-arg NODEJS_VERSION=24 \
  -f "$PACKAGING_DIR/docker/Dockerfile" \
  -t "$TAG" "$CONTEXT/"

echo "done: $TAG"
