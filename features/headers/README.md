# Custom server headers behind an authenticating boundary

Tests Jellyfin clients that must send per-server custom HTTP headers (e.g.
`CF-Access-Client-Id`/`CF-Access-Client-Secret` service tokens for Cloudflare
Access, or a raw shared-secret header for any header-checking reverse proxy)
to reach the server at all. Modeled on the android custom-headers feature,
but the contract is client-agnostic.

## The headers-double

`setup/headers-double/` brings up a fully local double of the production
topology - no Cloudflare account, no internet dependency:

```
client (node specs, later the emulator)
  -> https://jellyfin.test:8443   edge: Caddy (default) or Envoy - TLS,
                                  header enforcement on EVERY route,
                                  302->HTML login / 403 rejects
  -> frps (edge net)  <- outbound tunnel -  frpc (edge+origin nets)
  -> jellyfin (origin net, NO published ports)
  -> dummy (origin net, second app: https://other.test, its own token pair)
```

The edge has two interchangeable implementations (env knob `EDGE_IMPL`,
default `caddy`):

- **caddy** - the lightweight fallback. It self-signs its TLS CA
  (`tls internal`) and serves login.test from a mounted file. It also
  models Cloudflare Access's cookie flow: a request with a valid
  service-token pair is answered with `Set-Cookie: CF_Authorization=<jwt>`,
  and a valid `CF_Authorization` cookie alone is accepted on every route
  (real Access is cookie-first for browser-like clients - the android app's
  WebView depends on exactly this bridge; see `android/`).
- **envoy** - full-fidelity mode. `EDGE_IMPL=envoy` runs the envoy edge
  (`edge-envoy`), whose `stream_idle_timeout` FIRES on hijacked (websocket)
  streams too - so Cloudflare's ~100s idle disconnect on proxied websockets
  is actually modeled (rows 6-7 at their original intent). Envoy does not
  self-sign: `gen-certs.sh` generates a CA + cert into gitignored `certs/`
  and writes the CA to `ca/root.crt`, so the spec's `NODE_EXTRA_CA_CERTS`
  flow is identical for both edges. Envoy routes login.test to the
  mock-login nginx container.

Only one edge at a time runs/publishes 8443 (compose profiles); `up.sh`
stops the other one when you switch `EDGE_IMPL`. Both edges expose the same
env knobs: `EDGE_ID_VALUE`/`EDGE_SECRET_VALUE` (the required service-token
pair), `OTHER_*` for the dummy app, `EDGE_HEADER_ID`/`EDGE_HEADER_SECRET`
(raw-header mode), `REJECT_SNIPPET` (`reject302`|`reject403`|`reject401`),
`EDGE_IDLE_TIMEOUT` (default 100s).

```bash
bash setup/headers-double/up.sh                       # EDGE_IMPL=caddy
EDGE_IMPL=envoy bash setup/headers-double/up.sh       # envoy edge
bash setup/headers-double/down.sh                     # not yet - use: docker compose down
```

Requirements: `docker compose` (v2), and `setup/media-setup.sh` must have run
once (the origin is seeded with the shared `longvideo.mp4`).

## The spec

```bash
EDGE_IMPL=caddy node features/headers/api/double-test.mjs    # default
EDGE_IMPL=envoy  node features/headers/api/double-test.mjs
```

One run, ~2 minutes (envoy: ~2.5 min - the idle-drop rows wait through the
shortened timeout). EDGE_IMPL must match the edge `up.sh` started - the spec
refuses to run against the other edge. It models the app's contract: every
transport (REST, auth, images, the `/socket` websocket, media range requests)
carries the boundary headers; the edge enforces them on every route, so a
transport that would miss the interceptor fails as a 302/403 instead of the
expected response. It also reconfigures the edge between sections (raw header
names, 403 rejection mode) via compose env, exercises the tunnel down/up and
restart-recovery paths, and reports streaming throughput and API latency
through the double.

Matrix (from the QA design notes, adapted):

| rows | scenario |
|------|----------|
| 1-3  | no headers / wrong values / wrong names -> 302 to the HTML login page (or 403 in generic-proxy mode); never parsed as an API response |
| 4-5  | correct headers: login, browse, and headers verified on every transport incl. the websocket upgrade and media ranges |
| 6-7  | EDGE_IMPL=envoy: a REAL idle drop - with EDGE_IDLE_TIMEOUT=15s an idle ws is dropped by the edge within ~2x the timeout, keepalive traffic every 5s survives well past it (Cloudflare's ~100s idle disconnect, compressed). EDGE_IMPL=caddy: keepalive health + a deterministic forced drop (its idle timeout never fires on hijacked streams), and the reconnect contract |
| 8    | tunnel down -> 502 (caddy) / 503 (envoy), never a silent success; tunnel up -> recovery |
| 9    | streaming/range + seek through the double, with throughput and latency measurements |
| 10   | token scoping: jellyfin's pair is useless against other.test and vice versa |
| 11-12 | two independent auth layers: jellyfin 401 with valid boundary; edge 302 with valid jellyfin creds |
| 13   | 403 rejection variant (non-Access proxies) |
| 14   | persistence across origin/edge restarts |
| 15   | TLS canary: untrusted CA is a distinct failure |

The idle-drop modeling gap is CLOSED under envoy: envoy's
`stream_idle_timeout` on the HTTP connection manager applies to upgraded
streams (verified: an idle ws is dropped ~1s after a 15s timeout, while a ws
with keepalives survives indefinitely). Caddy remains the lightweight
fallback and keeps the deterministic forced-drop variant for rows 6-7.

The app-level halves (the android UI for editing header pairs, the
interceptors attaching them on every transport in a real app build) live with
the android tooling; this area pins down the boundary contract they must
satisfy. The REAL-app half is now covered too:
[`android/e2e-double.mjs`](android/) drives the actual debug APK (editor,
cookie bridge, WebView, native media3 playback) through this double on the
emulator - see [android/README.md](android/README.md).
