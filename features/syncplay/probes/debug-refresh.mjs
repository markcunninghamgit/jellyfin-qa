// Debug repro: create group, reload, capture SyncPlay console logs + localStorage.
// Usage: node debug-refresh.mjs
import { chromium } from '@playwright/test';

const bctx = await chromium.launch({
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required']
});
const browser = await bctx.newContext();
const page = browser.pages()[0] || await browser.newPage();
page.on('console', (m) => {
    const t = m.text();
    if (/syncplay|sync play/i.test(t)) console.log('[console]', t.slice(0, 250));
});

await page.goto('http://localhost:8096/web');
await page.fill('#txtManualName', 'admin');
await page.fill('#txtManualPassword', 'adminadmin');
await page.click('button[type="submit"]');
await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });

// Create group via the menu.
await page.getByRole('button', { name: 'SyncPlay' }).click();
await page.locator('#app-sync-play-menu').waitFor();
await page.locator('#app-sync-play-menu').getByText('Create a new group').click();
await page.locator('#sync-play-group-name').fill('Refresh Group');
await page.getByRole('button', { name: 'OK' }).click();
await page.locator('[data-syncplay-clock]').waitFor({ timeout: 20_000 });
console.log('banner before reload:', (await page.locator('[data-syncplay-clock]').textContent()).trim());
console.log('lastGroupId:', await page.evaluate(() => localStorage.getItem('syncplay.lastGroupId')));

// Second member joins, like the failing spec.
const bobCtx = await bctx.newContext();
const bobPage = await bobCtx.newPage();
bobPage.on('console', () => {});
await bobPage.goto('http://localhost:8096/web');
await bobPage.fill('#txtManualName', 'bob');
await bobPage.fill('#txtManualPassword', 'bobbob');
await bobPage.click('button[type="submit"]');
await bobPage.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
await bobPage.getByRole('button', { name: 'SyncPlay' }).click();
await bobPage.locator('#app-sync-play-menu').waitFor();
const bobItem = bobPage.locator('#app-sync-play-menu li').filter({ hasText: 'Refresh Group' });
await bobItem.locator('button').last().click();
await bobPage.locator('[data-syncplay-clock]').waitFor({ timeout: 20_000 });
console.log('bob joined: banner shows:', (await bobPage.locator('[data-syncplay-clock]').textContent()).trim());

console.log('--- reloading alice ---');
await page.reload();
await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
console.log('lastGroupId after reload:', await page.evaluate(() => localStorage.getItem('syncplay.lastGroupId')));
const banner = await page.locator('[data-syncplay-clock]').count();
console.log('banner count after reload:', banner);
if (banner) console.log('banner text:', (await page.locator('[data-syncplay-clock]').textContent()).trim());
await page.waitForTimeout(15_000);
const banner2 = await page.locator('[data-syncplay-clock]').count();
console.log('banner count after 15s wait:', banner2);
if (banner2) console.log('banner text:', (await page.locator('[data-syncplay-clock]').textContent()).trim());
await browser.close();
