const { test, expect } = require('@playwright/test');

// Upstream issue jellyfin-web#8399: "Search result section title is not
// escaped (XSS)".
//
// The report (code-review level, referencing the commit that introduced the
// search results scroller): the search result section heading is built as an
// HTML string (`createScroller` in SearchResultsRow) whose `title` is
// interpolated raw into dangerouslySetInnerHTML - an unsafe sink if a title
// ever carries untrusted content ("escape the title, or render it using
// textContent").
//
// VERDICT on the final 13.0 line (jellyfin-dev13 @ :8097, web my-build
// 4e86be3846): the reported payload does NOT execute - searching for
// `<img src=x onerror="window.__xss=1">` leaves window.__xss undefined, the
// term is rendered as ESCAPED TEXT (innerHTML shows &lt;img ...&gt;), and no
// payload <img> element is created anywhere in the search area. Section
// titles are static translation keys ("Movies", "Artists", ...), so the raw
// term cannot reach the heading today. The unsafe SINK itself is real
// though; it is hardened separately (branch issue-8399-search-xss renders
// the title as a React text child instead of string interpolation), turning
// the heading into provably text-only output regardless of future title
// sources.
//
// All pins are GREEN regression guards for the escaped contract: a red
// [REGRESSION #8399] pin means the search term (or a section title) is being
// interpreted as markup again.
//
// Usage: JF_BASE=http://localhost:8097 npx playwright test search-xss
// --config features/search/browser/playwright.config.js

const BASE = process.env.JF_BASE || 'http://localhost:8097';
const PAYLOAD = '<img src=x onerror="window.__xss=1">';

async function login(page) {
    await page.goto(BASE);
    await page.locator('#txtManualName').fill('admin');
    await page.locator('#txtManualPassword').fill('adminadmin');
    await page.locator('#txtManualPassword').press('Enter');
    await page.waitForTimeout(8000);
}

async function searchFor(page, term) {
    await page.goto(`${BASE}/web/#/search?query=${encodeURIComponent(term)}`);
    // Wait for the search page to settle: either results rows or the
    // no-results message must be rendered.
    await page.locator('.searchResults .verticalSection, .noItemsMessage').first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(2000);
}

test('search page renders the term as text and results normally (no XSS)', async ({ page }) => {
    await login(page);

    // ------------------------------------------------ row 1: the XSS payload
    await searchFor(page, PAYLOAD);

    // No script may have executed.
    expect(await page.evaluate(() => window.__xss), '[REGRESSION #8399] the onerror payload does not execute').toBeUndefined();

    // The term must be rendered as TEXT, not markup: no payload img element
    // exists anywhere in the search area, and any element showing the term
    // has it escaped in innerHTML.
    const payloadImgs = await page.evaluate(() =>
        document.querySelectorAll('#searchPage img[src="x"], #searchPage img[onerror]').length);
    expect(payloadImgs, '[REGRESSION #8399] no payload <img> element is created in the search area').toBe(0);

    // The no-results message lives outside .searchResults; scope to the page.
    const termHolders = await page.evaluate((payload) =>
        Array.from(document.querySelectorAll('#searchPage *'))
            .filter(el => el.textContent.includes(payload) && el.children.length === 0)
            .map(el => el.innerHTML), PAYLOAD);
    expect(termHolders.length, '[REGRESSION #8399] the payload term is shown to the user (escaped)').toBeGreaterThan(0);
    for (const html of termHolders) {
        expect(html, '[REGRESSION #8399] the payload term is escaped in innerHTML').not.toContain('<img');
    }

    // ------------------------------------------------- row 2: a normal term
    await searchFor(page, 'testvideo');

    const normal = await page.evaluate(() => ({
        headings: Array.from(document.querySelectorAll('.searchResults h2.sectionTitle')).map(h => h.textContent.trim()),
        cards: document.querySelectorAll('.searchResults .card').length
    }));
    expect(normal.headings.length, 'normal search renders result sections').toBeGreaterThan(0);
    // Section headings stay text-only: no element children injected via a
    // title (hardens the SearchResultsRow sink contract).
    const headingStats = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.searchResults h2.sectionTitle'))
            .map(h => ({ text: h.textContent.trim(), elementChildren: h.querySelectorAll('*').length })));
    for (const h of headingStats) {
        expect(h.elementChildren, `[REGRESSION #8399] section heading "${h.text}" is text-only (no injected markup)`).toBe(0);
    }
    expect(normal.cards, 'normal search renders result cards (testvideo found)').toBeGreaterThan(0);
    expect(await page.evaluate(() => window.__xss), 'no script executed during the normal search either').toBeUndefined();
});
