# jellyfin-qa setup/ — server + standing fixtures

## One-time server setup (dev13 line)

- `setup-server.sh` — wizard, `admin`/`bob` users, Movies library at `/media` (run inside the workspace once per data dir).
- `media-setup.sh` — generates `longvideo.mp4`, triggers a scan, waits for indexing.
- `run-server.sh` / `restart-drill.sh` / `build-server-image*.sh` — container lifecycle (NOT for spec runs: never restart the container from a spec).

## Standing fixture libraries (wave-5 prep, 2026-12-08)

`fixtures-provision.mjs` provisions STANDING fixture libraries that specs can
rely on across runs (unlike the throwaway `qa-*` libraries each spec creates
and removes). Idempotent — safe to re-run; it skips existing files/libraries
and never touches the Movies library (`/media`) or the container.

```
PATH=/home/user/.nvm/versions/node/v24.23.0/bin:$PATH node setup/fixtures-provision.mjs [port|url]
```

Libraries (host tree under `jellyfin-data13/cache/standing-*` = container
`/cache/standing-*`; chosen over `/media` because the Movies library root IS
`/media` — putting fixtures there would pollute it):

| Library          | Type    | Contents                                                                 |
|------------------|---------|--------------------------------------------------------------------------|
| `Fixture Shows`  | tvshows | `Fixture Show (2010)`: 3 seasons — virtual S1 (episodes flat in the show folder), physical `Season 02` (`Show - S02E01 - Title` naming), physical `Season 03` (leading `NN - Title` naming); 4 episodes, each with a name-matched NFO carrying a distinct plot. |
| `Fixture Music`  | music   | 2 artists × 1 album, 3 tracks: mp3 (ID3) + flac (Vorbis) + mp3, tags: title/artist/album/track/year. Audio crafted with ffmpeg sine mixes (~10s). |
| `Fixture Books`  | books   | 2 hand-crafted valid epubs + 1 minimal valid PDF under author folders.   |
| `Fixture NFO`    | movies  | `Nfo Fixture (2009)` with a rich NFO: plot/outline/tagline/2 genres/studio/tag/rating/mpaa/director/2 actors with roles — all provider-independent (no network needed). |

Green specs pinning the resolved state (NOT self-cleaning — they assert
presence; run the provisioner if they fail on a fresh data dir):

```
node features/library/api/fixtures-shows-test.mjs   # 22 asserts
node features/library/api/fixtures-music-test.mjs  # 14 asserts
node features/library/api/fixtures-books-test.mjs   # 10 asserts
node features/library/api/fixtures-nfo-test.mjs     # 16 asserts
```

Notes for spec authors:
- Episode/video files are copies of `testvideo.mp4` (120s) — read-only source.
- A NFO is only a reader candidate when its base name matches the video file
  (`<name>.nfo` next to `<name>.mp4`); mismatched NFO names are not read.
- `/Items` list queries omit most fields unless `Fields=...` is passed.
- Books are not playable media: `PlaybackInfo` errors by design; use the
  `Download` endpoint (requires the `Authorization: MediaBrowser Token=...`
  header form, not `X-Emby-Token`).
- If a container swap wipes in-memory state, the standing libraries persist in
  the data dir; re-run the provisioner only after a full data-dir reset.
