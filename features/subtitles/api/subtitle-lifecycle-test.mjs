// Subtitle lifecycle at the API level on the item 'testvideo' ONLY:
// upload -> list -> stream delivery -> delete, with a websocket session open
// the whole time recording every server push. This documents the contract
// the browser specs will assert against.
//
// *** RED UNTIL REBUILD *** This spec now asserts the FIXED server contract
// (jellyfin-contrib syncplay-fork, server subtitle fixes): the currently
// RUNNING container still predates the fix, so every assertion marked
// [RED-until-rebuild] below FAILS against it while the pre-existing
// assertions keep passing. The [RED-until-rebuild] assertions flip green at
// the next image rebuild + container swap. Do not "fix" this spec to match
// the old image.
//
// The fixed contract (post-rebuild expectations):
//
//   1. the server broadcasts a SubtitleChanged websocket message whenever an
//      item's subtitles change - remote download COMPLETED, subtitle
//      uploaded, subtitle deleted (SessionMessageType.SubtitleChanged,
//      payload { ItemId } naming the changed item). A FAILED download
//      broadcasts nothing (nothing changed),
//   2. a failed remote download now surfaces a real error status instead
//      of a false 204 "success" (the old server caught every exception and
//      still returned 204 NoContent),
//   3. re-fetching the delivery stream of a DELETED subtitle returns 404
//      (the old server threw an unhandled InvalidOperationException -> 500),
//   4. the delivery route /Videos/{id}/{msid}/Subtitles/{index}/Stream.srt
//      used to be UNAUTHENTICATED (SubtitleController.cs had no
//      [Authorize]); RE-PINNED 2026-12-08 to the FIXED #13985 contract
//      (issue-13991-unauth-endpoints, da7dc3b6a0, in the 13.0.0 my-build
//      line): the route now requires auth - anonymous is 401, the
//      ApiKey-in-DeliveryUrl mechanism keeps the web player working.
//   5. re-uploading the same language does NOT overwrite: the server saves
//      a counter-suffixed second file (testvideo.en.srt -> testvideo.en.0.srt),
//      producing TWO streams both titled "English - SUBRIP - External" - the
//      duplicate "English - SUBRIP" menu entries users report.
//
// Constraint: the Movies library mounts read-only in this container, so the
// spec flips SaveSubtitlesWithMedia off for the run (saves then go to the
// writable metadata path) and RESTORES it afterwards.
//
// Usage: node subtitle-lifecycle-test.mjs  (from the repo root)

import { api, getBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';
import {
    openSubtitleSocket,
    flipSubtitleSaveFlag,
    restoreSubtitleSaveFlag,
    subtitleStreams,
    pollStreams
} from '../lib/subtitle-helpers.mjs';

const DEVICE = 'subtitle-lifecycle-test';
const SRT = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA lifecycle subtitle one\r\n';
// An id no subtitle provider can ever resolve (no provider plugins are
// installed on this server at all): GetProvider throws on it.
const BAD_SUBTITLE_ID = '00000000000000000000000000000000_no-such-subtitle';

const normId = (v) => String(v || '').replace(/-/g, '').toLowerCase();

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: DEVICE,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const token = auth.data.AccessToken;
const userId = auth.data.User.Id;
const H = { token, deviceId: DEVICE, client: 'QASubtitles' };

const search = await api('/Items?recursive=true&searchTerm=testvideo&includeItemTypes=Movie', H);
assert(search.data.Items.length === 1 && search.data.Items[0].Name === 'testvideo',
    `found the testvideo item (got ${search.data.Items.map(i => i.Name).join(', ')})`);
const ID = search.data.Items[0].Id;
const MSID = ID; // single-media-source movie: mediaSourceId == itemId

// ---------------------------------------------------------------- websocket
const { ws, messages } = await openSubtitleSocket(token, DEVICE);
await sleep(500);
const mark = () => messages.length;

// Helper: log what arrived in a window and assert the generic-push part of
// the contract. A LibraryChanged naming OUR item inside a window would
// falsify the "no timely generic push" verdict; anything else is recorded
// for the run log.
function windowLog(label, from) {
    const window = messages.slice(from);
    const types = [...new Set(window.map(m => m.type))];
    log(`${label}: websocket window saw ${window.length} message(s), types: [${types.join(', ') || 'none'}]`);
    const libraryChanged = window.filter(m => m.type === 'LibraryChanged');
    const namesItem = libraryChanged.filter(m => JSON.stringify(m.data || {}).includes(ID));
    assert(namesItem.length === 0,
        `${label}: no LibraryChanged push names the subtitle-modified item inside the window (LibraryChanged stays batched on LibraryUpdateDuration - SubtitleChanged is the timely push)`);
    return window;
}

// Helper: assert the SubtitleChanged push contract for a window. Post-fix
// the server must broadcast one message per completed subtitle change
// (upload/download-completed/delete), each naming the changed item.
function expectSubtitleChanged(label, from, minCount = 1) {
    const window = messages.slice(from);
    const sc = window.filter(m => m.type === 'SubtitleChanged');
    log(`${label}: ${sc.length} SubtitleChanged message(s) in window (payloads: ${sc.map(m => JSON.stringify(m.data)).join(' | ') || 'none'})`);
    assert(sc.length >= minCount,
        `${label}: [RED-until-rebuild] subtitle change broadcast a SubtitleChanged websocket message (got ${sc.length}) - upload/download/delete now push to sessions`);
    const wrongItem = sc.filter(m => normId(m.data?.ItemId) !== normId(ID));
    assert(wrongItem.length === 0,
        `${label}: every SubtitleChanged payload names testvideo (bad payloads: ${wrongItem.map(m => JSON.stringify(m.data)).join(' | ') || 'none'})`);
    return sc.length;
}

// ---------------------------------------------------------------- cleanup
// Delete-by-fresh-index loop: subtitle stream indexes RENUMBER after every
// delete+refresh (verified live: the survivor of a two-subtitle delete moved
// from Index 1 to Index 0), so a stale list yields 400s on the next delete.
let leftovers = await subtitleStreams(H, userId, ID);
for (let guard = 0; leftovers.length > 0 && guard < 6; guard++) {
    const del = await api(`/Videos/${ID}/Subtitles/${leftovers[0].Index}`, { method: 'DELETE', ...H });
    assert(del.status === 204, `cleanup: leftover subtitle stream ${leftovers[0].Index} deleted (got ${del.status})`);
    leftovers = await pollStreams(H, userId, ID, list => list.length === 0 || list[0].Index !== leftovers[0].Index);
}
assert(leftovers.length === 0, `testvideo starts with no subtitle streams (got ${leftovers.length})`);

// The save-path flip: without it the server writes into the read-only media
// mount and every upload fails with 500 "Read-only file system".
let saveFlag;
try {
    saveFlag = await flipSubtitleSaveFlag(H);

    // ------------------------------------------------------------- upload
    let w = mark();
    const up = await api(`/Videos/${ID}/Subtitles`, {
        method: 'POST', ...H,
        body: {
            Language: 'en', Format: 'srt', IsForced: false, IsHearingImpaired: false,
            Data: Buffer.from(SRT).toString('base64')
        }
    });
    assert(up.status === 204, `subtitle upload returns 204 (got ${up.status} ${JSON.stringify(up.data)})`);

    // ------------------------------------------------- list (MediaStreams)
    const appeared = await pollStreams(H, userId, ID, list => list.length > 0, 20000);
    assert(appeared.length >= 1, `uploaded subtitle becomes a MediaStreams entry (got ${appeared.length})`);
    const sub = appeared.find(s => s.Language === 'eng' && s.IsExternal);
    assert(!!sub, `stream is external 'eng' (got ${JSON.stringify(appeared.map(s => ({ Language: s.Language, IsExternal: s.IsExternal })))})`);
    assert(sub.Codec === 'subrip', `uploaded stream codec is subrip (got ${sub.Codec})`);
    assert(sub.DisplayTitle === 'English - SUBRIP - External',
        `server-computed track title is "English - SUBRIP - External" (got "${sub.DisplayTitle}") - the title users see in subtitle menus`);
    const IDX = sub.Index;
    await sleep(1500); // let any post-refresh push land before closing the window
    expectSubtitleChanged('upload window', w);
    windowLog('upload window', w);

    // -------------------------------------- remote download failure contract
    // A download of a subtitle id no provider can resolve. The old server
    // caught every exception and still answered 204 NoContent - the client
    // toasted "Download queued." while nothing was saved. Post-fix the
    // failure surfaces as a real error status; and because nothing changed,
    // no SubtitleChanged may be broadcast for it.
    w = mark();
    const badDl = await api(`/Items/${ID}/RemoteSearch/Subtitles/${encodeURIComponent(BAD_SUBTITLE_ID)}`, { method: 'POST', ...H });
    assert(badDl.status >= 400,
        `[RED-until-rebuild] remote download with an invalid subtitle id returns an ERROR status, not a false 204 (got ${badDl.status}) - the old server swallows the provider failure`);
    assert(messages.slice(w).every(m => m.type !== 'SubtitleChanged'),
        'failed download window: a FAILED download broadcasts no SubtitleChanged (nothing changed)');
    windowLog('download-failure window', w);

    // ------------------------------------------- stream delivery (the player's route)
    w = mark();
    const streamUrl = `${getBase()}/Videos/${ID}/${MSID}/Subtitles/${IDX}/Stream.srt`;
    const withAuth = await fetch(streamUrl, { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(withAuth.status === 200, `Stream.srt delivery returns 200 (got ${withAuth.status})`);
    const text = await withAuth.text();
    assert(text.includes('QA lifecycle subtitle one'),
        `delivered text is the uploaded SRT content (got ${JSON.stringify(text.slice(0, 40))})`);

    const anon = await fetch(streamUrl);
    assert(anon.status === 401,
        `Stream.srt delivery requires auth ([Authorize], #13985 fix da7dc3b6a0): anonymous fetch is rejected (got ${anon.status}) [FLIP-ON-REBUILD]`);

    const vtt = await fetch(`${getBase()}/Videos/${ID}/${MSID}/Subtitles/${IDX}/Stream.vtt`,
        { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(vtt.status === 200 && (await vtt.text()).startsWith('WEBVTT'),
        `Stream.vtt re-encodes SRT to WebVTT for the html player (got ${vtt.status})`);
    windowLog('stream-fetch window', w);

    // --------------------------------- duplicate upload = duplicate menu entries
    w = mark();
    const up2 = await api(`/Videos/${ID}/Subtitles`, {
        method: 'POST', ...H,
        body: {
            Language: 'en', Format: 'srt', IsForced: false, IsHearingImpaired: false,
            Data: Buffer.from(SRT).toString('base64')
        }
    });
    assert(up2.status === 204, `second identical upload returns 204 (got ${up2.status})`);
    const both = await pollStreams(H, userId, ID, list => list.length >= 2, 20000);
    assert(both.length === 2,
        `re-downloading the same subtitle does NOT overwrite: two streams now exist (got ${both.length}) - two "English - SUBRIP" menu entries`);
    assert(both.every(s => (s.DisplayTitle || '').includes('English - SUBRIP - External')),
        `both duplicate streams surface as "English - SUBRIP" tracks (titles: ${both.map(s => s.DisplayTitle).join(' | ')}) - the counter file only adds a numeric prefix`);
    await sleep(1500);
    expectSubtitleChanged('duplicate-upload window', w);
    windowLog('duplicate-upload window', w);

    // Delete one duplicate (fresh index: indexes renumber across deletes).
    w = mark();
    const dupDel = await api(`/Videos/${ID}/Subtitles/${both[0].Index}`, { method: 'DELETE', ...H });
    assert(dupDel.status === 204, 'duplicate stream deleted');
    const backToOne = await pollStreams(H, userId, ID, list => list.length === 1, 20000);
    assert(backToOne.length === 1, `back to one subtitle stream (got ${backToOne.length})`);
    await sleep(1500);
    expectSubtitleChanged('duplicate-delete window', w);
    windowLog('duplicate-delete window', w);

    // Re-lookup the survivor: its Index may have renumbered.
    const survivor = backToOne[0];
    const CURIDX = survivor.Index;
    assert((survivor.DisplayTitle || '').includes('English - SUBRIP - External'),
        `surviving stream still titled "English - SUBRIP - External" (got "${survivor.DisplayTitle}")`);
    if (CURIDX !== IDX) {
        log(`NOTE: subtitle stream index renumbered across the delete (${IDX} -> ${CURIDX}) - client-held stream indexes go stale`);
    }

    // ------------------------------------------------------------- delete
    w = mark();
    const del = await api(`/Videos/${ID}/Subtitles/${CURIDX}`, { method: 'DELETE', ...H });
    assert(del.status === 204, `subtitle delete returns 204 (got ${del.status})`);
    const gone = await pollStreams(H, userId, ID, list => list.length === 0, 20000);
    assert(gone.length === 0,
        `the stream disappears from MediaStreams promptly after delete (got ${gone.length}) - delete refreshes metadata synchronously`);

    // The client side of the delete-in-use question: the already-fetched text
    // is fully held client-side (the html player attaches it as a <track> and
    // loads it once), so playback of an in-use subtitle survives the delete.
    assert(text.includes('QA lifecycle subtitle one'),
        'the client copy fetched before deletion is still intact (in-use subtitle keeps rendering)');

    // ...and a re-fetch of the deleted stream now has a clean 404 error path.
    const refetch = await fetch(`${getBase()}/Videos/${ID}/${MSID}/Subtitles/${CURIDX}/Stream.srt`,
        { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(refetch.status === 404,
        `[RED-until-rebuild] re-fetching a DELETED subtitle returns 404, not 500 (got ${refetch.status}) - seek/track re-select after delete now has a graceful path`);
    const delAgain = await api(`/Videos/${ID}/Subtitles/${CURIDX}`, { method: 'DELETE', ...H });
    assert([400, 500].includes(delAgain.status),
        `deleting an already-deleted subtitle index is an unhandled ${delAgain.status}, not 404 (documented for the browser specs)`);
    await sleep(1500);
    expectSubtitleChanged('delete window', w);
    windowLog('delete window', w);

    // ------------------------------------------------------ full inventory
    const allTypes = [...new Set(messages.map(m => m.type))];
    log(`full-run websocket inventory: [${allTypes.join(', ') || 'none'}]`);
    const totalSc = messages.filter(m => m.type === 'SubtitleChanged');
    assert(totalSc.length >= 4 && totalSc.every(m => normId(m.data?.ItemId) === normId(ID)),
        `[RED-until-rebuild] the run's subtitle changes (2 uploads, 2 deletes) each broadcast a SubtitleChanged naming testvideo (got ${totalSc.length})`);
    log('CONTRACT (post-fix): subtitle upload/download/delete push SubtitleChanged { ItemId } to sessions; '
        + 'failed downloads surface an error status; the deleted-stream delivery route 404s. '
        + 'Until the image is rebuilt + the container swapped, the [RED-until-rebuild] assertions above fail against the old image.');
} finally {
    // restore no matter what failed above
    if (saveFlag) {
        try {
            await restoreSubtitleSaveFlag(H, saveFlag);
            log('PASS: Movies library SaveSubtitlesWithMedia restored');
        } catch (e) {
            log(`FAIL: could not restore library save flag: ${e.message}`);
            process.exitCode = 1;
        }
    }
    const remaining = await subtitleStreams(H, userId, ID);
    if (remaining.length) {
        log(`FAIL: ${remaining.length} subtitle stream(s) left on testvideo after the run`);
        process.exitCode = 1;
    } else {
        log('PASS: testvideo left with no subtitle streams');
    }
    try { ws.close(); } catch { /* already closed */ }
}
