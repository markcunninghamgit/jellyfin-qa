/**
 * Subtitle-editor helpers for driving the Jellyfin web client with
 * Playwright, plus node-side REST wrappers on top of lib/api.mjs and the
 * subtitle api-spec helpers (save-flag flip, stream listing).
 *
 * Everything here targets 'testvideo' ONLY - never 'longvideo' (it is the
 * campaign movie; subtitle writes would corrupt campaign state).
 */

export { BASE, login } from '../../../lib/browser/helpers.mjs';
import { api } from '../../../lib/api.mjs';
export { api, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';
import { subtitleStreams } from '../lib/subtitle-helpers.mjs';
export {
    flipSubtitleSaveFlag,
    restoreSubtitleSaveFlag,
    subtitleStreams
} from '../lib/subtitle-helpers.mjs';

/** A minimal valid SRT body (CRLF like the api specs use). */
export const SRT = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA browser subtitle\r\n';

/** Node-side auth; returns { token, userId, deviceId }. */
export async function authAs(username, password, deviceId) {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId,
        body: { Username: username, Pw: password }
    });
    if (res.status !== 200) throw new Error(`auth as ${username} failed: ${res.status}`);
    return { token: res.data.AccessToken, userId: res.data.User.Id, deviceId };
}

/** The 'testvideo' movie id (admin view). Fails if it is missing. */
export async function getTestVideoId(auth) {
    const res = await api('/Items?recursive=true&searchTerm=testvideo&includeItemTypes=Movie', auth);
    const item = (res.data.Items || []).find(i => i.Name === 'testvideo');
    if (!item) throw new Error('testvideo not found');
    return item.Id;
}

/** External subtitle streams only (the ones the editor shows a delete button for). */
export function externalStreams(streams) {
    return (streams || []).filter(s => s.Type === 'Subtitle' && s.Path);
}

/**
 * Deletes external subtitle streams until the count is back to `keep`.
 * Indexes renumber after every delete, so re-fetch between deletes.
 */
export async function trimExternalSubtitles(auth, userId, itemId, keep) {
    for (let i = 0; i < 10; i++) {
        const streams = externalStreams(await subtitleStreams(auth, userId, itemId));
        if (streams.length <= keep) return streams;
        const last = streams[streams.length - 1];
        const res = await api(`/Videos/${itemId}/Subtitles/${last.Index}`, {
            method: 'DELETE', ...auth
        });
        if (res.status !== 204) throw new Error(`subtitle delete returned ${res.status}`);
    }
    throw new Error('could not trim external subtitles back to baseline');
}

/** Uploads an SRT via the REST API (the "other session" of the live-refresh test). */
export async function uploadSubtitleViaApi(auth, itemId, srt = SRT, language = 'en') {
    const res = await api(`/Videos/${itemId}/Subtitles`, {
        method: 'POST', ...auth,
        body: {
            Language: language, Format: 'srt',
            IsForced: false, IsHearingImpaired: false,
            Data: Buffer.from(srt).toString('base64')
        }
    });
    if (res.status !== 204) throw new Error(`api subtitle upload returned ${res.status}`);
}

/** Flips a user's EnableSubtitleManagement policy (admin call). */
export async function setSubtitleManagement(adminAuth, userId, enabled) {
    const user = await api(`/Users/${userId}`, adminAuth);
    const policy = { ...user.data.Policy, EnableSubtitleManagement: enabled };
    const res = await api(`/Users/${userId}/Policy`, { method: 'POST', ...adminAuth, body: policy });
    if (res.status !== 204) throw new Error(`policy flip returned ${res.status}`);
}

/**
 * A multi-cue SRT spanning `spanSec` seconds of the video: one cue of
 * `cueLen`s every `gap`s (cue k covers [k*gap, k*gap+cueLen]) with text
 * `QA-MIDDEL-CUE-{k+1}` - the mid-deletion spec seeks into specific windows
 * and asserts the exact cue it lands in.
 */
export function srtSpanning(spanSec, gap = 8, cueLen = 6) {
    const fmt = (s) => {
        const h = String(Math.floor(s / 3600)).padStart(2, '0');
        const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
        const sec = String(Math.floor(s % 60)).padStart(2, '0');
        return `${h}:${m}:${sec},000`;
    };
    const cues = [];
    for (let t = 0; t + cueLen <= spanSec; t += gap) {
        cues.push(`${cues.length + 1}\r\n${fmt(t)} --> ${fmt(t + cueLen)}\r\nQA-MIDDEL-CUE-${cues.length + 1}\r\n`);
    }
    return cues.join('\r\n');
}

/**
 * Deletes one subtitle stream by index through a REST session - the
 * "second admin session" of the mid-deletion spec (a different deviceId than
 * the playing browser, so it is a genuinely separate session server-side).
 */
export async function deleteSubtitleViaApi(auth, itemId, index) {
    const res = await api(`/Videos/${itemId}/Subtitles/${index}`, {
        method: 'DELETE', ...auth
    });
    if (res.status !== 204) throw new Error(`subtitle delete returned ${res.status}`);
}

/**
 * Summons the playback OSD and opens the subtitle track menu; returns the
 * menu items locator. The button only exists when the player has subtitle
 * tracks (index.js updateNowPlayingInfo toggles .hide on .btnSubtitles).
 */
export async function openSubtitleMenu(page) {
    await page.mouse.move(640, 640);
    await page.locator('.btnSubtitles').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('.btnSubtitles').click();
    const items = page.locator('.actionSheetMenuItem');
    await items.first().waitFor({ timeout: 10_000 });
    return items;
}

/** Native text-track state of the playing video: modes, cue counts, active cue texts. */
export async function textTrackState(page) {
    return page.evaluate(() => {
        const video = document.querySelector('video');
        if (!video) return null;
        const tracks = Array.from(video.textTracks);
        const showing = tracks.filter(t => t.mode === 'showing');
        return {
            modes: tracks.map(t => t.mode),
            cueCount: showing.reduce((n, t) => n + t.cues.length, 0),
            activeText: showing.flatMap(t => Array.from(t.activeCues || []).map(c => c.text))
        };
    });
}

/** Seeks the playing video (same style as the resume specs). */
export async function seekTo(page, seconds) {
    await page.evaluate((s) => {
        const v = document.querySelector('video');
        if (!v) throw new Error('no video element');
        v.currentTime = s;
    }, seconds);
}

/**
 * Opens the subtitle editor through the real UI: details page -> "More"
 * commands button -> "Edit subtitles". Requires the user to pass the
 * EnableSubtitleManagement||IsAdministrator gate (the context menu is
 * already policy-gated; the editor itself has no other entry point).
 */
export async function openSubtitleEditor(page, itemId, base) {
    await page.goto(`${base}/web/#/details?id=${itemId}`);
    const more = page.locator('.btnMoreCommands');
    await more.waitFor({ timeout: 30_000 });
    await more.click();

    const editItem = page.locator('.actionSheetMenuItem').filter({ hasText: 'Edit subtitles' });
    await editItem.waitFor({ timeout: 10_000 });
    await editItem.click();

    const dialog = page.locator('.subtitleEditorDialog');
    await dialog.waitFor({ timeout: 15_000 });
    return dialog;
}
