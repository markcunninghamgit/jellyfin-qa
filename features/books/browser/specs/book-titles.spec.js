const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Upstream issue jellyfin-web#8486: "[12.1] (Non-audio) Book Titles Show as
// 'Books'" (W5-9, wave 5).
//
// REPRODUCED on the 13.0 line (probed container 12d1f0e8a303, web my-build
// 5130575b20, 2026-12-08) with the reporter's layout (books stored inside a
// "Books" subfolder of the book library):
//   - the library's default "Folders" tab shows the plain "Books" folder card
//     (correct - that is the folder's name);
//   - navigating into it (#/list?parentId=<folder>) renders each book CARD
//     with the PROMINENT first line "Books" and the book's name as the MUTED
//     secondary line - the exact reported screenshot symptom.
//
// Root cause (two halves):
//   - server: BookResolver.Resolve defaults a file book's SeriesName to the
//     PARENT FOLDER NAME when the filename carries no series token
//     (SeriesName = result.SeriesName ?? Path.GetFileName(dir(args.Path)))
//     - with the reporter layout every book's SeriesName is "Books";
//   - web: the generic folder-list view sets showParentTitle, and cardBuilder
//     renders item.SeriesName as the FIRST (prominent) line for Book cards,
//     with the item's name as the secondary line.
// The reporter's expectation: "the more prevalent text to be the name of the
// book with the author shown below" - exactly how cardBuilder already treats
// MusicAlbum/Audio/MusicVideo (parentTitleUnderneath: name first, parent
// title muted underneath).
//
// FIX (web side, branch issue-8486-book-titles): add Book to the
// parentTitleUnderneath types in cardBuilder.js - book cards render the BOOK
// NAME as the prominent line and the series/author (SeriesName) muted below.
//
// Pins:
//   [ISSUE #8486] FLIPPED GREEN 2026-12-08 on the dev13 image built from
//     server my-build@e3b20bd175 + web my-build@9facaf7eb7 (web fix
//     e37bfc8bf0 merged): on the folder page each book card's first
//     (cardText-first) line is the BOOK NAME, not the folder name
//     "Books". Verified green x2 (playwright, chromium).
//   [REGRESSION #8486] GREEN guards: the library's "Books" tab renders the
//     book names as card titles (both layouts) - that view already renders
//     correctly and must keep doing so.
//   Documentation pin (green): the Book DTO's SeriesName defaults to the
//     parent folder name server-side (root-cause context; if upstream removes
//     the fallback this pin is expected to be updated).
//
// Self-cleaning: the throwaway library + files are removed in afterAll; the
// standing fixture libraries are only ever READ. testvideo is not used.
//
// Usage: JF_BASE=http://localhost:8097 npx playwright test book-titles
//   --config features/books/browser/playwright.config.js

const BASE = process.env.JF_BASE || 'http://localhost:8097';
const REPO = path.resolve(__dirname, '../../../..');
const CACHE = path.join(REPO, 'jellyfin-data13', 'cache'); // container /cache
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const LIB = `qa-books9-${RUN}`;

// ------------------------------------------------------------- api helpers
async function api(pagePath, { method = 'GET', token, body } = {}) {
    const res = await fetch(`${BASE}${pagePath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `MediaBrowser ${token ? `Token="${token}", ` : ''}Client="BookTitlesTest", Device="test-device", DeviceId="book-titles", Version="1.0.0"`
        },
        ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, data: await res.json().catch(() => null) };
}

const craftEpub = (dest, title, author) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>en</dc:language><dc:identifier id="uid">urn:uuid:${title.replace(/\W/g, '')}</dc:identifier></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const xhtml = `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><h1>${title}</h1><p>Probe content.</p></body></html>`;
    const stage = path.join(path.dirname(dest), `.stage-${path.basename(dest, '.epub')}`);
    fs.mkdirSync(path.join(stage, 'META-INF'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'OEBPS'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'mimetype'), 'application/epub+zip');
    fs.writeFileSync(path.join(stage, 'META-INF', 'container.xml'), container);
    fs.writeFileSync(path.join(stage, 'OEBPS', 'content.opf'), opf);
    fs.writeFileSync(path.join(stage, 'OEBPS', 'ch1.xhtml'), xhtml);
    execFileSync('python3', ['-c', `
import os, zipfile, sys
dest, stage = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, 'w') as z:
    z.write(os.path.join(stage, 'mimetype'), 'mimetype', compress_type=zipfile.ZIP_STORED)
    for rel in ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/ch1.xhtml']:
        z.write(os.path.join(stage, rel), rel, compress_type=zipfile.ZIP_DEFLATED)
`, dest, stage]);
    fs.rmSync(stage, { recursive: true, force: true });
};

let adminToken = null;
let libCreated = false;

test.beforeAll(async () => {
    const auth = await api('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'admin', Pw: 'adminadmin' } });
    adminToken = auth.data.AccessToken;
    expect(adminToken, 'admin login works').toBeTruthy();

    // throwaway library with the REPORTER layout: books in a "Books" subfolder
    const dir = path.join(CACHE, LIB);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'Books'), { recursive: true });
    craftEpub(path.join(dir, 'Books', 'Mystic River.epub'), 'Mystic River', 'Dennis Lehane');
    craftEpub(path.join(dir, 'Books', 'Shutter Island.epub'), 'Shutter Island', 'Dennis Lehane');
    const create = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&collectionType=books&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', token: adminToken });
    expect(create.status, `throwaway books library "${LIB}" created`).toBe(204);
    libCreated = true;

    // wait for the books to scan in
    const vf = (await api('/Library/VirtualFolders', { token: adminToken })).data.find(v => v.Name === LIB);
    let books = [];
    for (let t = 0; t < 30; t++) {
        const res = await api(`/Items?ParentId=${vf.ItemId}&Recursive=true&IncludeItemTypes=Book`, { token: adminToken });
        books = res.data?.Items || [];
        if (books.length >= 2) break;
        await new Promise(r => setTimeout(r, 2000));
    }
    expect(books.length, 'both probe books scan in as Book items').toBe(2);
    expect(books.map(b => b.Name).sort(), 'the Book items carry their correct names').toEqual(['Mystic River', 'Shutter Island']);

    // Documentation pin (root cause context): the server defaults a file
    // book's SeriesName to the parent folder name - here the "Books" folder.
    expect(books.every(b => b.SeriesName === 'Books'),
        'documented behavior: a file book\'s SeriesName defaults to the parent folder name ("Books") - the value the web folder view renders as the card title (root cause of #8486)').toBe(true);
});

test.afterAll(async () => {
    if (adminToken && libCreated) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=false`, { method: 'DELETE', token: adminToken });
        fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
        const vfs = (await api('/Library/VirtualFolders', { token: adminToken })).data || [];
        expect(vfs.some(v => v.Name === 'Movies'), 'cleanup: the standing Movies library is untouched').toBe(true);
        expect(vfs.some(v => v.Name === 'Fixture Books'), 'cleanup: the standing Fixture Books library is untouched').toBe(true);
    }
});

async function login(page) {
    await page.goto(BASE);
    await page.locator('#txtManualName').fill('admin');
    await page.locator('#txtManualPassword').fill('adminadmin');
    await page.locator('#txtManualPassword').press('Enter');
    await page.waitForTimeout(8000);
}

test('book cards show the book names as titles (both layouts)', async ({ page }) => {
    await login(page);

    const booksLibraryId = async (name) => (await api('/Library/VirtualFolders', { token: adminToken })).data.find(v => v.Name === name).ItemId;

    // helper: read the text lines of every card on the current page
    const readCards = async () => page.evaluate(() =>
        Array.from(document.querySelectorAll('.card')).map(card =>
            Array.from(card.querySelectorAll('[class*=cardText]')).map(el => ({
                first: el.classList.contains('cardText-first'),
                secondary: el.classList.contains('cardText-secondary'),
                text: el.textContent.trim()
            }))));

    const gotoAndWait = async (url) => {
        await page.goto(url);
        await page.locator('.card').first().waitFor({ timeout: 30_000 });
        await page.waitForTimeout(3000);
    };

    // ------------- row 1 (GREEN guard): the "Books" tab renders names as titles
    // reporter layout
    await gotoAndWait(`${BASE}/web/#/books?topParentId=${await booksLibraryId(LIB)}&collectionType=books&tab=1`);
    let cards = await readCards();
    const probeTitles = cards.map(c => c.find(l => l.first)?.text);
    expect(probeTitles.filter(t => t === 'Mystic River' || t === 'Shutter Island').length,
        '[REGRESSION #8486] the Books tab shows the book names as card titles (reporter layout)').toBeGreaterThanOrEqual(2);

    // fixture layout (standing library - read-only)
    await gotoAndWait(`${BASE}/web/#/books?topParentId=${await booksLibraryId('Fixture Books')}&collectionType=books&tab=1`);
    cards = await readCards();
    const fixtureTitles = cards.map(c => c.find(l => l.first)?.text);
    expect(fixtureTitles.filter(t => /^Book (Alpha|Beta|Gamma)$/.test(t)).length,
        '[REGRESSION #8486] the Books tab shows the fixture book names as card titles').toBeGreaterThanOrEqual(3);

    // ------------- row 2 (THE BUG, RED on the current image): the folder page
    // (the default Folders tab -> the "Books" folder) must show the BOOK NAME
    // as the card's prominent first line, not the folder name "Books".
    const libId = await booksLibraryId(LIB);
    const kids = await api(`/Items?ParentId=${libId}`, { token: adminToken });
    const folder = (kids.data?.Items || []).find(c => c.Type === 'Folder' && c.Name === 'Books');
    expect(!!folder, 'the "Books" folder item exists in the throwaway library').toBe(true);

    const serverId = (await api('/System/Info', { token: adminToken })).data.Id;
    await gotoAndWait(`${BASE}/web/#/list?parentId=${folder.Id}&serverId=${serverId}`);
    cards = await readCards();
    expect(cards.length >= 2, `the folder page renders the book cards (got ${cards.length})`).toBe(true);
    for (const card of cards) {
        const first = card.find(l => l.first)?.text || '<none>';
        expect(first,
            `[ISSUE #8486] the book card's prominent title on the folder page is the BOOK NAME, not the folder name (want "Mystic River"/"Shutter Island", got "${first}" - the current image shows the folder name "Books" as the prominent line, the reported bug); flips GREEN when the web fix ships`).not.toBe('Books');
    }
    // and the book name must BE the first line (post-fix contract)
    const names = cards.map(c => c.find(l => l.first)?.text).sort();
    expect(names,
        '[ISSUE #8486] the folder-page book cards list the book names as their first lines (post-fix contract); the current image lists "Books" first').toEqual(['Mystic River', 'Shutter Island']);
});
