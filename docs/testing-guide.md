# Testing guide

Scenario reference for the whole harness. For setup (hardware, image build,
provisioning) see [getting-started.md](getting-started.md); for the phone
flows [android-testing.md](android-testing.md). All checks are scripts;
nothing requires manual UI steps. Commands assume the repo root; every
script also resolves its own location, so any cwd works.

Users `admin/adminadmin` and `bob/bobbob` are created by
`setup/setup-server.sh`. Server state lives in `jellyfin-data/` inside the
repo (never committed).

## 0. What the suites need

Most checks are generic transport testing against any Jellyfin server, but
the suites that assert UX features need a server+web build containing them:

| Check | Stock v12.4 | Needs the SyncPlay overhaul |
|---|---|---|
| `features/syncplay/api/syncplay-test.mjs` membership/teardown/refresh races | yes | — |
| `features/syncplay/api/syncplay-test.mjs` waiting/heartbeat phases | yes | heartbeat (Phase 2.6) |
| `features/syncplay/transport/` socat + cloudflare runs | yes (heartbeat server-side) | heartbeat |
| `browser/specs/group-lifecycle.spec.js` | partial (named groups exist server-side) | refresh adoption, member list UI |
| `browser/specs/playback.spec.js` | no | explicit confirmations, solo path |
| `browser/specs/stutter.spec.js` | no | waiting surfacing |
| `browser/specs/tab-leadership.spec.js` | no | tab leadership |
| `browser/specs/banner-status.spec.js`, `banner-edge.spec.js` | no | group banner |
| `browser/specs/soak.spec.js` | yes | banner checks within it need it |
| `features/sessions/` (api + browser) | yes | — |
| `features/resume/` (api + browser) | yes | pause-timer fix to assert the invariant |
| `features/authz/api/endpoint-matrix-test.mjs` | yes | admin vs non-admin vs anon status matrix (43 checks) |
| `features/quickconnect/api/quickconnect-test.mjs` | yes | Quick Connect pairing flow (16 checks) |
| chaos campaigns | transport incidents valid | banner/UX incidents need it |

## 1. REST + websocket harness — `features/syncplay/api/syncplay-test.mjs`

**Use-case framing (applies to every SyncPlay suite in this repo):** SyncPlay
is covered as TWO first-class use cases — multi-user watch parties (several
users in one group) AND solo multi-device (ONE user syncing their own
devices, e.g. a web tab plus the phone of the same account, in one group).
The harness makes no distinction: a synthetic session is one Client = one
user+device+socket, and a solo group is just a group whose member sessions
happen to share a userId. Coverage that would break if membership were
keyed by user instead of session is exactly what protects the solo case:
phase22 (session-scoped membership — same user's sessions are independent
members, listed and swept separately), the group-info self-marker checks,
and the tab-leadership/tab-handover specs. New scenarios must not assume a
group has more than one distinct user, nor that one user means one member.

Synthetic sessions (one Client = one user+device+socket). Never re-auth the
same device twice in one scenario: tokens rotate and force-end sessions
(harness caches tokens per device).

```bash
node features/syncplay/api/syncplay-test.mjs phase21      # membership/ghost-group/refresh
node features/syncplay/api/syncplay-test.mjs phase22      # session-scoped membership, members list
node features/syncplay/api/syncplay-test.mjs phase25      # waiting state, named waiting members
node features/syncplay/api/syncplay-test.mjs phase26      # heartbeat presence + interval
node features/syncplay/api/syncplay-test.mjs phase21quiet # restore-quiet branch (needs that image)
node features/syncplay/api/syncplay-test.mjs phase26drop  # used by the socat test; needs the port arg
```

## 2. Browser suite (Playwright) — `features/syncplay/browser/`

```bash
cd features/syncplay/browser
npx playwright test group-lifecycle   # create/join/refresh/leave + banner
npx playwright test playback         # group-vs-solo confirm, pause propagation
npx playwright test stutter          # waiting strip + recovery (DOM 'waiting' event
                                      #   drives the real pipeline; network throttle
                                      #   variant is env-gated, see below)
SOAK_MINUTES=15 npx playwright test soak        # long-run drift check (longvideo)
STUTTER_HEVC=1 npx playwright test stutter -g HEVC   # transcode stress (passed 41s)
STUTTER_NET=1 npx playwright test stutter -g network  # real data-path starvation

The env-gated NET variant routes one member's entire client through
`lib/rate-limit-proxy.mjs` (TCP-paced, live-adjustable rate). Do NOT try to
throttle the video path with CDP: `Network.emulateNetworkConditions` does not
apply to the media stack's range requests in Chromium (verified: the video
element buffers at full speed under a 40 KB/s CDP throttle). CDP throttling
only affects page/API/websocket traffic - which also means the SOAK
campaign's `--throttle-user` starved the command path, never the video.
```

Notes:
- One worker at a time; the pause test occasionally flakes under parallel
  resource contention — rerun standalone.
- The refresh/membership tests exercise the reload race fix
  (`adoptAfterMembership`): the client adopts via REST when the GroupJoined
  broadcast is lost because the websocket is not yet attached.
- `features/syncplay/probes/debug-refresh.mjs` / `debug-stall.mjs`:
  standalone repro scripts used to chase those two bugs; kept because they
  print full client console traces.

## 2b. Sessions + resume — `features/sessions/`, `features/resume/`

```bash
node features/sessions/api/sessions-test.mjs identity   # per-device session
                                                       # identity, token
                                                       # rotation, REST+ws
                                                       # = one session, ws
                                                       # close lifecycle,
                                                       # logout cleanup
cd features/sessions/browser && npx playwright test     # browser login
                                                       # registers a session;
                                                       # drawer sign-out
                                                       # removes it
cd features/resume/browser && npx playwright test        # multi-tab position,
                                                       # near-end quit,
                                                       # abrupt-close window
node features/resume/api/progress-races.mjs             # server persistence
                                                       # races (api level)
```

## 3. Proxy/tunnel — `features/syncplay/transport/`

`socat-drop-test.sh` verifies the websocket heartbeat behind a proxy with a
45 s idle timeout (client → socat → server): heartbeats keep the socket
alive; after the proxy is killed and restarted the client re-opens,
restores membership and receives heartbeats again.

```bash
bash features/syncplay/transport/socat-drop-test.sh   # scenarios A (keepalive) + B (drop/recovery)
```

`cloudflare-test.sh` runs the harness through a REAL Cloudflare edge via a
trycloudflare quick tunnel — no Cloudflare account needed. Security model
(the test machine may sit on your LAN):

- cloudflared runs as a **container** in a dedicated docker network whose
  only peer is the jellyfin container (`--cap-drop ALL`, `--read-only`, no
  published ports). Nothing runs on the host.
- admin/bob passwords are rotated to random values for the exposure window
  and restored on teardown (even on failure).
- The tunnel URL is never printed or logged; failure output is masked.

Scenarios: phase21 (membership/refresh, REST+ws), phase26 (heartbeat),
cfidle (200 s idle: heartbeats every 30 s keep the proxied websocket alive
past Cloudflare's ~100 s idle timeout). The drop/recovery scenario stays on
socat — quick tunnels get a new URL per start, so same-hostname reconnect
needs a named tunnel.

```bash
bash features/syncplay/transport/cloudflare-test.sh
```

## 4. Chaos campaigns — `campaigns/run-campaign.sh`

Long-running, **fail-soft** campaigns: everything appends to one JSONL event
log per campaign; the only fatal condition is the server being unhealthy for
~3 consecutive minutes. This is deliberately different from the fail-fast
suite — the goal is to surface problems that only appear after hours of
sessions, reconnects and tab churn.

```bash
# default personas + 3 web observers
bash campaigns/run-campaign.sh OVERNIGHT 28800 direct

# custom actors, cloudflare mode, phone observer
ACTORS='g1:gremlin,g2:gremlin,f1:flapper,z1:zombie' WEB_USERS='w1,w2' \
  TABS_USER=wt TABS_N=4 MOVIE=longvideo ANDROID=1 \
  bash campaigns/run-campaign.sh CFNIGHT 21600 cloudflare
```

Env vars:

| Var | Default | Meaning |
|---|---|---|
| `ACTORS` | `g1:gremlin,g2:gremlin,f1:flapper,z1:zombie,t1:tabs,l1:lurker` | synthetic personas: gremlin (random seek/pause/item chaos), flapper (connect/disconnect), zombie (leaves sessions dead), tabs (same-login tab churn), lurker (joins, watches, does nothing) |
| `WEB_USERS` | `w1,w2,w3` | real Chromium observers (headful browser clients) |
| `TABS_USER` / `TABS_N` | `wt` / `3` | same-login multi-tab user and tab count |
| `MOVIE` | `longvideo` | `longvideo` \| `testvideo` \| `human` (HEVC) |
| `ANDROID` | `0` | include the phone observer (see android-testing.md) |
| `ANDROID_E2E` | `0` | run the android e2e round trip as a one-shot beat (boots the emulator headless if no device; mutually exclusive with `ANDROID=1`) |
| `THROTTLE_USER` | — | throttle one web user's network (slow-friend) |
| `IMAGE_TAG` | `jellyfin-mybuild:dev` | recorded in the campaign meta |
| `BASE` | `http://localhost:8096` | server base URL |
| `CAMPAIGNS_DIR` | `<repo>/campaigns/runs` | output location override |

Output: `campaigns/runs/<name>-<timestamp>/` — `events.jsonl` (every
event/incident), `meta.txt` (parameters), `summary.txt` (written at the
end), plus per-actor logs. Old run dirs accumulate; bound them with
`bash setup/prune-campaign-runs.sh --dry-run` (keeps the newest 15 runs
and anything modified within 14 days, prunes old screenshots, never
touches a run modified in the last 12 hours). **The directory contains random passwords and,
in cloudflare mode, the tunnel URL — commit only `summary.txt` and
`meta.txt`, never `creds.json` or `tunnel-url`.** The campaign dirs are
gitignored.

Conventions that keep campaigns useful:
- A campaign is identified by its meta, not its name; record image tag and
  repo state before starting.
- Triage order when reading `events.jsonl`: incidents by kind, then by
  actor, then by wall-clock cluster (many "unrelated" incidents are one
  server event).
- Never edit a `.sh` script while a campaign is running — bash reads
  scripts incrementally and a mid-run edit corrupts the running instance.

## 5. Android — `clients/android/` + `features/syncplay/campaigns/`

See [android-testing.md](android-testing.md) for the full setup: emulator
boot, app build, the UI driver, the WebView CDP drivers (`webview.mjs`,
`wsdebug.mjs`), the custom-headers smoke test and the campaign phone
observer.

Quick round trip (self-contained - boots the emulator headless if no
device is attached, configures the app's server, signs in, plays and
stops):

```bash
source clients/android/env.sh
node clients/android/e2e-roundtrip.mjs     # PASS:/FAIL: lines, exit code
```

Web-observer campaigns also record `savedPosS` per sample and raise a
`resume-regressed` incident when a user's saved resume position jumps
backward (>12 s) without a matching group seek - the stale-position
overwrite bug class, now campaign-detectable.
