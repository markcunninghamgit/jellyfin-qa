// Debug repro: group playback, synthetic stall on bob, dump alice's console
// and banner DOM. Usage: node debug-stall.mjs
import { chromium } from '@playwright/test';

const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const aliceCtx = await browser.newContext();
const bobCtx = await browser.newContext();
const pageA = await aliceCtx.newPage();
const pageB = await bobCtx.newPage();

pageA.on('console', (m) => {
    const t = m.text();
    if (/syncplay|sync play|state update/i.test(t)) console.log('[A]', t.slice(0, 220));
});
pageB.on('console', (m) => {
    const t = m.text();
    if (/buffering|stall|buffer request/i.test(t)) console.log('[B]', t.slice(0, 220));
});

async function login(page, user, pass) {
    await page.goto('http://localhost:8096/web');
    await page.fill('#txtManualName', user);
    await page.fill('#txtManualPassword', pass);
    await page.click('button[type="submit"]');
    await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
}

async function createGroup(page, name) {
    await page.getByRole('button', { name: 'SyncPlay' }).click();
    await page.locator('#app-sync-play-menu').waitFor();
    await page.locator('#app-sync-play-menu').getByText('Create a new group').click();
    const input = page.locator('#sync-play-group-name');
    await input.waitFor();
    await input.fill(name);
    await page.getByRole('button', { name: 'OK' }).click();
    await page.locator('[data-syncplay-clock]').waitFor({ timeout: 20_000 });
}

async function joinGroup(page, name) {
    await page.getByRole('button', { name: 'SyncPlay' }).click();
    await page.locator('#app-sync-play-menu').waitFor();
    const item = page.locator('#app-sync-play-menu li').filter({ hasText: name });
    await item.locator('button').last().click();
    await page.locator('[data-syncplay-clock]').waitFor({ timeout: 20_000 });
}

async function playMovie(page, title) {
    await page.goto('http://localhost:8096/web/#/movies');
    await page.locator('.card').filter({ hasText: title }).first().click();
    await page.locator('.btnPlay').first().waitFor({ timeout: 20_000 });
    await page.locator('.btnPlay').first().click();
    await page.locator('.actionSheet, [role="dialog"]').getByText('Play for everyone').click({ timeout: 15_000 });
}

const isPlaying = (page) => page.evaluate(() => {
    const v = document.querySelector('video');
    return v ? { time: v.currentTime, paused: v.paused, ready: v.readyState } : null;
});

await login(pageA, 'admin', 'adminadmin');
await login(pageB, 'bob', 'bobbob');
await createGroup(pageA, 'Stall Debug');
await joinGroup(pageB, 'Stall Debug');
await playMovie(pageA, 'longvideo');

for (let i = 0; i < 60; i++) {
    const a = await isPlaying(pageA);
    const b = await isPlaying(pageB);
    if (a && b && !a.paused && !b.paused && a.time > 0) break;
    await pageA.waitForTimeout(3000);
}
console.log('alice:', await isPlaying(pageA), 'bob:', await isPlaying(pageB));

// Catch any page errors around the stall.
await pageA.evaluate(() => { window.__errors = []; window.addEventListener('error', e => window.__errors.push(String(e.message) + ' || ' + String(e.error && e.error.stack).slice(0, 400))); });
const iconCheck = await pageA.evaluate(() => ({
    hasIcon: !!document.querySelector('#syncPlayIcon'),
    videoView: !!document.querySelector('.videoPlayerContainer') || 'unknown',
    iconCount: document.querySelectorAll('.syncPlayIconCircle').length
}));
console.log('syncplay icon check:', JSON.stringify(iconCheck));

// Bind a probe listener on the Manager's group-state-change callbacks.
const probeInfo = await pageA.evaluate(() => {
    const el = document.querySelector('[data-syncplay-clock]');
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = el[key];
    while (f && !(f.tag === 0)) f = f.return;
    let h = f.memoizedState;
    while (h) { if (h.queue && h.memoizedState?.Manager) break; h = h.next; }
    const manager = h?.memoizedState?.Manager;
    if (!manager) return 'manager not found';
    manager._callbacks = manager._callbacks || {};
    window.__probe = [];
    window.__probeAll = [];
    const types = Object.keys(manager._callbacks || {});
    for (const type of types) {
        manager._callbacks[type].push((event, ...args) => {
            window.__probeAll.push(type + ' :: ' + JSON.stringify(args).slice(0, 140));
        });
    }
    // also probe the apiClient's message flow objects: check identity markers
    return JSON.stringify({types: types});
});
console.log('probe:', probeInfo);

console.log('--- stalling bob ---');
await pageB.evaluate(() => {
    const video = document.querySelector('video');
    if (!video) throw new Error('no video element');
    video.dispatchEvent(new Event('waiting'));
});

await pageA.waitForTimeout(12_000);
const strip = await pageA.locator('text=/Waiting for /').count();
const probeHits = await pageA.evaluate(() => ({ errors: window.__errors || [], probe: window.__probe || 'none', all: (window.__probeAll || []).filter(x => x.includes('state') || x.includes('group') || x.includes('error')) }));
console.log('probe hits:', JSON.stringify(probeHits, null, 1));
const fiberDump = await pageA.evaluate(() => {
    const el = document.querySelector('[data-syncplay-clock]');
    if (!el) return 'no banner';
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!fiberKey) return 'no fiber key: ' + Object.keys(el).filter(k=>k.startsWith('__')).join(',');
    let fiber = el[fiberKey];
    // walk up to find a component fiber with hooks state
    const seen = [];
    for (let i = 0; i < 25 && fiber; i++) {
        const name = fiber.type?.name || fiber.type?.displayName || (typeof fiber.type === 'string' ? fiber.type : 'anon');
        let hooks;
        try {
            hooks = fiber.memoizedState ? 'hasState' : '';
        } catch (e) { hooks = 'err'; }
        seen.push(name + ' ' + (fiber.tag ?? '?'));
        fiber = fiber.return;
    }
    // find the GroupBanner component fiber (first function component above the styled box)
    let f = el[Object.keys(el).find(k => k.startsWith('__reactFiber$'))];
    while (f && !(f.tag === 0)) f = f.return;
    const hooks = [];
    let h = f?.memoizedState;
    while (h) {
        let val;
        try {
            val = typeof h.memoizedState === 'object' && h.memoizedState !== null ? JSON.stringify(h.memoizedState).slice(0, 120) : String(h.memoizedState);
        } catch (e) { val = 'unserializable'; }
        hooks.push((h.queue?.lastRenderedState !== undefined ? 'S:' : 'H:') + val);
        h = h.next;
    }
    return 'name=' + (f?.type?.name || '?') + ' hooks=' + hooks.join(' ; ');
});
console.log('fiber chain:', fiberDump);
console.log('alice strip count:', strip);
const bannerHtml = await pageA.evaluate(() => {
    const b = document.querySelector('[data-syncplay-clock]');
    return b ? b.innerText : null;
});
console.log('alice banner:', JSON.stringify(bannerHtml));
const legacyDump = await pageA.evaluate(() => {
    const w = document.getElementById('syncplay-waiting-banner');
    const b = document.getElementById('syncplay-group-banner');
    return JSON.stringify({
        waiting: w ? { text: w.innerText, classes: w.className } : null,
        legacyBanner: b ? { text: b.innerText.slice(0, 80) } : null,
        bodyTail: [...document.body.children].slice(-6).map(e => e.id || e.className || e.tagName).join(',')
    });
});
console.log('legacy elements:', legacyDump);
await browser.close();
