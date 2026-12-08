# SyncPlay test area

Protocol and UI coverage for Jellyfin SyncPlay groups, at every layer:
synthetic REST+websocket scenarios (`api/`), Playwright browser suites
(`browser/`), proxy/tunnel runs (`transport/`), long chaos campaigns
(`campaigns/`), and one-off repro scripts (`probes/`). The feature-specific
protocol client lives in `lib/client.mjs`. See
[docs/testing-guide.md](../../docs/testing-guide.md) for the full scenario
catalog and env vars; [docs/android-testing.md](../../docs/android-testing.md)
for the phone/WebView flows.

## Supported use cases (coverage framing)

SyncPlay is tested as TWO first-class use cases — coverage must not regress
either:

1. **Multi-user watch parties** — several *different users*, each on their
   own device, in one group with shared controls and auto-pause.
2. **Solo multi-device** — ONE user syncing playback across their OWN
   devices: e.g. a web tab plus the phone of the same account, joined into
   one group, playing in lockstep under one set of controls. Nobody else
   is in the group.

The suites treat both identically: membership is per **session**, so a solo
group is simply a group whose member sessions share a userId. The behaviors
the solo case depends on — and which the suites assert — are:

- The same user's two sessions are two independent members: they report
  Ready separately, buffer separately, and are swept/removed separately
  (`api/` phase22, `browser/` group-lifecycle specs).
- A member listing must be per session (`user@device` with a self marker),
  so a solo group shows the same username twice and the requesting session
  can still find its own entry (phase22, banner specs).
- Waiting/member naming must disambiguate same-user devices (phase25,
  stutter specs).
- Nothing may assume a group has more than one distinct user, nor that one
  user means one member. A scenario that only passes with two different
  users does not cover SyncPlay.
