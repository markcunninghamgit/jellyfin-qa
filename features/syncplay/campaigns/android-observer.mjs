// Android app observer for chaos campaigns.
//
// Boots nothing itself, but expects the emulator to be running (AVD testavd)
// with the Jellyfin app installed. It: waits for the device, keeps the screen
// awake, launches the app, forwards the WebView devtools socket, drives the
// app into the campaign group via real UI taps, then samples playback state
// every minute into the campaign JSONL. If the app dies, it relaunches and
// rejoins. The phone acts as a mostly-passive viewer (the personas provide
// the chaos).
//
// Usage: node android-observer.mjs (needs adb; found via ANDROID_HOME or $HOME/android-sdk)
//   node chaos/android-observer.mjs --campaign A --out <dir> --duration 21600 \
//       --group "Chaos A" [--port 9223]
//
// Requires: android-sdk platform-tools (adb), emulator running the app.
// The app's web client session is 'admin' by default (login flow below).

import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const ADB = process.env.ANDROID_HOME
    ? `${process.env.ANDROID_HOME}/platform-tools/adb`
    : `${process.env.HOME}/android-sdk/platform-tools/adb`;
const APP = 'org.jellyfin.mobile.debug';

function arg(flag, def) {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : def;
}

const CAMPAIGN = arg('--campaign', 'A');
const OUT = arg('--out', `campaigns/${CAMPAIGN}`);
const DURATION = parseInt(arg('--duration', '3600'), 10) * 1000;
const GROUP = arg('--group', `${CAMPAIGN} group`);
const PORT = arg('--port', '9223');
const CDP = `http://localhost:${PORT}`;

fs.mkdirSync(OUT, { recursive: true });
const EVENTS = path.join(OUT, 'events.jsonl');

const started = Date.now();
const shouldStop = () => Date.now() - started >= DURATION;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function adb(cmd, opts = {}) {
    try {
        return execSync(`${ADB} ${cmd}`, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'], ...opts }).trim();
    } catch (e) {
        return null;
    }
}

function event(kind, detail) {
    fs.appendFileSync(EVENTS, JSON.stringify({
        ts: new Date().toISOString(), campaign: CAMPAIGN,
        actor: 'android-phone', persona: 'android', kind, detail
    }) + '\n');
    if (kind === 'incident' || kind === 'beat') {
        console.log(`[${kind}] ${JSON.stringify(detail).slice(0, 220)}`);
    }
}

// ---------------------------------------------------------------- device
async function waitBooted() {
    for (let i = 0; i < 120; i++) {
        const boot = adb('shell getprop sys.boot_completed');
        if (boot && boot.includes('1')) return true;
        await sleep(5000);
    }
    throw new Error('emulator never finished booting');
}

function appPid() {
    const pid = adb(`shell pidof ${APP}`);
    return pid || null;
}

async function ensureApp() {
    let pid = appPid();
    if (!pid) {
        adb(`shell am start -n ${APP}/org.jellyfin.mobile.MainActivity`);
        await sleep(8000);
        pid = appPid();
    }
    return pid;
}

function forwardDevtools(pid) {
    adb('forward tcp:' + PORT + ' localabstract:webview_devtools_remote_' + pid);
}

// ---------------------------------------------------------------- CDP
let ws = null;
let msgId = 0;
const pending = new Map();

async function cdpConnect() {
    // WebView devtools only appear after the app draws its first page.
    for (let i = 0; i < 24; i++) {
        try {
            const targets = await (await fetch(`${CDP}/json`)).json();
            const page = targets.find(t => t.type === 'page');
            if (page) {
                ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
                await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw.toString());
                    if (msg.id && pending.has(msg.id)) {
                        pending.get(msg.id)(msg);
                        pending.delete(msg.id);
                    }
                });
                await send('Runtime.enable');
                return true;
            }
        } catch { /* not up yet */ }
        await sleep(5000);
    }
    return false;
}

function send(method, params = {}) {
    return new Promise((resolve) => {
        const mid = ++msgId;
        pending.set(mid, resolve);
        ws.send(JSON.stringify({ id: mid, method, params }));
    });
}

async function evaluate(expr) {
    const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
        throw new Error('evaluate: ' + JSON.stringify(res.result.exceptionDetails).slice(0, 200));
    }
    return res.result?.result?.value;
}

// ---------------------------------------------------------------- UI
const CLICK_BUTTON = `(label) => {
    const btn = [...document.querySelectorAll('button, [role="button"]')]
        .find(b => (b.getAttribute('aria-label') || b.textContent || '').trim() === label);
    if (!btn) return false;
    btn.click(); return true;
}`;
const CLICK_TEXT = `(label) => {
    const all = [...document.querySelectorAll('button, [role="button"], .actionSheetMenuItem, li, [role="menuitem"]')];
    const el = all
        .filter(b => ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).includes(label))
        .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
    if (!el) return false;
    el.click(); return true;
}`;
const JOIN_GROUP = `(name) => {
    const item = [...document.querySelectorAll('#app-sync-play-menu li')]
        .find(li => (li.textContent || '').includes(name));
    if (!item) return 'no-li';
    const btns = item.querySelectorAll('button');
    if (!btns.length) return 'no-button';
    // the join control is the last button in the group's list item
    btns[btns.length - 1].click();
    return 'clicked';
}`;
const FILL_INPUT = `(sel, value) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
}`;

async function inGroupBanner() {
    return evaluate(`(() => {
        const b = document.querySelector('[data-syncplay-clock]');
        return b ? (b.innerText || '').trim().slice(0, 200) : null;
    })()`);
}

// Drive the app UI into the campaign group (login if needed, join if not a member).
async function joinGroup(maxAttempts = 5) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const banner = await inGroupBanner();
            if (banner && banner.includes(GROUP)) return true;
            if (banner && !banner.includes(GROUP)) {
                // member of a stale group from an earlier run: leave first
                await evaluate(`(${CLICK_BUTTON})('SyncPlay')`);
                await sleep(1500);
                const left = await evaluate(`(${CLICK_TEXT})('Leave group')`);
                event('action', { act: 'leave-stale-group', clicked: left, wasBanner: banner.slice(0, 60) });
                await sleep(3000);
            }

            // login screen? (fresh app data only)
            if (await evaluate(`!!document.querySelector('#txtManualName')`)) {
                await evaluate(`(${FILL_INPUT})('#txtManualName', 'admin')`);
                await evaluate(`(${FILL_INPUT})('#txtManualPassword', 'adminadmin')`);
                await evaluate(`(${CLICK_BUTTON})('Sign In')`);
                await sleep(10_000);
            }
            const ready = await evaluate(`!!document.querySelector('button[aria-label="SyncPlay"]')`);
            if (!ready) throw new Error('no SyncPlay button');
            await evaluate(`(${CLICK_BUTTON})('SyncPlay')`);
            await sleep(2000);
            const menuUp = await evaluate(`!!document.querySelector('#app-sync-play-menu')`);
            if (!menuUp) throw new Error('menu did not open');
            const joined = await evaluate(`(${JOIN_GROUP})(${JSON.stringify(GROUP)})`);
            await sleep(3000);
            const after = await inGroupBanner();
            if (after && after.includes(GROUP)) return true;
            throw new Error(`join click=${joined}, banner=${JSON.stringify(after)}`);
        } catch (e) {
            event('incident', { act: 'join-retry', attempt, error: String(e?.message || e).slice(0, 150) });
            await sleep(10_000);
        }
    }
    return false;
}

// ---------------------------------------------------------------- sampling
async function sample() {
    const s = await evaluate(`(() => {
        const v = document.querySelector('video');
        const b = document.querySelector('[data-syncplay-clock]');
        return {
            url: location.hash.slice(0, 60),
            video: v ? { time: v.currentTime, paused: v.paused, ready: v.readyState } : null,
            banner: b ? (b.innerText || '').trim().slice(0, 200) : null
        };
    })()`);
    const bannerOk = s.banner ? s.banner.includes(GROUP) : false;
    event('obs', {
        act: 'sample', url: s.url,
        videoTime: s.video?.time ?? null, paused: s.video?.paused ?? null,
        banner: bannerOk, bannerText: s.banner
    });
    if (!s.banner) {
        event('incident', { act: 'banner-missing' });
    } else if (!bannerOk) {
        event('incident', { act: 'wrong-group-banner', banner: s.banner.slice(0, 100) });
    }
    return bannerOk;
}

async function main() {
    event('beat', { act: 'android-observer-start', group: GROUP, durationSec: DURATION / 1000 });
    await waitBooted();
    adb('shell svc power stayon true');
    adb('shell settings put system screen_off_timeout 7200000');

    let ok = false;
    for (let i = 0; i < 5 && !ok; i++) {
        const pid = await ensureApp();
        if (!pid) { event('incident', { act: 'app-not-running' }); await sleep(10_000); continue; }
        forwardDevtools(pid);
        ok = await cdpConnect();
        if (!ok) { event('incident', { act: 'cdp-unreachable', pid }); await sleep(10_000); }
    }
    if (!ok) { event('incident', { act: 'fatal-no-cdp' }); process.exit(1); }
    event('beat', { act: 'cdp-connected' });

    if (!(await joinGroup())) {
        event('incident', { act: 'fatal-could-not-join' });
        process.exit(1);
    }
    event('beat', { act: 'joined-group' });

    let lastRejoin = 0;
    while (!shouldStop()) {
        await sleep(60_000);
        let alive = false;
        try {
            alive = await sample();
        } catch (e) {
            event('incident', { act: 'sample-failed', error: String(e?.message || e).slice(0, 150) });
        }
        if (!alive) {
            // app crashed or left the group: relaunch/rejoin (rate-limited)
            if (Date.now() - lastRejoin > 120_000) {
                lastRejoin = Date.now();
                event('incident', { act: 'rejoining' });
                try {
                    const pid = await ensureApp();
                    forwardDevtools(pid);
                    if (!(ws && ws.readyState === 1)) {
                        await cdpConnect();
                    }
                    if (await joinGroup(3)) {
                        event('beat', { act: 'rejoined' });
                    } else {
                        event('incident', { act: 'rejoin-failed' });
                    }
                } catch (e) {
                    event('incident', { act: 'rejoin-error', error: String(e?.message || e).slice(0, 150) });
                }
            }
        }
    }
    event('beat', { act: 'android-observer-end' });
    process.exit(0);
}

process.on('SIGTERM', () => { event('beat', { act: 'sigterm' }); process.exit(0); });
process.on('SIGINT', () => { event('beat', { act: 'sigint' }); process.exit(0); });

main().catch(e => { event('incident', { act: 'fatal', error: String(e?.message || e).slice(0, 200) }); process.exit(1); });
