// One-off: log in via the UI (as a real client), dump the access token and
// the movie list. Run: node dump-library.mjs
import { chromium } from '@playwright/test';

const BASE = process.env.JF_BASE || 'http://localhost:8096';

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(BASE);
await page.locator('#txtManualName').fill('admin');
await page.locator('#txtManualPassword').fill('adminadmin');
await page.locator('#txtManualPassword').press('Enter');
await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });

const creds = await page.evaluate(() => {
    const raw = localStorage.getItem('jellyfin_credentials');
    const parsed = JSON.parse(raw || '{}');
    const servers = parsed.Servers || [];
    const s = servers[0] || {};
    return { token: s.AccessToken, userId: s.UserId };
});

console.log('token:', creds.token);
console.log('userId:', creds.userId);

const items = await page.evaluate(async ({ token }) => {
    const r = await fetch('/Items?IncludeItemTypes=Movie&Fields=Path,MediaStreams', {
        headers: { 'X-Emby-Token': token }
    });
    const j = await r.json();
    return (j.Items || []).map(i => ({
        name: i.Name,
        id: i.Id,
        path: i.Path,
        container: i.Container,
        size: i.Size,
        runTime: i.RunTimeTicks
    }));
}, creds);

console.log(JSON.stringify(items, null, 2));
await browser.close();
