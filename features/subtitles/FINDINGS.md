# Subtitle triage — findings (v12.4-era, syncplay-fork)

Three user-reported subtitle issues triaged at the API level against the live
server (`testvideo` only) with code evidence from
`jellyfin-contrib` (server) and `jellyfin-web-contrib` (web).
Reproduce everything with:

```bash
node features/subtitles/api/subtitle-lifecycle-test.mjs
node features/subtitles/api/subtitle-permissions-test.mjs
node features/subtitles/api/stream-index-stability-test.mjs
```

Both passed green on 2026-02-14 (see git log). The Movies library mounts
read-only in this container, so both specs flip `SaveSubtitlesWithMedia` off
for their run and restore it (see `lib/subtitle-helpers.mjs`).

---

## Issue 1 — subtitle download: no status UI, list never refreshes

### Verdict: MISSING FEATURE (server push + download-status surface) + BUG (web shows a "queued" toast that is false, and never refreshes the list)

**The download is not queued — there is no queue.**
`SubtitleController.DownloadRemoteSubtitles` (server
`Jellyfin.Api/Controllers/SubtitleController.cs:144-176`) awaits
`ISubtitleManager.DownloadSubtitles` synchronously and then queues a
high-priority metadata refresh. `SubtitleManager.DownloadSubtitles`
(`MediaBrowser.Providers/Subtitles/SubtitleManager.cs:131-174`) fetches and
saves the file inside the request. The web's toast copy
`MessageDownloadQueued` = "Download queued." (`src/strings/en-us.json:1222`,
shown by `src/components/subtitleeditor/subtitleeditor.js:29-42`) describes a
queue that does not exist on the server.

**Worse: the server reports success even when the download FAILS.**
`SubtitleController.cs:161-168` catches every exception from
`DownloadSubtitles`, logs it, and still returns `204 NoContent`. Verified
live: an admin POSTing an invalid subtitle id gets `204`. Consequence on this
server (and any docker install with a read-only media mount): the v12.4
default `LibraryOptions.SaveSubtitlesWithMedia = true`
(`MediaBrowser.Model/Configuration/LibraryOptions.cs:30`) makes
`TrySaveSubtitle` write next to the video (`SubtitleManager.cs:195-249`);
on a read-only mount every remote download fails with "Read-only file
system" in the server log while the client sees `204` + "Download queued."
and the subtitle never appears. That is exactly the reported symptom:
download "completes", nothing shows, manual refresh shows nothing (there is
nothing to show).

**No server push of any kind exists for subtitle changes.**
`SessionMessageType` (`MediaBrowser.Model/Session/SessionMessageType.cs`)
has no subtitle-related message type. Upload/delete/download only trigger a
metadata refresh; the generic `LibraryChanged` is the sole message that can
name the item and it is batched on `LibraryUpdateDuration` — default **30
minutes** (`MediaBrowser.Model/Configuration/ServerConfiguration.cs:178`,
batching in `Emby.Server.Implementations/EntryPoints/LibraryChangedNotifier.cs:193-210`).
The subtitle-lifecycle spec ran a websocket session through
upload → list → stream fetch → duplicate upload → delete and received **zero**
messages naming the item (only ForceKeepAlive/KeepAlive). The one event the
server does emit, `SubtitleDownloadFailure` (`ISubtitleManager.cs:17`), is
consumed only by an activity-log logger
(`Jellyfin.Server.Implementations/Events/Consumers/Library/SubtitleDownloadFailureLogger.cs`)
— nothing reaches sessions.

**The web does not refresh the open subtitle list on download.**
`downloadRemoteSubtitles` (`subtitleeditor.js:29-42`) sets `hasChanges = true`
and resolves the dialog promise on close — it never calls `reload()`. Only
`deleteLocalSubtitle` (`subtitleeditor.js:47-75`) reloads. There is also no
download-log/status surface anywhere in the web client.

### What a fix entails
- Server: emit a session message on subtitle downloaded/uploaded/deleted —
  proposal: `SessionMessageType.SubtitleChanged` (or a general
  `ItemRefreshed` push) with `{ ItemId, MediaSourceId, StreamIndex, Action }`,
  sent from `SubtitleManager` (it has no `ISessionManager` today — the event
  consumer pattern used for the activity log is the natural insertion point),
  plus returning an error status (not `204`) when `DownloadSubtitles` throws
  (`SubtitleController.cs:161-168`).
- Web: subscribe in the subtitle editor and `reload()` on the message;
  add a lightweight download status row (spinner → check/error) per search
  result; rename the toast copy ("queued" → "downloading"/"downloaded" /
  error text). Optional "new" highlight: tag streams whose appearance
  postdates the dialog-open timestamp.

---

## Issue 2 — non-admin sees "English - SUBRIP" menu entries that do nothing

### Verdict: BY-DESIGN authz (server is consistent) + BUG (web swallows every failure silently; track menus list stale/phantom streams with no gating or error)

**The server-side authorization matrix (verified live, exact statuses):**

| Endpoint | admin | bob (flag off) | bob, `EnableSubtitleManagement=true` |
|---|---|---|---|
| GET `/Items/{id}/RemoteSearch/Subtitles/{lang}` (search) | 200 `[]`* | **403** | 200 `[]`* |
| POST `/Items/{id}/RemoteSearch/Subtitles/{subId}` (download) | 204 (even on failure) | **403** | 204 (even on failure) |
| GET `/Providers/Subtitles/Subtitles/{subId}` (remote file) | 200/500** | **403** | 500** |
| POST `/Videos/{id}/Subtitles` (upload) | 204 | **403** | 204 |
| DELETE `/Videos/{id}/Subtitles/{index}` | 204 | **403** | **403** (still admin-only) |
| GET `/Videos/{id}/{msid}/Subtitles/{idx}/Stream.srt` | 200 | 200 | 200 |

\* no subtitle provider plugins are installed on this server, so search
legitimately returns `[]`; the authz verdict is what matters.
\*\* unknown provider id → `GetProvider` throws (`SubtitleManager.cs:167`)
→ 500.

Gates: search/download/upload use `[Authorize(Policy = Policies.SubtitleManagement)]`
(`SubtitleController.cs:119,145,420`), mapped to
`UserPermissionRequirement(PermissionKind.EnableSubtitleManagement)`
(`Jellyfin.Server/Extensions/ApiServiceCollectionExtensions.cs:84`;
`PermissionKind.EnableSubtitleManagement = 22`), default **false**
(`MediaBrowser.Model/Users/UserPolicy.cs:20,94`). Delete uses
`Policies.RequiresElevation` (`SubtitleController.cs:92`) and stays 403 even
with the flag on — deletion is admin-only by design. The permissions spec
flips bob's flag, proves both directions, and flips it back.

**Where the "English - SUBRIP" entries come from.** The title is
server-generated for external subtitle streams: the spec verified a freshly
uploaded English SRT surfaces as `DisplayTitle: "English - SUBRIP -
External"` (`subrip` codec, `eng` language, external). Two such entries on
one item means two external English SRT files — and the server *creates*
those duplicates on its own: re-downloading the same subtitle does not
overwrite; `TrySaveToFiles` counter-names the second file
(`testvideo.en.srt` → `testvideo.en.0.srt`, `SubtitleManager.cs:255-268`),
verified live as a second stream titled `0 - English - SUBRIP - External`.
Both appear in any track menu. The OSD subtitle menu
(`src/apps/legacy/controllers/playback/video/index.js:1105-1182`,
`subtitleTracks` = `MediaStreams` filter, `playbackmanager.js:4190-4204`)
is not policy-gated — correct, because *selecting* a track for playback is
not a management action and the delivery route is open to all users.

**The "nothing happens" part is the web swallowing failures:**
- `downloadRemoteSubtitles` (`subtitleeditor.js:29-42`): `apiClient.ajax`
  `.then(...)` with **no `.catch`** — bob's 403 rejection vanishes; only the
  success toast would ever show. For allowed users a *failed* download also
  returns 204 (issue 1), so the toast fires even though nothing was saved.
- `searchForSubtitles` (`subtitleeditor.js:273-281`): `getJSON(url).then()`
  with **no `.catch`** — a 403 leaves `loading.show()` (line 276) never
  followed by `loading.hide()` (only called at line 270 inside the success
  path): the "fetching" overlay/spinner the user reported, then nothing.
- The "Edit subtitles" menu itself *is* correctly gated:
  `canEditSubtitles` requires
  `EnableSubtitleManagement || IsAdministrator`
  (`src/components/itemHelper.js:195-208`, used by
  `src/components/itemContextMenu.js:253-259`) — bob cannot open the editor
  through the context menu. So a non-admin seeing subtitle *download* UI at
  all means an ungated surface: the playback track menu, which lists
  whatever `MediaStreams` the item had when playback started. Since the
  server sends no subtitle-change push (issue 1), that list goes stale: an
  admin deleting/renumbering subtitle streams leaves other users' menus
  offering dead entries; selecting one makes the player fetch a delivery
  URL that now 500s (see issue 3) — no visible error anywhere.

**Answering the triage questions directly:** (a) the menu entry is not
*wrongly* shown per policy — track selection is for everyone; showing
stale/dead entries with no gating or error is the web bug; (b) the download
is not wrongly failing for authorized users — but it wrongly *reports
success* when it fails (server bug, issue 1); (c) intended policy:
non-admins may search/download/upload only with
`EnableSubtitleManagement`, and may never delete (admin-only). The empty
"fetching" case is indeed an unhandled promise rejection — both promise
chains in `subtitleeditor.js` lack `.catch`.

---

## Issue 3 — deleting a subtitle that is in use during playback

### Verdict: WORKS AS DESIGNED server-side with rough edges (BY-DESIGN, with two API bugs on the error paths); browser-level behavior needs the follow-up spec

Verified live by the lifecycle spec (upload → list → fetch → delete):

- **The client keeps a cached copy.** The web player attaches external
  text subtitles as a `<track src=DeliveryUrl>`
  (`playbackmanager.js:2954-2983`, `getTextTracks`), so the browser fetches
  the whole text once and holds the cues in memory. A client that already
  fetched the text keeps rendering it after the server deletes the file
  (the spec keeps and checks its fetched copy after the delete).
- **Server cleanup is immediate and synchronous.**
  `SubtitleManager.DeleteSubtitles` (`SubtitleManager.cs:388-408`) deletes
  the file and calls `RefreshMetadata` inline; the stream disappears from
  `MediaStreams` on the very next poll. No push tells any player (issue 1) —
  a running client never learns the track died; a *new* playback session
  simply no longer sees it.
- **Rough edges (bugs for the browser spec to pin):**
  1. re-fetching a deleted stream's delivery URL returns **500
     InvalidOperationException** ("Sequence contains no matching element",
     `SubtitleEncoder.GetSubtitles`), not a clean 404 — so a seek/track
     re-select that re-fetches has no graceful path;
  2. deleting an already-deleted index returns **400**, not 404;
  3. **stream indexes renumber after every delete** (verified: the survivor
     of a two-subtitle item moved Index 1 → 0), so any client holding
     stream indexes (the open OSD menu, an in-flight download dialog) is
     working with stale references. Upstream jellyfin#17681 generalizes
     this: it is not delete-specific — external subtitle streams are
     inserted at list position 0 and the whole list renumbered by
     position on every refresh, so the add shifts embedded streams too
     (FFProbeVideoInfo.Fetch: AddExternalSubtitlesAsync →
     `InsertRange(0, …)` + `mediaStreams[i].Index = i`). Pinned by
     `api/stream-index-stability-test.mjs`: embedded (video/audio/embedded
     sub) indexes must be identical across add/remove snapshots, a new
     external sub must be appended after the highest embedded index, and
     the surviving external must keep its index across a delete. All five
     pins are marked [ISSUE #17681] and stay RED against the v12.4 image
     until a fix ships (server fix branch:
     `issue-17681-stream-index-stability` on upstream/master);
  4. the delivery route
     `GET /Videos/{id}/{msid}/Subtitles/{idx}/Stream.srt`
     (`SubtitleController.cs:208-211`) carries **no `[Authorize]`** —
     verified fetchable with no credentials at all (by design for external
     players, worth documenting in any security review).

### What the browser spec must assert (BACKLOG item)
- start playback with the external sub selected → delete the sub via a
  second (admin) session → cues keep rendering; seek does not break; the
  track remains selectable in the already-open menu but re-selecting it
  produces a handled failure, not a silent no-op;
- a fresh playback session started after the delete does not list the
  track;
- issue-1 live refresh: with the subtitle editor open, download/delete in
  another session → today the open dialog never updates; the spec pins the
  current (broken) behavior so a server-push fix flips it green;
- issue-2 menu gating: bob in the real UI — "Edit subtitles" absent from
  the context menu; the OSD subtitle menu lists only selectable streams;
  no spinner-to-nowhere states.

---

## Unexpected findings worth keeping

- `POST /Library/LibraryOptions` (the documented route) 404s on this
  build; the working route is `POST /Library/VirtualFolders/LibraryOptions`
  (matches jellyfin-apiclient's `updateVirtualFolderOptions`).
- With `SaveSubtitlesWithMedia=true` (v12.4 default) and a read-only media
  mount, **every** remote subtitle download silently fails server-side
  while the client is told 204/"Download queued." — the single most likely
  root cause of the user's original issue-1 report on this server.
- Duplicate downloads stack up forever (`en.srt`, `en.0.srt`, `en.1.srt`,
  …) — nothing dedupes them, and each shows as its own "English - SUBRIP"
  menu entry.
