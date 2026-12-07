// One-off: after login, try several auth header/endpoint combinations to
// find what a page-context fetch needs to read the group list.
import { chromium } from '@playwright/test';

const BASE = process.env.JF_BASE || 'http://localhost:8096';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(BASE);
await page.locator('#txtManualName').fill('admin');
await page.locator('#txtManualPassword').fill('adminadmin');
await page.locator('#txtManualPassword').press('Enter');
await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });

const result = await page.evaluate(async () => {
    const token = JSON.parse(localStorage.getItem('jellyfin_credentials')).Servers[0].AccessToken;
    const attempts = [];
    for (const [label, url, headers] of [
        ['X-MediaBrowser-Token', '/SyncPlay/List', { 'X-MediaBrowser-Token': token }],
        ['X-Emby-Token', '/SyncPlay/List', { 'X-Emby-Token': token }],
        ['Authorization MediaBrowser', '/SyncPlay/List', { 'Authorization': `MediaBrowser Token="${token}"` }],
        ['token in query', `/SyncPlay/List?api_key=${token}`, {}],
        ['X-MediaBrowser-Token on /System/Info', '/System/Info/Public', { 'X-MediaBrowser-Token': token }]
    ]) {
        try {
            const r = await fetch(url, { headers });
            const text = await r.text();
            attempts.push({ label, status: r.status, body: text.slice(0, 120) });
        } catch (e) {
            attempts.push({ label, error: String(e) });
        }
    }
    return { token: token.slice(0, 8) + '...', attempts };
});
console.log(JSON.stringify(result, null, 2));
await browser.close();
