import { chromium } from '@playwright/test';

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', e => console.log('PAGEERROR:', String(e).slice(0, 300)));
await page.goto('http://localhost:8096');
await page.locator('#txtManualName').fill('admin');
await page.locator('#txtManualPassword').fill('adminadmin');
await page.locator('#txtManualPassword').press('Enter');
await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30000 });

await page.getByRole('button', { name: 'SyncPlay' }).click();
await page.locator('#app-sync-play-menu').waitFor();
await page.locator('#app-sync-play-menu').getByText('Create a new group').click();
await page.locator('#sync-play-group-name').waitFor();
await page.locator('#sync-play-group-name').fill('Debug2 Group');
await page.getByRole('button', { name: 'OK' }).click();
await page.waitForTimeout(6000);

console.log('URL:', page.url());
const html = await page.evaluate(() => {
    const header = document.querySelector('header') || document.querySelector('.skinHeader') || document.body;
    return header.outerHTML.slice(0, 3000);
});
console.log(html);
await browser.close();
