# Getting started

Everything runs on a single Linux machine (the reference environment is
Ubuntu 26.04) from one clone of this repository. Nothing needs a second
host, a domain or any Cloudflare account. Server state, test media,
campaign output and build scratch space are all created inside the
checkout and gitignored.

## 1. Hardware sizing

Measured on the reference machine (18 vCPU / 62 GB RAM VM):

| Configuration | CPU | RAM | Free disk | Notes |
|---|---|---|---|---|
| Browser suite only | 4 cores | 8 GB | 10 GB | ~15 min for the fail-fast specs |
| + chaos campaigns (no Android) | 8 cores | 16 GB | 20 GB | server transcodes + several Chromium clients |
| + Android emulator flows | 12 cores | 24 GB | 30 GB | emulator needs KVM; use `angle_indirect` GPU mode |
| Comfortable (everything at once) | 16+ cores | 32+ GB | 50+ GB | several campaigns + emulator + image rebuilds in parallel |

Disk breakdown of a full setup: ~5 GB source checkouts, ~10 GB Docker
context + image, ~1 GB test media (the generated 1h 1080p file is ~600 MB;
HEVC feature files vary), several GB of transcode segments under
`jellyfin-data/cache` while HEVC content plays. 50 GB free is a safe
target.

KVM is strongly recommended for the emulator: without it the system image
refuses to start or crawls. Check with `ls /dev/kvm`.

## 2. Prerequisites

- **Docker with BuildKit** (the image build script exports `DOCKER_BUILDKIT=1`;
  the container runtime just needs to be recent). Your user must be able to
  run `docker` (docker group) or set `DOCKER='sudo docker'` for every script.
- **Node 24+** (npm >= 11 is required by the jellyfin-web v12.4 build; the
  harness itself is happy with any modern Node).
- `git`, `curl`, `jq`, `rsync`.
- Optional, Android flows: **JDK 21**, Android SDK (see
  [android-testing.md](android-testing.md)).
- Optional, image builds: ~10 GB of Docker cache headroom and 20–60 minutes.

```bash
sudo apt-get install -y git curl jq rsync docker.io   # or your equivalents
sudo usermod -aG docker "$USER"                       # re-login afterwards
```

## 3. Clone and install

```bash
git clone https://github.com/markcunninghamgit/jellyfin-qa.git
cd jellyfin-qa
npm install                        # ws + @playwright/test
npx playwright install chromium
```

All scripts resolve their own location, so any cwd works, but the commands
below assume the repo root.

## 4. Get a server image

Three options, pick one:

**a) Build from upstream sources** (the reproducible path; also the one to
use when testing a patch series — point the env vars at your checkouts of
the feature branches):

```bash
bash setup/build-server-image.sh jellyfin-qa:dev --clone
# clones jellyfin/jellyfin @ v12.4, jellyfin-web @ v12.4,
# jellyfin-packaging @ v12.4-202610261649 into sources/, then builds.
# Override checkouts with SERVER_DIR=, WEB_DIR=, PACKAGING_DIR=.
```

**b) Use an existing image** — any Jellyfin image you already have works for
most checks. Suites that assert unreleased UX work need a build containing
it; see the compatibility table in [testing-guide.md](testing-guide.md).

**c) Build the stock baseline once, then rebuild only when a branch
changes.** The build script is idempotent; the rsync step is what makes
rebuilds cheap when only one repo changed.

## 5. Run and provision

```bash
bash setup/run-server.sh jellyfin-qa:dev   # container "jellyfin-dev", port 8096
bash setup/setup-server.sh                # startup wizard + users + library path
bash setup/media-setup.sh                 # test media (below)
```

- `run-server.sh` starts the container with `jellyfin-data/` inside the repo
  as `/config`, `/cache` and `/media` (read-only). Override the location
  with `DATA_DIR`. Wipe that directory to start from a clean server.
- `setup-server.sh` completes the startup wizard, seeds `admin` (password
  `adminadmin`) and `bob` (password `bobbob`), and points the library at
  `/media`. Idempotent.
- `media-setup.sh` generates **longvideo** — a 1-hour 1920x1080 H.264+AAC
  file that direct-plays everywhere (soak tests) — inside the container with
  the bundled ffmpeg, then triggers a library scan.
- The **stutter case** needs a file that forces a transcode for web clients
  (HEVC is the usual one). Drop your own into `jellyfin-data/media/` and
  re-run `media-setup.sh`; the specs reference items by name, so name it
  `TheHumanEquationFinal.mov` or edit the spec env.

Nothing is expected to survive a server restart by design (groups are
in-memory), which the harness also asserts.

## 6. First run

```bash
cd features/syncplay/browser && npx playwright test group-lifecycle   # ~1 min, 4 specs
node features/syncplay/api/syncplay-test.mjs phase21                  # synthetic membership race
bash features/syncplay/transport/socat-drop-test.sh                  # heartbeat vs 45s proxy idle timeout
```

If those three pass, the environment is good. Continue with the full
scenario list in [testing-guide.md](testing-guide.md); for the phone flows
see [android-testing.md](android-testing.md).

## Troubleshooting

- **`server did not become healthy`** — check `docker logs jellyfin-dev`;
  first boot takes ~30 s. The run script waits 60 s.
- **Specs can't log in** — the seeded users come from `setup-server.sh`; if
  you wiped `jellyfin-data/` without re-running it, there is no admin.
- **Emulator won't start** — `/dev/kvm` missing or busy; and use
  `-gpu angle_indirect` (swiftshader segfaults during video playback).
- **Websocket tests flap behind a proxy** — that's the point of the socat
  scenario; make sure nothing else holds port 8096 or the socat port.
