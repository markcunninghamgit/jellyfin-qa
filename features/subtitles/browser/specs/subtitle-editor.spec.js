const { test, expect } = require('@playwright/test');
const {
    BASE, SRT, api, login, authAs, getTestVideoId,
    externalStreams, subtitleStreams, trimExternalSubtitles,
    uploadSubtitleViaApi, setSubtitleManagement,
    openSubtitleEditor,
    flipSubtitleSaveFlag, restoreSubtitleSaveFlag
} = require('../helpers.mjs');

// Subtitle editor browser specs - the real-UI half of the subtitle triage
// (features/subtitles/FINDINGS.md; the REST contracts are pinned by
// features/subtitles/api/subtitle-lifecycle-test.mjs and
// subtitle-permissions-test.mjs).
//
//  1. the editor loads through the real UI ("Edit subtitles" on the details
//     page) and upload + delete work from the dialog on 'testvideo' ONLY
//     (never 'longvideo' - it belongs to the chaos campaigns);
//  2. a 403 remote download/search attempt as a non-admin surfaces an error
//     toast and releases the loading overlay instead of hanging it
//     (subtitleeditor.js downloadRemoteSubtitles/searchForSubtitles had no
//     .catch - the "spinner to nowhere" from the user report);
//  3. the open editor's list refreshes when the server pushes
//     SubtitleChanged (upload from another session).
//
// NOTE: never run while a chaos campaign holds the server - check
// `ps aux | grep run-campaign` first, and clean up uploaded subtitles
// afterwards (each test trims itself back to its baseline).

// The Movies library mounts read-only, so uploads only succeed with
// SaveSubtitlesWithMedia=false; every upload test flips it and restores it
// (same contract as the api specs).
async function withSaveFlag(auth, fn) {
    const capture = await flipSubtitleSaveFlag(auth);
    try {
        return await fn();
    } finally {
        await restoreSubtitleSaveFlag(auth, capture);
    }
}

test('editor loads from the UI and upload/delete work on testvideo', async ({ browser }) => {
    test.setTimeout(150_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'subtitle-editor-spec-admin');
    const itemId = await getTestVideoId(admin);

    await withSaveFlag(admin, async () => {
        const baseline = externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length;

        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await login(page, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            const editor = await openSubtitleEditor(page, itemId, BASE);

            // The editor dialog is up: subtitle list container, language
            // select and the upload button are all present. (The list is
            // hidden while the item has no subtitles - visibility is only
            // asserted after the upload adds one.)
            await expect(editor.locator('.subtitleList')).toBeAttached();
            await expect(editor.locator('#selectLanguage')).toBeVisible();
            await expect(editor.locator('.btnOpenUploadMenu')).toBeVisible();

            // Upload through the real uploader dialog (English, so the new
            // row reads "English - SUBRIP - External"; the languages load
            // asynchronously, wait for the option to exist - options inside
            // a closed <select> are never "visible").
            await editor.locator('#selectLanguage option[value="eng"]')
                .first().waitFor({ state: 'attached', timeout: 10_000 });
            await editor.locator('#selectLanguage').selectOption('eng');
            await editor.locator('.btnOpenUploadMenu').click();

            const uploader = page.locator('.subtitleUploaderDialog');
            await uploader.waitFor({ timeout: 10_000 });
            await uploader.locator('#uploadSubtitle')
                .setInputFiles({ name: 'qa-upload.srt', mimeType: 'text/plain', buffer: Buffer.from(SRT) });
            await expect(uploader.locator('#fldUpload')).toBeVisible();
            await uploader.locator('.uploadSubtitleForm button[type="submit"]').click();

            // The uploader closes and the editor list shows the new stream.
            await expect(uploader).toHaveCount(0, { timeout: 20_000 });
            const rows = editor.locator('.subtitleList .listItem');
            await expect
                .poll(async () => await rows.count(), { timeout: 30_000 })
                .toBe(baseline + 1);
            await expect(rows.filter({ hasText: 'SUBRIP' }).first()).toBeVisible();

            // ...and the server agrees (external stream added).
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(baseline + 1);

            // Delete through the real UI: row delete button -> confirm dialog.
            const row = rows.filter({ hasText: 'SUBRIP' }).first();
            await row.hover();
            await row.locator('.btnDelete').click();
            const confirmDelete = page.locator('.btnOption').filter({ hasText: 'Delete' });
            await confirmDelete.waitFor({ timeout: 10_000 });
            await confirmDelete.click();

            await expect
                .poll(async () => await rows.count(), { timeout: 30_000 })
                .toBe(baseline);
            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(baseline);
        } finally {
            // belt and braces: never leave testvideo with extra subtitle files
            await trimExternalSubtitles(admin, admin.userId, itemId, baseline);
            await context.close();
        }
    });
});

test('a 403 remote subtitle search/download as a non-admin toasts an error and releases the overlay', async ({ browser }) => {
    test.setTimeout(150_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'subtitle-editor-spec-admin');
    const bob = await authAs('bob', process.env.TEST_BOB_PW || 'bobbob', 'subtitle-editor-spec-bob');
    const itemId = await getTestVideoId(admin);

    // API truth (pairs with subtitle-permissions-test.mjs): with the flag off,
    // bob's remote search and download are both 403.
    const searchStatus = (await api(`/Items/${itemId}/RemoteSearch/Subtitles/eng`, bob)).status;
    const downloadStatus = (await api(`/Items/${itemId}/RemoteSearch/Subtitles/0deadbeef_1`, { method: 'POST', ...bob })).status;
    expect(searchStatus).toBe(403);
    expect(downloadStatus).toBe(403);

    // bob needs the flag ON to open the editor at all (the "Edit subtitles"
    // context-menu entry is policy-gated); the 403s below come from revoking
    // it again while the editor is already open - the real-world shape of the
    // user report (permission revoked mid-session).
    await setSubtitleManagement(admin, bob.userId, true);

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
        await login(page, 'bob', process.env.TEST_BOB_PW || 'bobbob');
        const editor = await openSubtitleEditor(page, itemId, BASE);
        await expect(editor.locator('.subtitleSearchForm')).toBeVisible();

        // Revoke mid-session: bob's in-flight editor still shows the remote
        // search UI, but the server now denies every remote call with 403.
        await setSubtitleManagement(admin, bob.userId, false);

        const overlayActive = () => page.locator('.docspinner.mdlSpinnerActive').count();
        const errorToast = page.locator('.toast', { hasText: /error/i });

        // A denied SEARCH must not leave the loading overlay up forever.
        await editor.locator('.btnSearchSubtitles').click();
        await errorToast.first().waitFor({ timeout: 10_000 });
        await expect.poll(overlayActive, { timeout: 10_000 }).toBe(0);

        // A denied DOWNLOAD (real 403 from the server; the search-result row
        // is mocked because this server has no subtitle provider plugins, so
        // a real search can never render a download button).
        await page.route('**/RemoteSearch/Subtitles/*', async (route) => {
            if (route.request().method() === 'GET') {
                await route.fulfill({
                    status: 200,
                    json: [{
                        Id: 'qa-mock-sub_1',
                        ProviderName: 'QAMock',
                        Name: 'Mocked search result',
                        Format: 'srt'
                    }]
                });
            } else {
                await route.continue();
            }
        });
        await editor.locator('.btnSearchSubtitles').click();
        const downloadBtn = editor.locator('.subtitleResults .btnDownload').first();
        await downloadBtn.waitFor({ timeout: 10_000 });
        await downloadBtn.click();

        const toasts = page.locator('.toast', { hasText: /error/i });
        await toasts.last().waitFor({ timeout: 10_000 });
        await expect.poll(overlayActive, { timeout: 10_000 }).toBe(0);
    } finally {
        await setSubtitleManagement(admin, bob.userId, false);
        await context.close();
    }
});

// Was expected-red until BOTH halves went live in the server image: the
// server's SubtitleChanged websocket push (jellyfin-contrib 52fec3953e)
// and the web editor's subscription to it (jellyfin-web-contrib 82b12f3eba,
// which also retries the item re-fetch until the server's async metadata
// refresh picks up the new stream). GREEN since image provenance
// server=52fec3953e|web=82b12f3eba; keep it a separate test so the editor
// lifecycle and the 403 handling can be triaged independently.
test('the open editor list refreshes on SubtitleChanged without a reload', async ({ browser }) => {
    test.setTimeout(150_000);
    const admin = await authAs('admin', process.env.TEST_ADMIN_PW || 'adminadmin', 'subtitle-editor-spec-admin');
    const itemId = await getTestVideoId(admin);

    await withSaveFlag(admin, async () => {
        const baseline = externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length;

        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await login(page, 'admin', process.env.TEST_ADMIN_PW || 'adminadmin');
            const editor = await openSubtitleEditor(page, itemId, BASE);

            const rows = editor.locator('.subtitleList .listItem');
            const before = await rows.count();

            // Upload from "another session" (the REST API, not this page).
            await uploadSubtitleViaApi(admin, itemId);

            // The still-open editor must pick the new stream up live: no
            // reload, no dialog reopen - the SubtitleChanged push triggers
            // reload() inside the editor.
            await expect
                .poll(async () => await rows.count(), { timeout: 30_000 })
                .toBe(before + 1);
            // The newly-appeared row carries the transient "new" highlight.
            await expect(editor.locator('.newSubtitleStream')).toHaveCount(1);

            await expect
                .poll(async () => externalStreams(await subtitleStreams(admin, admin.userId, itemId)).length,
                    { timeout: 20_000 })
                .toBe(baseline + 1);
        } finally {
            await trimExternalSubtitles(admin, admin.userId, itemId, baseline);
            await context.close();
        }
    });
});
