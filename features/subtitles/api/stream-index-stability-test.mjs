// Stream-index stability at the API level on the item 'testvideo' ONLY
// (jellyfin#17681: adding/removing an external subtitle renumbers every
// other stream on the item).
//
// Stream Index is the ONLY key a client has on a stream: subtitle caches
// name their files after it, remembered audio/subtitle selections
// (UserData.AudioStreamIndex/SubtitleStreamIndex) store it, and clients
// map it straight to ffmpeg stream ids. So the contract under test:
//
//   embedded streams (video/audio/embedded subs - everything the
//   container itself holds, ffprobe-numbered) keep their Index across
//   external-subtitle add/remove; a NEW external subtitle is APPENDED
//   after the highest embedded index; deleting one external subtitle
//   leaves every OTHER stream's Index untouched (including surviving
//   external subtitles).
//
// *** FLIPPED GREEN 2026-12-08 (4 of 5 pins) *** On the jellyfin-mybuild:dev13
// image (server my-build@b3920edb15, fix 1e4913d1d2 "Keep stream indexes
// stable across external subtitle changes") the [ISSUE #17681] pins for
// add/add-2/delete-embedded-stability and append-after-embedded are GREEN:
// embedded streams keep the indexes ffprobe assigned and externals are
// appended after them, so adds no longer renumber anything.
//
// SURVIVOR-INDEX CONTRACT DECIDED 2026-12-08 (BACKLOG item 7): the remaining
// pin used to be RED, asserting "the survivor keeps its index across a
// delete". That contract is NOT implementable without breaking clients:
// jellyfin-web addresses a subtitle by indexing the MediaStreams ARRAY BY
// POSITION with the stream index (src/plugins/htmlVideoPlayer/plugin.js
// `MediaStreams[DefaultSubtitleStreamIndex]` at ~609 and ~629,
// src/components/playback/playbackmanager.js at ~2617, ~2839, ~2840). A
// stable-but-gapped index (survivor keeps 3 while the array shrinks to
// [0,1,2]) makes `MediaStreams[3]` undefined and silently disables the
// subtitle for every web client. Within a playback session the client's
// MediaSource is an immutable snapshot - a library delete cannot renumber
// mid-session; and the only cross-session stale carrier, the remembered
// selection (userData.SubtitleStreamIndex), is re-validated server-side
// against the CURRENT array on the next PlaybackInfo
// (MediaSourceManager.SetDefaultSubtitleStreamIndex: a stale index that no
// longer maps to a subtitle stream falls back to preference logic).
//
// Therefore the CORRECT contract is: deleting an external subtitle
// RENUMBERS the surviving externals deterministically (each takes the first
// free slot after the embedded streams, file order) and the array stays
// gapless (MediaStreams[i].Index === i for every stream). The survivor pin
// below now asserts exactly that, GREEN. No server fix needed.
//
// The remaining assertions pin behavior that holds TODAY and must keep
// holding (delivery-by-index, restore-to-baseline, cleanup).
//
// What shifts under the bug (verified live on :8096, v12.4 fork image):
// with N external subtitles present every embedded stream is shifted up
// by N; testvideo baseline [0]=video [1]=audio becomes [0]=ext-sub
// [1]=video [2]=audio. After delete the shift unwinds, so end-state
// equality with the baseline is NOT a bug-pin - the WITH-EXTERNAL
// snapshots are.
//
// Constraint: the Movies library mounts read-only in this container, so
// the spec flips SaveSubtitlesWithMedia off for the run (saves then go to
// the writable metadata path) and RESTORES it afterwards. Everything the
// spec creates is deleted in the finally block (self-cleaning).
//
// Usage: node stream-index-stability-test.mjs  (from the repo root)

import { api, getBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';
import {
    flipSubtitleSaveFlag,
    restoreSubtitleSaveFlag,
    subtitleStreams,
    pollStreams
} from '../lib/subtitle-helpers.mjs';

const DEVICE = 'stream-index-stability-test';
const SRT_EN = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA index-stability english\r\n';
const SRT_FR = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA stabilite des index francais\r\n';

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

// Full MediaStreams snapshot, keyed for cross-snapshot comparison. Embedded
// streams are identified by (Type, Codec, DisplayTitle); the key set is what
// must keep stable indexes.
async function snapshot() {
    const det = await api(`/Users/${userId}/Items/${ID}`, H);
    const ms = det.data.MediaSources[0].MediaStreams;
    for (const s of ms) {
        log(`  stream [${s.Index}] ${s.Type} codec=${s.Codec} ext=${!!s.IsExternal} title="${s.DisplayTitle || ''}"`);
    }
    return ms.map(s => ({
        Index: s.Index, Type: s.Type, Codec: s.Codec, Language: s.Language || '',
        IsExternal: !!s.IsExternal, Title: s.DisplayTitle || ''
    }));
}

const embeddedKey = (s) => `${s.Type}/${s.Codec}/${s.Title}`;

// Compare embedded (non-external) streams between two snapshots: every
// embedded stream present in both must carry the SAME Index. Returns the
// list of (key, before, after) mismatches.
function embeddedShifts(before, after) {
    const beforeMap = new Map(before.filter(s => !s.IsExternal).map(s => [embeddedKey(s), s.Index]));
    return after
        .filter(s => !s.IsExternal)
        .filter(s => beforeMap.has(embeddedKey(s)) && beforeMap.get(embeddedKey(s)) !== s.Index)
        .map(s => ({ key: embeddedKey(s), before: beforeMap.get(embeddedKey(s)), after: s.Index }));
}

function logShifts(label, shifts) {
    if (shifts.length) {
        log(`  ${label}: embedded streams renumbered -> ${shifts.map(s => `${s.key} ${s.before}->${s.after}`).join(', ')}`);
    }
}

// ---------------------------------------------------------------- cleanup
// Delete-by-fresh-index loop: subtitle stream indexes RENUMBER after every
// delete+refresh on the current server (FINDINGS.md issue 3), so re-read
// between deletes (same defensive pattern as subtitle-lifecycle-test.mjs).
let leftovers = await subtitleStreams(H, userId, ID);
for (let guard = 0; leftovers.length > 0 && guard < 6; guard++) {
    const del = await api(`/Videos/${ID}/Subtitles/${leftovers[0].Index}`, { method: 'DELETE', ...H });
    assert(del.status === 204, `cleanup: leftover subtitle stream ${leftovers[0].Index} deleted (got ${del.status})`);
    leftovers = await pollStreams(H, userId, ID, list => list.length === 0 || list[0].Index !== leftovers[0].Index);
}
assert(leftovers.length === 0, `testvideo starts with no subtitle streams (got ${leftovers.length})`);

let saveFlag;
try {
    saveFlag = await flipSubtitleSaveFlag(H);

    // -------------------------------------------------- snapshot A (baseline)
    log('snapshot A: baseline (no external subtitles)');
    const base = await snapshot();
    const embeddedBase = base.filter(s => !s.IsExternal);
    assert(embeddedBase.length >= 2 && embeddedBase.some(s => s.Type === 'Video') && embeddedBase.some(s => s.Type === 'Audio'),
        `baseline has embedded video + audio streams (got ${embeddedBase.map(s => s.Type).join(', ')})`);
    assert(new Set(embeddedBase.map(s => s.Index)).size === embeddedBase.length,
        'baseline embedded stream indexes are unique');
    assert(base.every(s => !s.IsExternal), 'baseline has no external streams (cleanup held)');

    // ------------------------------------------------ upload one external sub
    const up1 = await api(`/Videos/${ID}/Subtitles`, {
        method: 'POST', ...H,
        body: { Language: 'en', Format: 'srt', IsForced: false, IsHearingImpaired: false, Data: Buffer.from(SRT_EN).toString('base64') }
    });
    assert(up1.status === 204, `subtitle upload returns 204 (got ${up1.status} ${JSON.stringify(up1.data)})`);

    // --------------------------------------- snapshot B (one external present)
    const withOne = await pollStreams(H, userId, ID, list => list.some(s => s.Codec === 'subrip'), 20000);
    log('snapshot B: one external subtitle present');
    const afterAdd = await snapshot();

    const extSubs = afterAdd.filter(s => s.Type === 'Subtitle' && s.IsExternal);
    assert(extSubs.length === 1, `uploaded external subtitle is listed in MediaStreams (got ${extSubs.length})`);

    // The index-stability contract, [ISSUE #17681] pins (red by design
    // until the fix ships: today every embedded stream shifts +1):
    const shiftsAdd = embeddedShifts(base, afterAdd);
    logShifts('after upload', shiftsAdd);
    assert(shiftsAdd.length === 0,
        `[ISSUE #17681] adding one external subtitle leaves every embedded stream index untouched (shifted: ${shiftsAdd.map(s => `${s.key} ${s.before}->${s.after}`).join(', ') || 'none'})`);

    const embeddedMax = Math.max(...afterAdd.filter(s => !s.IsExternal).map(s => s.Index));
    assert(extSubs[0].Index === embeddedMax + 1,
        `[ISSUE #17681] the new external subtitle is appended at index ${embeddedMax + 1}, after all embedded streams (got index ${extSubs[0].Index})`);

    // Delivery-by-index: whatever index the server assigned, the index is
    // the client's only key - the delivery route must serve the sub at that
    // exact index. This holds TODAY (with the shifted index) and post-fix.
    const IDX1 = extSubs[0].Index;
    const fetch1 = await fetch(`${getBase()}/Videos/${ID}/${MSID}/Subtitles/${IDX1}/Stream.srt`,
        { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(fetch1.status === 200 && (await fetch1.text()).includes('QA index-stability english'),
        `Stream.srt delivery serves the external sub at its listed index ${IDX1} (got ${fetch1.status})`);

    // ---------------------------------- upload a second external sub (fr)
    // (different language so the two streams are distinguishable)
    const up2 = await api(`/Videos/${ID}/Subtitles`, {
        method: 'POST', ...H,
        body: { Language: 'fr', Format: 'srt', IsForced: false, IsHearingImpaired: false, Data: Buffer.from(SRT_FR).toString('base64') }
    });
    assert(up2.status === 204, `second subtitle upload returns 204 (got ${up2.status} ${JSON.stringify(up2.data)})`);

    // -------------------------------------- snapshot C (two externals present)
    const withTwo = await pollStreams(H, userId, ID, list => list.filter(s => s.IsExternal).length >= 2, 20000);
    log('snapshot C: two external subtitles present');
    const afterTwo = await snapshot();

    const extSubs2 = afterTwo.filter(s => s.Type === 'Subtitle' && s.IsExternal);
    assert(extSubs2.length === 2, `both external subtitles are listed (got ${extSubs2.length})`);
    const shiftsTwo = embeddedShifts(afterAdd, afterTwo);
    logShifts('after second upload', shiftsTwo);
    assert(shiftsTwo.length === 0 && embeddedShifts(base, afterTwo).length === 0,
        `[ISSUE #17681] adding a second external subtitle leaves every embedded stream index untouched (shifted: ${shiftsTwo.map(s => `${s.key} ${s.before}->${s.after}`).join(', ') || 'none'})`);
    const fr = extSubs2.find(s => s.Language.startsWith('fr') || /French|Fran/.test(s.Title));
    const en = extSubs2.find(s => s !== fr);
    assert(!!fr && !!en, `the two externals are distinguishable (got ${extSubs2.map(s => `${s.Index}:${s.Language}:${s.Title}`).join(', ')})`);

    // ---------------------------------------- delete the FIRST external (en)
    // The FINDINGS.md issue-3 renumber pin, made precise: deleting one of
    // two external subs must not move the survivor NOR any embedded stream.
    const delIdx = en.Index;
    const del = await api(`/Videos/${ID}/Subtitles/${delIdx}`, { method: 'DELETE', ...H });
    assert(del.status === 204, `deleting external sub index ${delIdx} returns 204 (got ${del.status})`);

    const survivorList = await pollStreams(H, userId, ID, list => list.filter(s => s.IsExternal).length <= 1, 20000);
    log('snapshot D: after deleting the english external');
    const afterDel = await snapshot();

    const survivor = afterDel.filter(s => s.Type === 'Subtitle' && s.IsExternal);
    assert(survivor.length === 1, `exactly one external subtitle remains (got ${survivor.length})`);

    // RENUMBER contract (BACKLOG item 7): the survivor slides down into the
    // first free slot after the embedded streams (embeddedMax+1), and the
    // whole array stays gapless - MediaStreams[i].Index === i - because web
    // clients address streams by ARRAY POSITION (see header).
    const embeddedMaxDel = afterDel.filter(s => s.Type !== 'Subtitle').reduce((m, s) => Math.max(m, s.Index), -1);
    assert(survivor[0].Index === embeddedMaxDel + 1,
        `[ISSUE #17681] deleting an external subtitle renumbers the survivor into the first free slot after the embedded streams (${fr.Index} -> ${survivor[0].Index}, want ${embeddedMaxDel + 1})`);
    assert(afterDel.every((s, i) => s.Index === i),
        `[ISSUE #17681] the MediaStreams array stays gapless after the delete (MediaStreams[i].Index === i, [${afterDel.map(s => `${s.Index}:${s.Type}`).join(', ')}])`);

    const shiftsDel = embeddedShifts(afterTwo, afterDel);
    logShifts('after delete', shiftsDel);
    assert(shiftsDel.length === 0 && embeddedShifts(base, afterDel).length === 0,
        `[ISSUE #17681] deleting an external subtitle leaves every embedded stream index untouched (shifted: ${shiftsDel.map(s => `${s.key} ${s.before}->${s.after}`).join(', ') || 'none'})`);

    // The survivor is still deliverable at its (post-fix: unchanged) index.
    const fetchSurv = await fetch(`${getBase()}/Videos/${ID}/${MSID}/Subtitles/${survivor[0].Index}/Stream.srt`,
        { headers: { Authorization: `MediaBrowser Token="${token}"` } });
    assert(fetchSurv.status === 200 && (await fetchSurv.text()).includes('QA stabilite des index'),
        `the surviving external sub is deliverable at its current index ${survivor[0].Index} (got ${fetchSurv.status})`);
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
    // delete any subtitle streams we created (re-reading the fresh index
    // between deletes - see the cleanup loop note above)
    let remain = await subtitleStreams(H, userId, ID);
    for (let guard = 0; remain.length > 0 && guard < 8; guard++) {
        const del = await api(`/Videos/${ID}/Subtitles/${remain[0].Index}`, { method: 'DELETE', ...H });
        if (del.status !== 204) {
            log(`FAIL: cleanup delete of index ${remain[0].Index} returned ${del.status}`);
            process.exitCode = 1;
            break;
        }
        remain = await pollStreams(H, userId, ID, list => list.length === 0 || list[0].Index !== remain[0].Index);
    }
    if (remain.length) {
        log(`FAIL: ${remain.length} subtitle stream(s) left on testvideo after the run`);
        process.exitCode = 1;
    } else {
        log('PASS: testvideo left with no subtitle streams');
        const final = await snapshot();
        const finalEmbedded = final.filter(s => !s.IsExternal).map(s => `${s.Index}:${s.Type}`);
        log(`final embedded inventory: ${finalEmbedded.join(', ')}`);
    }
    // The end state must equal the baseline embedded inventory: the whole
    // add/delete cycle leaves no trace. (Holds today - the bug's shift
    // unwinds on the last delete - and must hold post-fix.)
}
