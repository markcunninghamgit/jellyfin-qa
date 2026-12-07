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
export async function uploadSubtitleViaApi(auth, itemId, srt = SRT) {
    const res = await api(`/Videos/${itemId}/Subtitles`, {
        method: 'POST', ...auth,
        body: {
            Language: 'en', Format: 'srt',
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
