// One-off probe: while a group video plays, dump the candidate
// "exit the player" controls so specs can click the real one.
import { chromium } from '@playwright/test';
import { login, createGroup, playMovie, isPlaying } from '../browser/helpers.mjs';

const browser = await chromium.launch();
const page = await browser.newPage();
await login(page, 'admin', 'adminadmin');
await createGroup(page, 'Probe Group');
await playMovie(page, 'testvideo', 'group');
await page.waitForFunction(() => !document.querySelector('video')?.paused, null, { timeout: 60_000 });

const probes = await page.evaluate(() => {
    const out = { backish: [], osdButtons: [], headerButtons: [] };
    for (const el of document.querySelectorAll('button')) {
        const cls = el.className || '';
        const title = el.getAttribute('title') || '';
        const aria = el.getAttribute('aria-label') || '';
        const icon = el.querySelector('.material-icons')?.textContent || '';
        const rec = { cls: cls.slice(0, 60), title, aria, icon, visible: el.offsetParent !== null };
        if (/back|exit|close/i.test(cls + title + aria)) out.backish.push(rec);
    }
    for (const el of document.querySelectorAll('.videoOsdBottom button')) {
        out.osdButtons.push({ cls: (el.className || '').slice(0, 40), title: el.getAttribute('title') || '', visible: el.offsetParent !== null });
    }
    for (const el of document.querySelectorAll('header button, .skinHeader button, [class*="header"] button')) {
        const icon = el.querySelector('.material-icons')?.textContent || '';
        if (icon) out.headerButtons.push({ cls: (el.className || '').slice(0, 40), icon, visible: el.offsetParent !== null });
    }
    return out;
});
console.log(JSON.stringify(probes, null, 2));
await browser.close();
