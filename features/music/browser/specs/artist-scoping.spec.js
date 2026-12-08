const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Upstream issue jellyfin#17215: "Music Artist view aggregates albums from
// other Music libraries" (W5-11, wave 5) - the BROWSER-side red pin.
//
// REPRODUCED on 13.0 (server 13.0.0): with a second Music library holding an
// album by the same artist name, the fixture library's Artist A page shows
// BOTH libraries' albums in its Albums section - the web artist page loads
// that section with an UNSCOPED AlbumArtistIds query, and that server filter
// matches by clean name ACROSS libraries (see
// features/music/api/artist-library-scoping-test.mjs for the pinned
// server-side facts).
//
// [ISSUE #17215] red pin (POST-FIX contract) - FLIPPED GREEN 2026-12-08 on
// the dev13 image built from server my-build@e3b20bd175 + web
// my-build@d76a0e5cb8 (web fix 9cd7e705cf merged): the fixture library's
// artist page lists ONLY the fixture's albums ("Album One"), never the
// other library's "Second Album" (the Albums section now queries the
// artist item's ParentId-scoped children). Verified green x2 (playwright,
// chromium); the artist-library-scoping API spec's 10 green asserts stayed
// green on the same image.
//
// Self-cleaning: the throwaway library + files are removed in afterAll; the
// standing fixture libraries are only ever READ.
//
// Usage: JF_BASE=http://localhost:8097 npx playwright test artist-scoping
//   --config features/music/browser/playwright.config.js

const BASE = process.env.JF_BASE || 'http://localhost:8097';
const REPO = path.resolve(__dirname, '../../../..');
const CACHE = path.join(REPO, 'jellyfin-data13', 'cache');
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const LIB = `qa-artscope-${RUN}`;

async function api(p, { method = 'GET', token, body } = {}) {
    const res = await fetch(`${BASE}${p}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `MediaBrowser ${token ? `Token="${token}", ` : ''}Client="ArtistScopeTest", Device="test-device", DeviceId="artist-scoping", Version="1.0.0"`
        },
        ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, data: await res.json().catch(() => null) };
}

let adminToken = null;
let libCreated = false;

test.beforeAll(async () => {
    const auth = await api('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'admin', Pw: 'adminadmin' } });
    adminToken = auth.data.AccessToken;
    expect(adminToken, 'admin login works').toBeTruthy();

    // throwaway second music library with an album by the SAME artist name
    const dir = path.join(CACHE, LIB);
    fs.rmSync(dir, { recursive: true, force: true });
    const track = path.join(dir, 'Artist A', 'Second Album (2012)', '01 - Other Track.mp3');
    fs.mkdirSync(path.dirname(track), { recursive: true });
    execFileSync('ffmpeg', ['-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-t', '10',
        '-c:a', 'libmp3lame', '-b:a', '128k',
        '-metadata', 'title=Other Track', '-metadata', 'artist=Artist A',
        '-metadata', 'album=Second Album', '-metadata', 'track=1', '-metadata', 'date=2012',
        track], { stdio: 'ignore' });
    const create = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&collectionType=music&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', token: adminToken });
    expect(create.status, `throwaway music library "${LIB}" created`).toBe(204);
    libCreated = true;

    // wait for the artists post-scan
    const adminUser = (await api('/Users', { token: adminToken })).data.find(u => u.Name === 'admin');
    const vfs = (await api('/Library/VirtualFolders', { token: adminToken })).data;
    const fixVf = vfs.find(v => v.Name === 'Fixture Music');
    const myVf = vfs.find(v => v.Name === LIB);
    for (let t = 0; t < 30; t++) {
        await new Promise(r => setTimeout(r, 3000));
        const fix = (await api(`/Artists?ParentId=${fixVf.ItemId}&userId=${adminUser.Id}`, { token: adminToken })).data?.Items || [];
        const mine = (await api(`/Artists?ParentId=${myVf.ItemId}&userId=${adminUser.Id}`, { token: adminToken })).data?.Items || [];
        if (fix.length >= 2 && mine.length >= 1) {
            const fixArtistA = fix.find(a => a.Name === 'Artist A');
            globalThis.fixArtistAId = fixArtistA.Id;
            return;
        }
    }
    throw new Error('artists did not scan in within the wait window');
});

test.afterAll(async () => {
    if (adminToken && libCreated) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=false`, { method: 'DELETE', token: adminToken });
        fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
        const vfs = (await api('/Library/VirtualFolders', { token: adminToken })).data || [];
        expect(vfs.some(v => v.Name === 'Movies'), 'cleanup: the standing Movies library is untouched').toBe(true);
        expect(vfs.some(v => v.Name === 'Fixture Music'), 'cleanup: the standing Fixture Music library is untouched').toBe(true);
    }
});

test('the artist page opened from the fixture library shows only its albums', async ({ page }) => {
    const artistId = globalThis.fixArtistAId;
    expect(artistId, 'the fixture library\'s Artist A entity resolved').toBeTruthy();

    await page.goto(BASE);
    await page.locator('#txtManualName').fill('admin');
    await page.locator('#txtManualPassword').fill('adminadmin');
    await page.locator('#txtManualPassword').press('Enter');
    await page.waitForTimeout(8000);

    await page.goto(`${BASE}/web/#/details?id=${artistId}&serverId=${(await api('/System/Info', { token: adminToken })).data.Id}`);
    await page.waitForTimeout(12000);
    const body = await page.locator('body').innerText();
    console.log('ARTIST PAGE BODY:', JSON.stringify(body.slice(0, 700)));

    // The Albums section must show the fixture's album and NOT the other
    // library's album.
    expect(body, '[ISSUE #17215] the artist page shows the fixture library\'s own album "Album One"').toContain('Album One');
    expect(body,
        '[ISSUE #17215] the artist page opened from the fixture library does NOT list the other Music library\'s album "Second Album" (post-fix contract; the current image aggregates it in - the reported bug); flips GREEN when the web fix ships').not.toContain('Second Album');
});
