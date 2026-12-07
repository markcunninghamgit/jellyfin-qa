# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

1. **resume: abrupt-close position window.** Kill a tab mid-play without a
   stop event; assert the saved position is within one progress interval
   (~10 s) of the last seek. Guards the pause-timer fix's reporting path.
2. **sessions: feature area.** Feature extraction of the generic browser
   helpers (login, playMovie, videoPosition) from features/syncplay/browser/
   into lib/ or a shared location — features/resume already imports across
   feature dirs, which breaks the layering rule. Then a sessions feature area:
   auth, session listing per device, logout cleanup, per-user device identity
   (pairs with server P2 + android P4).
3. **server-restart drill as a script.** The manual procedure from the daytime
   campaign (note groups, docker restart, wait for health, assert clients
   recover: REST rejoin vs stuck) as setup/restart-drill.sh + assertions.
4. **stutter env-gated variants: run once against the current image.**
   STUTTER_HEVC=1 (transcode stress with TheHumanEquationFinal) and
   STUTTER_NET=1 (real 40KB/s throttle) have never run against the image with
   the resume fix + StyleCop reorder. Run, triage, record verdicts in
   docs/testing-guide.md.
5. **campaign observer: position-drift sampling.** Extend
   features/syncplay/campaigns/browser-observer.mjs to sample each observer's
   saved resume position (REST /Users/{id}/Items/{id}) over time and flag
   regressions beyond one progress interval — turns the multi-tab position
   bug class into a campaign-detectable incident.
6. **android: general app e2e.** The drivers exist (clients/android/) but only
   feature-specific smokes use them. Add a login -> browse -> play -> stop
   round trip spec runnable headless against the emulator, wired into a
   `ANDROID=1` campaign beat.

## Done

- resume: browser spec for quitting near the end (near-end-quit.spec.js) -
  96% report marks watched + clears position; abrupt close cannot resurrect
  a stale position; fresh session sees the watched state. 31s, passing.

- features/resume: api probe (progress-races) + multi-tab browser spec; the
  pause-timer fix verified end to end (see SESSION.md).
