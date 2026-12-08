// jellyfin#18604: FIRST request for an external .mks subtitle track must
// deliver — not fail and force the client to retry.
//
// Contract pinned: an item with an EMBEDDED extractable subtitle stream plus
// an external `.mks` subtitle file delivers BOTH tracks on the FIRST request
// to the delivery route the player uses
// (GET /Videos/{id}/{msid}/Subtitles/{index}/Stream.vtt).
//
// Root cause (reproduced live on this server, log evidence):
// SubtitleEncoder.ExtractAllExtractableSubtitles() hands every stale
// extractable track of the item — embedded ones included — to
// ExtractAllExtractableSubtitlesMKS(), which matches each .mks file's tracks
// with `subtitleStream.Path.Equals(mksFile, ...)`. Embedded tracks have no
// Path, so the first-ever request throws a NullReferenceException there; the
// enclosing catch swallows it ("Unable to get streams"), the .mks track's
// extraction cache is never written, and the request fails (404 here: the
// v12.4 line then FileNotFound's on the missing cache; upstream master at the
// time of the report 400'd via "Unsupported file extension: mks" for VobSub
// tracks — same NRE, different downstream surface). A retry succeeds because
// the first request already cached the EMBEDDED tracks, so only the .mks
// track reaches the MKS loop on the second pass. Fix (PR jellyfin#18606, not
// merged as of 2026-12-08): compare with the static
// string.Equals(subtitleStream.Path, mksFile, StringComparison.OrdinalIgnoreCase).
//
// *** FLIPPED GREEN (2026-12-08) *** The assertion marked [ISSUE #18604]
// below asserts the CORRECT (post-fix) contract and is GREEN on the
// jellyfin-mybuild:dev13 image built from server my-build@b3920edb15 (fix
// 9bab834156 "Fix NRE when extracting external .mks subtitles alongside
// embedded ones" is merged into the 13.0.0 my-build line). Do not "fix" this
// spec to match the old behavior; the retry pin next to it documents the
// old recovery the bug used to force on every client.
//
// Setup: self-contained and self-cleaning. Each run crafts a THROWAWAY movie
// (unique name) in the media tree — one mkv (testvideo + an embedded srt
// track) plus one external `<name>.ger.mks` (a subrip track in a Matroska
// container) — using the server container's own ffmpeg (docker exec
// jellyfin-dev /usr/lib/jellyfin-ffmpeg/ffmpeg; the media mount is read-only
// inside the container, so files are staged through the writable /cache bind
// and moved into place from the host), then scans, probes, and removes
// everything it created (media folder, temp stage, the item's server-side
// subtitle-extraction cache and the item itself via a library rescan).
// testvideo is only ever READ (ffmpeg input); longvideo is never touched.
//
// Usage: node features/subtitles/api/mks-first-request-test.mjs
// (run from the jellyfin-qa repo root; needs the jellyfin-dev container up)

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { api, getBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const execFileP = promisify(execFile);

const DEVICE = 'mks-first-request-test';
const SUBTITLE_TEXT = 'mks first-request contract line one';
const CONTAINER = 'jellyfin-dev';
const FFMPEG = '/usr/lib/jellyfin-ffmpeg/ffmpeg';

// Host-side server data layout (docker bind mounts of jellyfin-qa/jellyfin-data).
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA = path.join(REPO, 'jellyfin-data');
const MEDIA = path.join(DATA, 'media');
const STAGE = path.join(DATA, 'cache', `mks-first-${Date.now()}`);
// Server-side extraction cache (inside the container: /config/data/subtitles)
const SUBTITLE_CACHE = path.join(DATA, 'config', 'data', 'subtitles');

// Unique throwaway movie per run (fresh item => cold extraction cache).
const TITLE = `MKSFirstRequest ${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
const FOLDER = path.join(MEDIA, `${TITLE} (2010)`);
const MKV = path.join(FOLDER, `${TITLE} (2010).mkv`);
const MKS = path.join(FOLDER, `${TITLE} (2010).ger.mks`);
const SRT = path.join(STAGE, 'sub.srt');

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: DEVICE,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const token = auth.data.AccessToken;
const H = { token, deviceId: DEVICE, client: 'QASubtitles' };
const headers = { Authorization: `MediaBrowser Token="${token}", Client="QASubtitles", Device="test-device", DeviceId="${DEVICE}", Version="1.0.0"` };

const run = (args, label) => execFileP('docker', ['exec', CONTAINER, FFMPEG, '-nostdin', '-y', ...args])
    .catch(e => { throw new Error(`${label} failed: ${(e.stderr || e.message).slice(-500)}`); });

const delivery = (id, index, fmt) =>
    fetch(`${getBase()}/Videos/${id}/${id}/Subtitles/${index}/Stream.${fmt}`, { headers });

let itemId = null;
try {
    // ------------------------------------------------------------ craft media
    fs.mkdirSync(STAGE, { recursive: true });
    fs.writeFileSync(SRT, `1\r\n00:00:00,500 --> 00:00:03,000\r\n${SUBTITLE_TEXT}\r\n`);

    // mkv: testvideo + one EMBEDDED srt subtitle track (probed as embedded subrip, Path null)
    await run(['-i', '/media/testvideo.mp4', '-i', `/cache/${path.basename(STAGE)}/sub.srt`,
        '-map', '0:v', '-map', '0:a', '-map', '1:0',
        '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'srt',
        '-metadata:s:s:0', 'language=eng',
        `/cache/${path.basename(STAGE)}/${path.basename(MKV)}`], 'craft mkv');
    // mks: the external aux file - one subrip track in a Matroska container
    await run(['-i', `/cache/${path.basename(STAGE)}/sub.srt`,
        '-c:s', 'copy', '-metadata:s:s:0', 'language=ger', '-f', 'matroska',
        `/cache/${path.basename(STAGE)}/${path.basename(MKS)}`], 'craft mks');

    fs.mkdirSync(FOLDER, { recursive: true });
    fs.renameSync(path.join(STAGE, path.basename(MKV)), MKV);
    fs.renameSync(path.join(STAGE, path.basename(MKS)), MKS);
    log(`crafted throwaway item "${TITLE} (2010)" (mkv with embedded srt + external .ger.mks)`);

    // ------------------------------------------------------------ scan + shape
    await api('/Library/Refresh', { method: 'POST', ...H });
    let item = null;
    for (let i = 0; i < 30 && !item; i++) {
        await sleep(2000);
        const res = await api(`/Items?recursive=true&searchTerm=${encodeURIComponent(TITLE)}&includeItemTypes=Movie`, H);
        item = res.data.Items.find(x => x.Name === `${TITLE} (2010)`);
        if (item) await api(`/Items/${item.Id}/Refresh?MetadataRefreshMode=Default&ImageRefreshMode=Default`, { method: 'POST', ...H });
    }
    assert(!!item, `library scan picks up the throwaway item (searched for "${TITLE}")`);
    itemId = item?.Id;

    // Poll until BOTH subtitle streams are probed (external .mks is a separate probe).
    let streams = [];
    for (let i = 0; i < 20; i++) {
        const det = await api(`/Users/${auth.data.User.Id}/Items/${itemId}`, H);
        streams = (det.data.MediaStreams || []).filter(s => s.Type === 'Subtitle');
        if (streams.length >= 2) break;
        await sleep(1000);
    }
    const mksStream = streams.find(s => s.IsExternal && (s.Path || '').toLowerCase().endsWith('.mks'));
    const embeddedStream = streams.find(s => !s.IsExternal && !s.Path);
    assert(!!mksStream, `external .mks subtitle stream is probed and exposed in MediaStreams (got ${JSON.stringify(streams.map(s => ({ i: s.Index, ext: s.IsExternal, p: s.Path })))})`);
    assert(!!embeddedStream, `embedded subtitle stream is probed with NO Path (got ${JSON.stringify(streams.map(s => ({ i: s.Index, ext: s.IsExternal, p: s.Path })))}) - the null Path is what crashes the .mks batch extractor`);
    if (!mksStream || !embeddedStream) throw new Error('unexpected stream shape - aborting before delivery probes');

    const MKS_IDX = mksStream.Index;
    const EMB_IDX = embeddedStream.Index;
    log(`stream shape: .mks track Index ${MKS_IDX} (${mksStream.DisplayTitle}), embedded track Index ${EMB_IDX} (${embeddedStream.DisplayTitle}) - cold extraction cache, nothing delivered yet`);

    // ---------------------------------------- FIRST request for the .mks track
    // The player's very first subtitle delivery for this item. This is the
    // exact request that jellyfin#18604 reports as failing while every retry
    // succeeds. MUST deliver on the first try.
    const first = await delivery(itemId, MKS_IDX, 'vtt');
    const firstBody = first.status === 200 ? await first.text() : (await first.text()).slice(0, 120);
    // [ISSUE #18604] first request for an external .mks subtitle (item also has
    // an embedded extractable track, nothing cached yet) must deliver 200 with
    // the extracted VTT. RED by design until the NRE fix
    // (string.Equals instead of subtitleStream.Path.Equals in
    // SubtitleEncoder.ExtractAllExtractableSubtitlesMKS) ships.
    assert(first.status === 200 && firstBody.startsWith('WEBVTT') && firstBody.includes(SUBTITLE_TEXT),
        `[ISSUE #18604] FIRST delivery request for the external .mks track returns 200 with the extracted VTT (got ${first.status}: ${JSON.stringify(firstBody)})`);
    log(`first-request status: ${first.status} (contract: 200; bug documented in jellyfin#18604 = error on first request, success on retry)`);

    // ------------------------------------------------------------- the retry
    // Today's recovery path (what clients silently paper over): retry the
    // SAME url and it works - the first attempt cached the embedded track,
    // so the .mks loop no longer trips over the null-Path embedded stream.
    await sleep(1000);
    const retry = await delivery(itemId, MKS_IDX, 'vtt');
    const retryBody = retry.status === 200 ? await retry.text() : (await retry.text()).slice(0, 120);
    assert(retry.status === 200 && retryBody.startsWith('WEBVTT') && retryBody.includes(SUBTITLE_TEXT),
        `retry of the same delivery URL returns 200 with the extracted VTT (got ${retry.status}: ${JSON.stringify(retryBody)}) - the recovery-by-retry the bug forces on every client`);

    // ---------------------------------------------- embedded track also delivers
    const emb = await delivery(itemId, EMB_IDX, 'vtt');
    assert(emb.status === 200 && (await emb.text()).startsWith('WEBVTT'),
        `embedded subtitle track delivers 200 VTT on request (got ${emb.status}) - extraction works; only the .mks first request is broken`);

    log(`CONTRACT: first request for an external .mks subtitle delivers 200 VTT like every other track; ` +
        `the [ISSUE #18604] pin is GREEN on the 13.0.0 my-build line (NRE fix 9bab834156 merged).`);
} finally {
    // ------------------------------------------------------------ cleanup
    let clean = true;
    try { fs.rmSync(FOLDER, { recursive: true, force: true }); } catch (e) { clean = false; log(`FAIL: could not remove media folder: ${e.message}`); }
    try { fs.rmSync(STAGE, { recursive: true, force: true }); } catch (e) { clean = false; log(`FAIL: could not remove stage dir: ${e.message}`); }
    // The extraction cache is written by the container (root-owned) -> sudo rm.
    if (itemId) {
        const guid = itemId.length === 32
            ? `${itemId.slice(0, 8)}-${itemId.slice(8, 12)}-${itemId.slice(12, 16)}-${itemId.slice(16, 20)}-${itemId.slice(20)}`
            : itemId;
        const cacheDir = path.join(SUBTITLE_CACHE, itemId.slice(0, 2), guid);
        if (fs.existsSync(cacheDir)) {
            try {
                await execFileP('sudo', ['-n', 'rm', '-rf', cacheDir]);
                // Also drop the (now empty, root-owned) two-hex prefix dir;
                // rmdir refuses when it still holds another item's cache.
                await execFileP('sudo', ['-n', 'rmdir', path.dirname(cacheDir)]);
                // ...and the (now empty) cache root itself, same rule.
                await execFileP('sudo', ['-n', 'rmdir', SUBTITLE_CACHE]);
            } catch { /* prefix dir not empty (another item's cache) - keep it */ }
        }
    }
    // Drop the item from the library: DELETE /Items/{id} cannot work through
    // the read-only media mount, so remove the files (done above) and rescan.
    if (itemId) {
        await api('/Library/Refresh', { method: 'POST', ...H });
        let gone = false;
        for (let i = 0; i < 20 && !gone; i++) {
            await sleep(2000);
            const res = await api(`/Items?recursive=true&searchTerm=${encodeURIComponent(TITLE)}&includeItemTypes=Movie`, H);
            gone = !res.data.Items.some(x => x.Id === itemId);
            if (!gone) await api('/Library/Refresh', { method: 'POST', ...H });
        }
        if (!gone) { clean = false; log(`FAIL: throwaway item ${itemId} still in the library after cleanup rescan`); }
    }
    assert(clean, 'cleanup: media folder, stage dir, subtitle cache and library item all removed (self-cleaning run)');
}
