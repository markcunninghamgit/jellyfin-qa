// Android app e2e round trip: login -> browse -> play -> stop, headless.
//
// The campaign android observer (features/syncplay/campaigns/) needs the
// emulator up and the app pre-configured; this spec is the self-contained
// version: it boots the emulator headless if no device is attached, walks
// the NATIVE connect screen (server address), then drives the WebView
// (login form, library, play) over the WebView devtools CDP endpoint, and
// asserts playback actually started, advanced, and stopped cleanly.
//
// Usage: node clients/android/e2e-roundtrip.mjs
// Env:   BASE (default http://10.0.2.2:8096 - emulator loopback to host)
//        AVD (default testavd), APP (default org.jellyfin.mobile.debug)
//
// Verdict: prints PASS:/FAIL: lines; exit code 0 iff all steps passed.

import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const BASE = process.env.BASE || 'http://10.0.2.2:8096';
const AVD = process.env.AVD || 'testavd';
const APP = process.env.APP || 'org.jellyfin.mobile.debug';
const PORT = 9229;
const CDP = `http://localhost:${PORT}`;
const SDK = process.env.ANDROID_HOME || `${os.homedir()}/android-sdk`;
const ADB = `${SDK}/platform-tools/adb`;
const EMU = `${SDK}/emulator/emulator`;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let failures = 0;
function pass(msg) { console.log(`PASS: ${msg}`); }
function fail(msg) { failures++; console.log(`FAIL: ${msg}`); }
function check(cond, msg) { cond ? pass(msg) : fail(msg); }

function adb(cmd, timeoutMs = 30_000) {
    try {
        return execSync(`${ADB} ${cmd}`, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------- device
async function ensureEmulator() {
    let state = adb('get-state');
    if (state === 'device') { pass('emulator already running'); return true; }
    console.log('booting emulator headless...');
    const proc = spawn(EMU, ['-avd', AVD, '-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'swiftshader_indirect'], {
        detached: true, stdio: 'ignore', env: { ...process.env, ANDROID_HOME: SDK, ANDROID_SDK_ROOT: SDK }
    });
    proc.unref();
    for (let i = 0; i < 120; i++) {
        await sleep(5000);
        if (adb('get-state') === 'device' && adb('shell getprop sys.boot_completed')?.includes('1')) {
            pass(`emulator ${AVD} booted`);
            return true;
        }
    }
    fail('emulator never finished booting');
    return false;
}

function appPid() {
    return adb(`shell pidof ${APP}`) || null;
}

async function ensureApp() {
    let pid = appPid();
    if (!pid) {
        const installed = adb('shell pm list packages').includes(APP.split('.')[0]);
        check(installed, `app installed (${APP})`);
        if (!installed) return null;
        adb(`shell am start -n ${APP}/org.jellyfin.mobile.MainActivity`);
        await sleep(8000);
        pid = appPid();
    }
    check(!!pid, 'app launched');
    return pid;
}

// ---------------------------------------------------------------- CDP
let ws = null;
let msgId = 0;
const pending = new Map();

async function cdpConnect(maxSeconds = 60) {
    for (let i = 0; i < maxSeconds / 5; i++) {
        try {
            const targets = await (await fetch(`${CDP}/json`)).json();
            const page = targets.find(t => t.type === 'page');
            if (page) {
                ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
                await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw.toString());
                    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
                });
                await send('Runtime.enable');
                return page.url;
            }
        } catch { /* not up yet */ }
        await sleep(5000);
    }
    return null;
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
    if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 200));
    return res.result?.result?.value;
}

// ---------------------------------------------------------------- native UI
// The native connect screen (first run / no stored server) is Compose, not
// WebView - drive it with uiautomator taps. Text entry via `adb shell input`.
function uiXml() {
    adb('shell uiautomator dump /sdcard/ui.xml');
    return adb('shell cat /sdcard/ui.xml') || '';
}

function tapText(pattern) {
    const xml = uiXml();
    const nodes = xml.split('>').filter(n => (n.includes(pattern)));
    const clickable = nodes.find(n => n.includes('clickable="true"')) || nodes[0];
    const m = clickable?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!m) return false;
    adb(`shell input tap ${(+m[1] + +m[3]) / 2} ${(+m[2] + +m[4]) / 2}`);
    return true;
}

async function nativeConnect() {
    // Server field: a text-edit node on the connect screen.
    const xml = uiXml();
    const field = xml.split('>').find(n => n.includes('EditText') || /text="[^"]*server/i.test(n));
    const m = field?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!m) return false;
    adb(`shell input tap ${(+m[1] + +m[3]) / 2} ${(+m[2] + +m[4]) / 2}`);
    await sleep(1000);
    adb('shell input keyevent KEYCODE_MOVE_HOME');
    adb('shell input keyevent --longpress KEYCODE_SHIFT_LEFT KEYCODE_MOVE_END');
    adb('shell input keyevent KEYCODE_DEL');
    adb(`shell input text "${BASE.replace(/[:/]/g, (c) => (c === ':' ? '\\:' : ''))}"`.replace(/\\:\/\//, '\\:\\/\\/'));
    await sleep(500);
    if (!tapText('Connect')) return false;
    return true;
}

// ---------------------------------------------------------------- web flow
const FILL_INPUT = `(sel, value) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
}`;

async function videoState() {
    return evaluate(`(() => {
        const v = document.querySelector('video');
        return v ? { time: v.currentTime, paused: v.paused, ready: v.readyState } : null;
    })()`);
}

// ---------------------------------------------------------------- main
async function main() {
    if (!await ensureEmulator()) return finish();
    adb('shell svc power stayon true');
    adb('shell settings put system screen_off_timeout 7200000');

    const pid = await ensureApp();
    if (!pid) return finish();
    adb(`forward tcp:${PORT} localabstract:webview_devtools_remote_${pid}`);

    let url = await cdpConnect();
    if (!url) {
        // No WebView page: the native connect screen is up. Configure the
        // server, then wait for the WebView to come alive.
        check(await nativeConnect(), 'native connect screen driven (server address entered)');
        url = await cdpConnect(60);
    }
    check(!!url, `WebView reachable (${url || 'no page'})`);
    if (!url) return finish();

    // Login form (fresh web session) - tolerate an already-authenticated app.
    if (await evaluate(`!!document.querySelector('#txtManualName')`)) {
        await evaluate(`(${FILL_INPUT})('#txtManualName', 'admin')`);
        await evaluate(`(${FILL_INPUT})('#txtManualPassword', 'adminadmin')`);
        await evaluate(`(() => { document.querySelector('#txtManualPassword').press(
            { key: 'Enter' }); return true; })`).catch(async () => {
            await evaluate(`([...document.querySelectorAll('button')].find(
                b => (b.textContent || '').trim() === 'Sign In')?.click(), true)`);
        });
        await sleep(10_000);
    }
    const signedIn = await evaluate(`!!document.querySelector('button[aria-label="SyncPlay"], [data-syncplay-clock]')`);
    check(signedIn, 'signed in (app shell ready)');

    // Browse: navigate to the Movies library and open the item page.
    await evaluate(`location.hash = '#/movies'`);
    await sleep(6000);
    const cards = await evaluate(`document.querySelectorAll('.card').length`);
    check(cards > 0, `movies library rendered (${cards} cards)`);

    // Play longvideo directly from its details page.
    const played = await evaluate(`(async () => {
        const card = [...document.querySelectorAll('.card')].find(c => (c.textContent || '').includes('longvideo'));
        if (!card) return 'no-card';
        card.click();
        await new Promise(r => setTimeout(r, 4000));
        const btn = document.querySelector('.btnPlay');
        if (!btn) return 'no-play-button';
        btn.click();
        return 'clicked';
    })()`);
    check(played === 'clicked', `playback initiated (${played})`);

    // Playback must actually start and advance.
    let v0 = null, v1 = null;
    for (let i = 0; i < 30; i++) {
        const s = await videoState();
        if (s && !s.paused && s.ready >= 3) { v0 = s; break; }
        await sleep(2000);
    }
    check(!!v0, 'video element reached playing state');
    if (v0) {
        await sleep(8000);
        v1 = await videoState();
        check(!!v1 && v1.time > v0.time, `playback advancing (${v0.time.toFixed(1)}s -> ${v1?.time.toFixed(1)}s)`);
    }

    // Stop: navigate away; the video element must be gone.
    await evaluate(`location.hash = '#/home'`);
    await sleep(5000);
    const after = await videoState();
    check(after === null, 'stopped cleanly (no video element after leaving the player)');

    // Session survives the round trip: the server still lists this client.
    const session = await evaluate(`(async () => {
        let token = null;
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i));
            if (v && v.includes('AccessToken')) {
                try { token = JSON.parse(v).Servers[0].AccessToken; } catch {}
            }
        }
        if (!token) return null;
        const r = await fetch('/Sessions', { headers: { Authorization: 'MediaBrowser Token="' + token + '"' } });
        const list = await r.json();
        const mine = list.find(s => s.Client === 'Jellyfin Mobile (Android)' || /Android/i.test(s.Client || ''));
        return mine ? { id: mine.Id, client: mine.Client, pos: mine.PlayState?.PositionTicks || 0 } : null;
    })()`);
    check(!!session, `app session listed server-side (${session?.client || 'none'})`);

    finish();
}

function finish() {
    if (failures === 0) {
        console.log('ROUNDTRIP PASS');
    } else {
        console.log(`ROUNDTRIP FAIL (${failures} failures)`);
        process.exitCode = 1;
    }
}

await main();
