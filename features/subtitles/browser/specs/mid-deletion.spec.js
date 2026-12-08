const { test, expect } = require('@playwright/test');
const {
    BASE, login, authAs, getTestVideoId,
    externalStreams, subtitleStreams, trimExternalSubtitles,
    uploadSubtitleViaApi, deleteSubtitleViaApi, srtSpanning,
    openSubtitleMenu, textTrackState, seekTo
} = require('../helpers.mjs');
const { playMovie, isPlaying } = require('../../../../lib/browser/helpers.mjs');

// Issue-3 browser spec (BACKLOG item 2): deleting a subtitle that is IN USE
// during playback. Pairs with the API contract in
// features/subtitles/api/subtitle-lifecycle-test.mjs:
//   - the html player fetches external text subs ONCE (DeliveryUrl .js ->
//     {TrackEvents}) and renders them from an in-memory TextTrack, so a
//     client that already fetched keeps rendering after the server deletes
//     the file;
//   - the re-fetch of a deleted stream now 404s (server 52fec395: was 500);
//   - the delivery route is unauthenticated and stream indexes renumber
//     across deletes (the api spec pins both).
//
// What this spec pins on 'testvideo' ONLY (never 'longvideo'):
//   1. mid-playback delete from a SECOND admin session: cues already
//      fetched keep rendering, a seek still works, the player does not
//      crash or hang;
//   2. re-selecting the dead track from the still-open (stale) OSD menu
//      re-fetches the delivery URL -> 404. The failure handling is asserted
//      precisely: originally the 404 surfaced as an unhandled promise
//      rejection and the track silently died ([PINNED-BUG], now FIXED by the
//      web subtitle-track-errors branch): the fetch chain now has a .catch
//      that disables the track, keeps playback running and toasts the error.
//      The [FIXED] block below pins that contract.
//   3. a fresh playback session started after the delete no longer lists
//      the track (the subtitle button hides with zero streams).
//
// NOTE: never run while a chaos campaign holds the server - check
// `ps aux | grep run-campaign` first. Every test trims testvideo back to its
// external-subtitle baseline and restores SaveSubtitlesWithMedia.

// The Movies library mounts read-only, so uploads only succeed with
// SaveSubtitlesWithMedia=false; every upload test flips it and restores it
// (same contract as the editor spec / api specs).
async function withSaveFlag(auth, fn) {
    const { flipSubtitleSaveFlag, restoreSubtitleSaveFlag } = require('../helpers.mjs');
    const capture = await flipSubtitleSaveFlag(auth);
    try {
        return await fn();
    } finally {
        await restoreSubtitleSaveFlag(auth, capture);
    }
}

test('mid-playback delete keeps cached cues rendering, survives a seek, and the re-fetch 404 is pinned precisely', async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'mid-deletion-spec-admin');
    const itemId = await getTestVideoId(admin);
    // the SECOND session that performs the deletion (separate deviceId =
    // separate server session from the playing browser)
    const second = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'mid-deletion-spec-second');

    await withSaveFlag(admin, async () => {
        const baseline = externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length;

        // testvideo is 120s; cover it with one cue every 8s (6s each), so
        // wherever playback starts a cue window is close and a seek into a
        // window asserts the EXACT cue that should be active.
        const srt = srtSpanning(120);
        await uploadSubtitleViaApi(admin, itemId, srt);
        await expect
            .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                { timeout: 20_000 })
            .toBe(baseline + 1);
        const streams = externalStreams(await subtitleStreams(admin, admin.userId, itemId));
        const track = streams[streams.length - 1];
        expect(track.IsExternal).toBeTruthy();

        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            // evidence collectors: every /Subtitles/ delivery fetch, page
            // errors, and in-page unhandled promise rejections.
            const deliveryFetches = [];
            page.on('response', (r) => {
                if (r.url().includes('/Subtitles/')) {
                    deliveryFetches.push({ url: r.url(), status: r.status() });
                }
            });
            const pageErrors = [];
            page.on('pageerror', (e) => pageErrors.push(String(e)));
            const consoleErrors = [];
            page.on('console', (m) => {
                if (m.type() === 'error') consoleErrors.push(m.text());
            });

            await login(page, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            await page.evaluate(() => {
                window.__qaUnhandled = [];
                window.addEventListener('unhandledrejection', (e) => {
                    window.__qaUnhandled.push(String(e.reason));
                });
            });

            await playMovie(page, 'testvideo', 'solo', BASE);
            await expect.poll(async () => await isPlaying(page), { timeout: 30_000 }).toBe(true);

            // Select the external track through the real OSD menu.
            const items = await openSubtitleMenu(page);
            await items.filter({ hasText: 'SUBRIP' }).first().click();
            await expect(page.locator('.actionSheetMenuItem')).toHaveCount(0, { timeout: 10_000 });

            // The player fetched the track (DeliveryUrl .js -> 200) and is
            // rendering cues from the in-memory TextTrack.
            await expect
                .poll(() => deliveryFetches.filter(f => f.status === 200).length, { timeout: 20_000 })
                .toBeGreaterThan(0);
            await expect
                .poll(async () => (await textTrackState(page))?.cueCount, { timeout: 20_000 })
                .toBeGreaterThan(0);
            // cue rendering is live: within one cue window an active cue
            // carries our marker (max wait covers the 2s gap between cues)
            await expect
                .poll(async () => ((await textTrackState(page))?.activeText || []).join('|'), { timeout: 15_000 })
                .toContain('QA-MIDDEL-CUE-');
            const fetchesBeforeDelete = deliveryFetches.length;
            const cuesBeforeDelete = (await textTrackState(page)).cueCount;
            expect(cuesBeforeDelete).toBeGreaterThan(0);

            // --- DELETE from the second admin session, mid-playback ---
            await deleteSubtitleViaApi(second, itemId, track.Index);
            // server truth: the stream is gone from MediaStreams immediately
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(baseline);

            // The client was already fetched: cached cues keep rendering,
            // no re-fetch happened (the delete triggers no player traffic).
            await new Promise(r => setTimeout(r, 2000));
            expect(deliveryFetches.length).toBe(fetchesBeforeDelete);
            const afterDelete = await textTrackState(page);
            expect(afterDelete.cueCount).toBe(cuesBeforeDelete);

            // A seek still works and lands on the EXACT cached cue: t=60s
            // is inside window [56,62] = cue 8.
            await seekTo(page, 60);
            await expect
                .poll(async () => ((await textTrackState(page))?.activeText || []).join('|'), { timeout: 15_000 })
                .toContain('QA-MIDDEL-CUE-8');
            const pos = await isPlaying(page);
            expect(pos).toBe(true);

            // --- Re-fetch path: re-select the dead track from the stale menu ---
            // The OSD menu is built from the player's cached media source, so
            // the deleted stream is still listed (FINDINGS issue 2: stale
            // menu, no push ever tells the player the track died).
            const stale = await openSubtitleMenu(page);
            await expect(stale.filter({ hasText: 'SUBRIP' }).first()).toBeVisible();
            // switch OFF first so re-selecting re-runs the full render path
            await stale.filter({ hasText: 'Off' }).first().click();
            await expect(page.locator('.actionSheetMenuItem')).toHaveCount(0, { timeout: 10_000 });

            const again = await openSubtitleMenu(page);
            await again.filter({ hasText: 'SUBRIP' }).first().click();
            await expect(page.locator('.actionSheetMenuItem')).toHaveCount(0, { timeout: 10_000 });

            // The delivery re-fetch hits the FIXED contract: 404 (was 500).
            await expect
                .poll(() => deliveryFetches.filter(f => f.url.includes('/Subtitles/') && f.status === 404).length,
                    { timeout: 20_000 })
                .toBeGreaterThan(0);

            // [FIXED] The 404 is now HANDLED (web fix 5813f98efa,
            // subtitle-track-errors branch, shipped in my-build 9fda36ea87):
            // renderTracksEvents' fetch chain has a .catch that disables the
            // half-initialized track, keeps playback running, and toasts the
            // generic error. Assert the fixed contract precisely - this block
            // was [PINNED-BUG] asserting the silent-death behavior and flipped
            // when the fix shipped.
            // a) NO unhandled promise rejection (the .catch is load-bearing)
            await new Promise(r => setTimeout(r, 2000));
            expect(await page.evaluate(() => window.__qaUnhandled.length)).toBe(0);
            // b) the failure was handled by OUR catch: its console.error is on the page
            expect(pageErrors.length).toBe(0);
            expect(consoleErrors.some(m => m.includes('error loading subtitle track'))).toBe(true);
            // c) the user is told: the error toast is shown
            await expect
                .poll(async () => await page.locator('.toastVisible').count(), { timeout: 10_000 })
                .toBeGreaterThan(0);
            // d) the player did NOT crash or hang: video still plays
            await expect.poll(async () => await isPlaying(page), { timeout: 15_000 }).toBe(true);
            // e) the track was DISABLED explicitly (not left half-initialized):
            //    no showing tracks and a disabled mode on the track list
            const fixedState = await textTrackState(page);
            expect(fixedState.cueCount).toBe(0);
            expect(fixedState.modes).toContain('disabled');
            // f) a seek into a cue window renders nothing (the dead track is off)
            await seekTo(page, 65); // inside window [64,70] = cue 9
            await new Promise(r => setTimeout(r, 3000));
            const deadState = await textTrackState(page);
            expect((deadState?.activeText || []).join('|')).not.toContain('QA-MIDDEL-CUE-');

            // Evidence for the FIXED behavior.
            console.log('QA mid-deletion evidence:', JSON.stringify({
                deliveryFetches,
                consoleErrors,
                pageErrors
            }, null, 2));
        } finally {
            // belt and braces: never leave testvideo with extra subtitle files
            await trimExternalSubtitles(admin, admin.userId, itemId, baseline);
            await context.close();
        }
    });
});

test('a fresh playback session after the delete no longer lists the track', async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'mid-deletion-spec-admin');
    const itemId = await getTestVideoId(admin);
    const second = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'mid-deletion-spec-second');

    await withSaveFlag(admin, async () => {
        const baseline = externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length;
        await uploadSubtitleViaApi(admin, itemId, srtSpanning(120));
        await expect
            .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                { timeout: 20_000 })
            .toBe(baseline + 1);

        // session A plays with the track listed in its OSD menu...
        const contextA = await browser.newContext();
        const pageA = await contextA.newPage();
        try {
            await login(pageA, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            await playMovie(pageA, 'testvideo', 'solo', BASE);
            await expect.poll(async () => await isPlaying(pageA), { timeout: 30_000 }).toBe(true);
            const items = await openSubtitleMenu(pageA);
            await expect(items.filter({ hasText: 'SUBRIP' }).first()).toBeVisible();

            // ...the second admin session deletes it mid-playback...
            const streams = externalStreams(await subtitleStreams(admin, admin.userId, itemId));
            await deleteSubtitleViaApi(second, itemId, streams[streams.length - 1].Index);
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(baseline);
        } finally {
            await contextA.close();
        }

        // ...and a FRESH session started afterwards does not list the track:
        // with zero subtitle streams updateNowPlayingInfo keeps .btnSubtitles
        // hidden, so the OSD offers no subtitle menu at all. (Summon the OSD
        // first - .btnPause visible proves the OSD is up, so the button being
        // invisible is the hidden class, not the auto-hidden OSD.)
        const contextB = await browser.newContext();
        const pageB = await contextB.newPage();
        try {
            await login(pageB, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            await playMovie(pageB, 'testvideo', 'solo', BASE);
            await expect.poll(async () => await isPlaying(pageB), { timeout: 30_000 }).toBe(true);
            await pageB.mouse.move(640, 640);
            await pageB.locator('.btnPause').first().waitFor({ state: 'visible', timeout: 15_000 });
            await expect(pageB.locator('.btnSubtitles')).toBeHidden();
        } finally {
            await trimExternalSubtitles(admin, admin.userId, itemId, baseline);
            await contextB.close();
        }
    });
});
