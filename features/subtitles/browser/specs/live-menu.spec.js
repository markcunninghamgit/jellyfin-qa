const { test, expect } = require('@playwright/test');
const {
    BASE, login, authAs, getTestVideoId,
    externalStreams, subtitleStreams, trimExternalSubtitles,
    uploadSubtitleViaApi, deleteSubtitleViaApi, srtSpanning,
    openSubtitleMenu, flipSubtitleSaveFlag, restoreSubtitleSaveFlag
} = require('../helpers.mjs');
const { playMovie, isPlaying } = require('../../../../lib/browser/helpers.mjs');

// The user's live-update report against the real server: they download a
// subtitle in one session while another session has the EPISODE open (the
// player), and nothing updates without a reload. The server broadcasts
// SubtitleChanged to every connected user session (52fec395), and the
// subtitle EDITOR consumes it - but the PLAYER does not: its subtitle button
// visibility and menu contents come from the media source cached in
// streamInfo at play start (playbackmanager.subtitleTracks ->
// getPlayerData(player).streamInfo.mediaSource.MediaStreams), so tracks
// added or removed while the player is open never appear until the page is
// reloaded.
//
// This spec pins the PLAYER-side live-update contract, covering the exact
// report (episode started with NO subtitles, download completes, the
// subtitle affordance must appear) and the general add/remove cases:
//   1. zero-baseline playback: the subtitle button is hidden; when the
//      first subtitle appears (second-session upload - the same
//      SubtitleChanged path a completed remote download takes), the button
//      appears WITHOUT a reload and its menu lists the track;
//   2. one-baseline playback: a second-session upload appears in the
//      reopened menu; a second-session delete removes it again.
//
// NOTE: never run while a chaos campaign holds the server - check
// `ps aux | grep run-campaign` first. Uses testvideo ONLY; trims itself
// back to its external-subtitle baseline.

async function withSaveFlag(auth, fn) {
    const capture = await flipSubtitleSaveFlag(auth);
    try {
        return await fn();
    } finally {
        await restoreSubtitleSaveFlag(auth, capture);
    }
}

async function closeMenu(page) {
    // Escape does NOT close Jellyfin's action sheet (verified: the sheet
    // stays open and intercepts the next click) - select Off instead, which
    // closes it deterministically, and fail loudly if it does not.
    await page.locator('.actionSheetMenuItem').filter({ hasText: 'Off' }).first().click();
    await page.locator('.actionSheetMenuItem').first()
        .waitFor({ state: 'detached', timeout: 10_000 });
}

test('the subtitle button appears live when the first subtitle arrives mid-playback', async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'live-menu-spec-1a');
    const itemId = await getTestVideoId(admin);
    const second = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'live-menu-spec-1b');

    await withSaveFlag(admin, async () => {
        // zero-baseline is a precondition: no external subtitle tracks now
        const baseline = externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length;
        expect(baseline).toBe(0);

        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await login(page, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            await playMovie(page, 'testvideo', 'solo', BASE);
            await expect.poll(async () => await isPlaying(page), { timeout: 30_000 }).toBe(true);

            // no subtitle tracks: the OSD hides the subtitle button entirely
            await expect(page.locator('.btnSubtitles')).toBeHidden();

            // a subtitle appears from the SECOND session (a completed remote
            // download takes this same SubtitleChanged path)
            await uploadSubtitleViaApi(second, itemId, srtSpanning(120));
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(1);

            // the button must appear WITHOUT a reload (the player's cached
            // media source is stale until the SubtitleChanged handler
            // refreshes it). This is the pinned gap.
            // 13.0 line: the upstream OSD idle-hide (hideMainOsdControls ->
            // .videoOsdBottom-hidden, unchanged v12.4 -> 13.0) hides the whole
            // controls bar while the player settles, so a bare isVisible()
            // poll races the OSD hide, not the feature. Summon the OSD like
            // a user would while polling: the contract is the button appears
            // without a reload, which holds (hide class lifted in <= 2 s).
            await expect
                .poll(async () => {
                    await page.mouse.move(640, 640);
                    return await page.locator('.btnSubtitles').isVisible();
                }, { timeout: 20_000 })
                .toBe(true);

            // and the reopened menu offers the new track
            const items = await openSubtitleMenu(page);
            await expect(items.filter({ hasText: 'SUBRIP' })).toHaveCount(1);
            await closeMenu(page);

            expect(await isPlaying(page)).toBe(true);
        } finally {
            await trimExternalSubtitles(admin, admin.userId, itemId, 0);
            await context.close();
        }
    });
});

test('the playing session\'s subtitle menu live-updates on add and remove from another session', async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'live-menu-spec-2a');
    const itemId = await getTestVideoId(admin);
    const second = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'live-menu-spec-2b');

    await withSaveFlag(admin, async () => {
        const baseline = externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length;
        expect(baseline).toBe(0);

        // one track BEFORE playback starts, so the menu has a baseline entry
        // and the button is visible from the start
        await uploadSubtitleViaApi(admin, itemId, srtSpanning(120));
        await expect
            .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                { timeout: 20_000 })
            .toBe(1);

        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await login(page, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            await playMovie(page, 'testvideo', 'solo', BASE);
            await expect.poll(async () => await isPlaying(page), { timeout: 30_000 }).toBe(true);

            // baseline menu: exactly one SUBRIP entry; close it again
            let items = await openSubtitleMenu(page);
            await expect(items.filter({ hasText: 'SUBRIP' })).toHaveCount(1);
            const menuBaseline = 1;
            await closeMenu(page);

            // --- add: second session uploads one more
            await uploadSubtitleViaApi(second, itemId, srtSpanning(120));
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(2);

            // the FIRST session's menu, reopened WITHOUT any reload, must
            // list the new track (pinned gap: the play-time snapshot is
            // stale until the player consumes SubtitleChanged)
            await expect
                .poll(async () => {
                    items = await openSubtitleMenu(page);
                    const n = await items.filter({ hasText: 'SUBRIP' }).count();
                    if (n === menuBaseline) await closeMenu(page);
                    return n;
                }, { timeout: 20_000 })
                .toBeGreaterThan(menuBaseline);
            await closeMenu(page);

            // --- remove: second session deletes the track it added
            const streams = externalStreams(await subtitleStreams(admin, admin.userId, itemId));
            const track = streams[streams.length - 1];
            await deleteSubtitleViaApi(second, itemId, track.Index);
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(1);

            // the reopened menu must no longer offer the deleted track
            await expect
                .poll(async () => {
                    items = await openSubtitleMenu(page);
                    const n = await items.filter({ hasText: 'SUBRIP' }).count();
                    if (n > 1) await closeMenu(page);
                    return n;
                }, { timeout: 20_000 })
                .toBeLessThanOrEqual(menuBaseline);
            await closeMenu(page);

            // the player was never reloaded: video played throughout
            expect(await isPlaying(page)).toBe(true);
        } finally {
            await trimExternalSubtitles(admin, admin.userId, itemId, 0);
            await context.close();
        }
    });
});
