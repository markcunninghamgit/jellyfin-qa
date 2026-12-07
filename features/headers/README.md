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
  -> https://jellyfin.test:8443   edge (Caddy): TLS, header enforcement on
                                  EVERY route, 302->HTML login / 403 rejects
  -> frps (edge net)  <- outbound tunnel -  frpc (edge+origin nets)
  -> jellyfin (origin net, NO published ports)
  -> dummy (origin net, second app: https://other.test, its own token pair)
```

```bash
bash setup/headers-double/up.sh        # idempotent: topology + origin provisioning
                                      # + CA export + /etc/hosts + smoke checks
bash setup/headers-double/down.sh     # not yet - use: docker compose down
```

Requirements: `docker compose` (v2), and `setup/media-setup.sh` must have run
once (the origin is seeded with the shared `longvideo.mp4`).

## The spec

```bash
node features/headers/api/double-test.mjs
```

One run, ~2 minutes, 37 checks. The spec models the app's contract: every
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
| 6-7  | long-lived ws with keepalives; boundary-killed connection drops and the reconnect contract holds |
| 8    | tunnel down -> 502 (never a silent success); tunnel up -> recovery |
| 9    | streaming/range + seek through the double, with throughput and latency measurements |
| 10   | token scoping: jellyfin's pair is useless against other.test and vice versa |
| 11-12 | two independent auth layers: jellyfin 401 with valid boundary; edge 302 with valid jellyfin creds |
| 13   | 403 rejection variant (non-Access proxies) |
| 14   | persistence across origin/edge restarts |
| 15   | TLS canary: untrusted CA is a distinct failure |

Known modeling gap: Caddy's idle timeout does not fire on hijacked (websocket)
streams, so Cloudflare's ~100s idle disconnect cannot be reproduced with this
edge (rows 6-7 use a deterministic forced drop instead). Full idle-drop
semantics need the Envoy edge - see BACKLOG.md.

The app-level halves (the android UI for editing header pairs, the
interceptors attaching them on every transport in a real app build) live with
the android tooling; this area pins down the boundary contract they must
satisfy.
