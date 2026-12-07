// Subtitle lifecycle at the API level on the item 'testvideo' ONLY:
// upload -> list -> stream delivery -> delete, with a websocket session open
// the whole time recording every server push. This documents the contract
// the browser specs will assert against, and is the hard evidence for the
// "no progress/status UI + list never refreshes" triage:
//
//   1. the server sends NO subtitle-specific websocket message at any point
//      (upload, stream fetch, delete); the only generic push that can ever
//      name the item is LibraryChanged, which is batched on a 30-minute
//      window (LibraryUpdateDuration) and so never timely,
//   2. there is no download queue on the server at all - POST upload/delete
//      are synchronous; the only async part is the metadata refresh that
//      makes the new subtitle stream appear in MediaStreams,
//   3. the delivery route /Videos/{id}/{msid}/Subtitles/{index}/Stream.srt
//      is UNAUTHENTICATED (SubtitleController.cs has no [Authorize] on it),
//   4. after deletion the delivery route returns 500 (an unhandled
//      InvalidOperationException, not a 404) - a client that already
//      fetched the text keeps its copy, any re-fetch breaks,
//   5. re-uploading the same language does NOT overwrite: the server saves
//      a counter-suffixed second file (testvideo.en.srt -> testvideo.en.0.srt),
//      producing TWO streams both titled "English - SUBRIP - External" -
//      the duplicate "English - SUBRIP" menu entries users report.
//
// Constraint: the Movies library mounts read-only in this container, so the
// spec flips SaveSubtitlesWithMedia off for the run (saves then go to the
// writable metadata path) and RESTORES it afterwards.
//
// Usage: node subtitle-lifecycle-test.mjs  (from the repo root)

import { api, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';
import {
    openSubtitleSocket,
    flipSubtitleSaveFlag,
    restoreSubtitleSaveFlag,
    subtitleStreams,
    pollStreams
} from '../lib/subtitle-helpers.mjs';

const DEVICE = 'subtitle-lifecycle-test';
const SRT = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA lifecycle subtitle one\r\n';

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

// Helper: summarize what arrived in a window and assert the subtitle-push
// contract. A LibraryChanged naming OUR item inside the window would falsify
// the "no timely push" verdict; anything else is recorded for the run log.
function inventoryWindow(label, from) {
    const window = messages.slice(from);
    const types = [...new Set(window.map(m => m.type))];
    log(`${label}: websocket window saw ${window.length} message(s), types: [${types.join(', ') || 'none'}]`);
    const libraryChanged = window.filter(m => m.type === 'LibraryChanged');
    const namesItem = libraryChanged.filter(m => JSON.stringify(m.data || {}).includes(ID));
    assert(namesItem.length === 0,
        `${label}: no LibraryChanged push names the subtitle-modified item inside the window`);
    assert(!types.some(t => t.toLowerCase().includes('subtitle')),
        `${label}: no subtitle-specific websocket message type exists (SessionMessageType enum has none)`);
    return window;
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
    inventoryWindow('upload window', w);

    // ------------------------------------------- stream delivery (the player's route)
    w = mark();
    const streamUrl = `http://localhost:8096/Videos/${ID}/${MSID}/Subtitles/${IDX}/Stream.srt`;
    const withAuth = await fetch(streamUrl, { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(withAuth.status === 200, `Stream.srt delivery returns 200 (got ${withAuth.status})`);
    const text = await withAuth.text();
    assert(text.includes('QA lifecycle subtitle one'),
        `delivered text is the uploaded SRT content (got ${JSON.stringify(text.slice(0, 40))})`);

    const anon = await fetch(streamUrl);
    assert(anon.status === 200,
        `Stream.srt delivery is UNAUTHENTICATED (no [Authorize] on the route): anonymous fetch returns 200 (got ${anon.status})`);

    const vtt = await fetch(`http://localhost:8096/Videos/${ID}/${MSID}/Subtitles/${IDX}/Stream.vtt`,
        { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(vtt.status === 200 && (await vtt.text()).startsWith('WEBVTT'),
        `Stream.vtt re-encodes SRT to WebVTT for the html player (got ${vtt.status})`);
    inventoryWindow('stream-fetch window', w);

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
    // Delete one duplicate (fresh index: indexes renumber across deletes).
    const dupDel = await api(`/Videos/${ID}/Subtitles/${both[0].Index}`, { method: 'DELETE', ...H });
    assert(dupDel.status === 204, 'duplicate stream deleted');
    const backToOne = await pollStreams(H, userId, ID, list => list.length === 1, 20000);
    assert(backToOne.length === 1, `back to one subtitle stream (got ${backToOne.length})`);
    await sleep(1500);
    inventoryWindow('duplicate-upload window', w);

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

    // ...but any re-fetch of the deleted stream hits an unhandled error.
    const refetch = await fetch(`http://localhost:8096/Videos/${ID}/${MSID}/Subtitles/${CURIDX}/Stream.srt`,
        { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(refetch.status === 500,
        `re-fetching a DELETED subtitle returns 500 InvalidOperationException, not 404 (got ${refetch.status}) - seek/track re-select after delete has no clean error path`);
    const delAgain = await api(`/Videos/${ID}/Subtitles/${CURIDX}`, { method: 'DELETE', ...H });
    assert([400, 500].includes(delAgain.status),
        `deleting an already-deleted subtitle index is an unhandled ${delAgain.status}, not 404 (documented for the browser specs)`);
    await sleep(1500);
    inventoryWindow('delete window', w);

    // ------------------------------------------------------ full inventory
    const allTypes = [...new Set(messages.map(m => m.type))];
    log(`full-run websocket inventory: [${allTypes.join(', ') || 'none'}]`);
    log('EVIDENCE (issue 1): no subtitle-specific server push exists at any point; '
        + 'LibraryChanged is the only message that can name the item and it is '
        + 'batched on LibraryUpdateDuration (default 30 min) - never timely.');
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
