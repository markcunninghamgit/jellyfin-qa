import { chromium } from '@playwright/test';

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log(`CONSOLE ${m.type().toUpperCase()}:`, m.text().slice(0, 200)); });
page.on('pageerror', e => console.log('PAGEERROR:', String(e).slice(0, 300)));

await page.goto('http://localhost:8096');
await page.locator('#txtManualName').fill('admin');
await page.locator('#txtManualPassword').fill('adminadmin');
await page.locator('#txtManualPassword').press('Enter');
await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30000 });
console.log('logged in, SyncPlay button found');

await page.getByRole('button', { name: 'SyncPlay' }).click();
await page.locator('#app-sync-play-menu').waitFor();
await page.locator('#app-sync-play-menu').getByText('Create a new group').click();
await page.locator('#sync-play-group-name').waitFor();
await page.locator('#sync-play-group-name').fill('Debug Group');
await page.getByRole('button', { name: 'OK' }).click();
await page.waitForTimeout(5000);

const named = await page.getByRole('button', { name: 'SyncPlay' }).count();
console.log('SyncPlay button count after create:', named);
const banner = await page.locator('[data-syncplay-clock]').count();
console.log('banner count:', banner);
await page.screenshot({ path: 'debug.png' });
await browser.close();
