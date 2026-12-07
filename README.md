<h1 align="center">Jellyfin QA</h1>

<h3 align="center">Local-first QA framework for Jellyfin: fail-fast browser suites, synthetic REST/websocket clients, multi-hour chaos campaigns and Android emulator drivers.</h3>

---

This is a test harness for [Jellyfin](https://github.com/jellyfin/jellyfin)
and its clients — [jellyfin-web](https://github.com/jellyfin/jellyfin-web)
and [jellyfin-android](https://github.com/jellyfin/jellyfin-android). It
wraps a real Jellyfin server in scripted, re-runnable checks at every
layer: REST and websocket protocol behavior, real-browser UI suites,
hours-long chaos campaigns with synthetic users and live observers, and
real-device (emulator) flows.

It is deliberately **run locally**: the campaigns need Docker, optional
Cloudflare quick-tunnels and an Android emulator, and run for hours. There
is no CI wiring and none is planned; a scenario that requires manual UI
steps does not belong in this repo.

## Layout

The framework layers by concern. Each Jellyfin feature area under test gets
a directory under `features/` with the same internal shape, so a new area
slots in without touching the framework layers:

```
jellyfin-qa/
├── setup/                     environment bring-up: image build, container, users, media
├── lib/                       generic Jellyfin REST/session client helpers
├── campaigns/                 long-run campaign orchestrator + user provisioning
├── clients/android/           Android emulator tooling: env, UI driver, WebView drivers, smoke tests, Maestro UI flows
├── features/
│   └── <feature>/
│       ├── lib/               feature-specific protocol client(s)
│       ├── api/               synthetic REST+websocket scenario runner
│       ├── browser/           Playwright suite: config, helpers, specs/
│       ├── probes/            one-off debug/repro scripts
│       ├── transport/         proxy-drop and real-Cloudflare-edge runs
│       └── campaigns/         campaign payloads: personas, observers
└── docs/                      getting-started, testing guide, android guide
```

Everything is scripted and re-runnable. The repo is self-contained: server
state (`jellyfin-data/`), campaign output (`campaigns/runs/`), the image
build context and any source checkouts (`sources/`) all live inside the
checkout,
gitignored, and can be relocated with `DATA_DIR` / `CAMPAIGNS_DIR` /
`*_DIR` env overrides. Findings from real runs live in the campaign
`summary.txt` files (see `docs/testing-guide.md` for what to commit and what
never to commit).

## Quick start

```bash
# 1. build the image from upstream sources (20-60 min) — or use any
#    jellyfin image you already have and skip to 2.
bash setup/build-server-image.sh jellyfin-qa:dev --clone

# 2. run the container, provision users + media
bash setup/run-server.sh jellyfin-qa:dev
bash setup/setup-server.sh        # admin/adminadmin + bob/bobbob, wizard, library
bash setup/media-setup.sh         # generates a 1h direct-play test video

# 3. install the harness (first time)
npm install && npx playwright install chromium

# 4. run a fail-fast browser suite or a chaos campaign
#    (see docs/testing-guide.md for the full scenario catalog)
cd features/syncplay/browser && npx playwright test group-lifecycle
bash campaigns/run-campaign.sh OVERNIGHT 28800 direct
```

Prerequisites, resource sizing, per-suite requirements and the campaign
conventions are covered in the docs:

- **[docs/getting-started.md](docs/getting-started.md)** — from a bare machine to a running suite (hardware, clones, image build, media, first run)
- **[docs/testing-guide.md](docs/testing-guide.md)** — every scenario, env vars, known flakes, campaign output conventions
- **[docs/android-testing.md](docs/android-testing.md)** — emulator, app build, WebView CDP drivers, phone observer

## Compatibility

The harness is pinned to the **v12.4** release line. Most checks run
against any Jellyfin 12.4 server; suites that assert unreleased UX work
require a build containing it. `docs/testing-guide.md` marks which is
which, per suite.

## Contributing

Keep every check scripted and re-runnable; keep secrets out of the repo
(campaign output dirs contain random passwords and tunnel URLs — commit
only `summary.txt` and `meta.txt`); document resource costs and known
flakes instead of deleting flaky scenarios. New feature areas go under
`features/<name>/` with the same internal layout.

## License

GPL-2.0 — see [LICENSE](LICENSE).
