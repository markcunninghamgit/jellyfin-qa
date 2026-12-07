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
import { api, ADMIN_PW } from '../../lib/api.mjs';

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
    const proc = spawn(EMU, ['-avd', AVD, '-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'angle_indirect'], {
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
    }
    // Always bring to front (the emulator may be sitting on the launcher)
    // and dismiss the startup system dialogs (battery-optimization notice).
    adb(`shell am start -n ${APP}/org.jellyfin.mobile.MainActivity`);
    await sleep(8000);
    for (let i = 0; i < 3; i++) {
        if (!uiXml().includes('text=\"OK\"') && !uiXml().includes('text="OK"')) break;
        tapText('OK');
        await sleep(1500);
    }
    pid = appPid();
    check(!!pid, 'app launched (dialogs dismissed)');
    return pid;
}

// ---------------------------------------------------------------- CDP
let ws = null;
let msgId = 0;
const pending = new Map();

async function cdpConnect(maxSeconds = 60) {
    for (let i = 0; i < maxSeconds / 5; i++) {
        try {
            const targets = await (await fetch(`${CDP}/json`, { signal: AbortSignal.timeout(3000) })).json();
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

// Every CDP call is bounded: a page reload can invalidate the execution
// context and leave the promise pending forever.
function send(method, params = {}) {
    return new Promise((resolve, reject) => {
        const mid = ++msgId;
        const timer = setTimeout(() => {
            pending.delete(mid);
            reject(new Error(`cdp timeout: ${method}`));
        }, 20_000);
        pending.set(mid, (msg) => { clearTimeout(timer); resolve(msg); });
        try {
            ws.send(JSON.stringify({ id: mid, method, params }));
        } catch (e) {
            clearTimeout(timer); pending.delete(mid);
            reject(e);
        }
    });
}

async function evaluate(expr) {
    try {
        const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 200));
        return res.result?.result?.value;
    } catch (e) {
        // The page may have reloaded (hash route transitions can do a full
        // load): reconnect the CDP session once and retry the expression.
        try { ws.close(); } catch { /* already closed */ }
        const pid = appPid();
        if (!pid) throw e;
        adb(`forward tcp:${PORT} localabstract:webview_devtools_remote_${pid}`);
        if (!await cdpConnect(30)) throw e;
        const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        return res.result?.result?.value;
    }
}

// Dispatches a REAL tap (CDP input event) at the center of the first
// element matching the selector - a trusted user gesture, which matters
// for starting playback (an untrusted JS click can be ignored by the
// WebView's media gesture policy).
async function realTap(selector) {
    const rect = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    })()`);
    if (!rect) return false;
    const { x, y } = JSON.parse(rect);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return true;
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

// ---------------------------------------------------------------- server truth
// The app plays via the NATIVE media3 player - no <video> element ever
// exists in the WebView - so playback is verified server-side: the app's
// session must report a now-playing item with an advancing position.
async function appPlayState() {
    const auth = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId: 'e2e-roundtrip-harness',
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    const token = auth.data.AccessToken;
    const list = await api('/Sessions', { token, deviceId: 'e2e-roundtrip-harness' });
    const mine = (list.data || []).find(s => /android|mobile/i.test((s.Client || '') + ' ' + (s.Device || '')));
    return {
        id: mine?.Id, client: mine?.Client,
        nowPlaying: mine?.NowPlayingItem?.Name ?? null,
        posS: mine?.PlayState?.PositionTicks ? mine.PlayState.PositionTicks / 10_000_000 : null,
        paused: mine?.PlayState?.IsPaused ?? null
    };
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

    // Sign in: force the login route, and if the form appears, fill it.
    // (The guest shell ALSO shows the SyncPlay button, so the button alone
    // is not proof of an authenticated session - verify with REST after.)
    await evaluate(`location.hash = '#/login'`);
    let loginForm = false;
    for (let i = 0; i < 15; i++) {
        loginForm = await evaluate(`!!document.querySelector('#txtManualName')`).catch(() => false);
        if (loginForm) break;
        await sleep(2000);
    }
    if (loginForm) {
        await evaluate(`(${FILL_INPUT})('#txtManualName', 'admin')`);
        await evaluate(`(${FILL_INPUT})('#txtManualPassword', 'adminadmin')`);
        await evaluate(`(async () => {
            const pass = document.querySelector('#txtManualPassword');
            if (pass && pass.press) { await pass.press('Enter'); return 'pressed'; }
            const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'Sign In');
            if (btn) { btn.click(); return 'clicked'; }
            return 'none';
        })()`);
        await sleep(12_000);
    }

    // Authenticated = the stored token is accepted by REST.
    const authed = await evaluate(`(async () => {
        let token = null;
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i));
            if (v && v.includes('AccessToken')) {
                try { token = JSON.parse(v).Servers[0].AccessToken; } catch {}
            }
        }
        if (!token) return false;
        const r = await fetch('/Sessions', { headers: { Authorization: 'MediaBrowser Token="' + token + '"' } });
        return r.status === 200;
    })()`).catch(() => false);
    check(authed, 'authenticated (stored token accepted by REST)');

    // Browse: navigate to the Movies library and open the item page.
    await evaluate(`location.hash = '#/movies'`);
    let cards = 0;
    for (let i = 0; i < 15; i++) {
        cards = await evaluate(`[...document.querySelectorAll('.card')].filter(c => c.offsetParent !== null).length`).catch(() => 0);
        if (cards > 0) break;
        await sleep(2000);
    }
    check(cards > 0, `movies library rendered (${cards} cards)`);

    // Play longvideo from its details page. Card clicks (synthetic or
    // cardContent) do not drive the router in the app WebView, so navigate
    // the route directly after looking the item up over REST.
    const played = await evaluate(`(async () => {
        let token = null;
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i));
            if (v && v.includes('AccessToken')) {
                try { token = JSON.parse(v).Servers[0].AccessToken; } catch {}
            }
        }
        if (!token) return 'no-token';
        const r = await fetch('/Items?recursive=true&includeItemTypes=Movie&searchTerm=longvideo&limit=1', {
            headers: { Authorization: 'MediaBrowser Token="' + token + '"' }
        });
        const item = (await r.json()).Items[0];
        if (!item) return 'no-item';
        return JSON.stringify({ id: item.Id, serverId: item.ServerId });
    })()`);
    check(!!played, `item looked up over REST (${played})`);
    if (!played) return finish();
    const { id, serverId } = JSON.parse(played);
    await evaluate(`location.hash = '#/details?id=${id}&serverId=${serverId}'`);
    let tapped = false;
    for (let i = 0; i < 15; i++) {
        await sleep(2000);
        if (await evaluate(`!!document.querySelector('.btnPlay')`).catch(() => false)) {
            tapped = await realTap('.btnPlay');
            break;
        }
    }
    check(tapped, 'playback initiated (real tap on Play)');

    // Playback must actually start and advance (server-side truth - the
    // app's player surface is native media3, not a WebView video element).
    let v0 = null;
    for (let i = 0; i < 20; i++) {
        const st = await appPlayState().catch(() => null);
        if (st && st.nowPlaying === 'longvideo' && !st.paused) { v0 = st; break; }
        await sleep(3000);
    }
    check(!!v0, `playback started (app session now playing: ${v0?.nowPlaying ?? 'none'})`);
    if (v0) {
        await sleep(8000);
        const v1 = await appPlayState().catch(() => null);
        check(v1 && v1.posS > v0.posS, `playback advancing (${v0.posS?.toFixed(1)}s -> ${v1?.posS?.toFixed(1)}s)`);
    }

    // Stop with the media stop key and verify the server sees it end.
    adb('shell input keyevent 86'); // KEYCODE_MEDIA_STOP
    let stopped = false;
    for (let i = 0; i < 10; i++) {
        const st = await appPlayState().catch(() => null);
        if (st && !st.nowPlaying) { stopped = true; break; }
        await sleep(2000);
    }
    check(stopped, 'stopped cleanly (server: no now-playing item after media stop)');

    // The app session itself survives the round trip.
    const session = await appPlayState().catch(() => null);
    check(!!session?.id, `app session listed server-side (${session?.client || 'none'})`);

    finish();
}

function finish() {
    if (failures === 0) {
        console.log('ROUNDTRIP PASS');
    } else {
        console.log(`ROUNDTRIP FAIL (${failures} failures)`);
        process.exitCode = 1;
    }
    // The CDP websocket would keep the event loop alive forever - close
    // it and exit explicitly (a hung node process blocks any wrapper that
    // waits for us, e.g. the campaign ANDROID_E2E beat).
    try { ws?.close(); } catch { /* already closed */ }
    process.exit(process.exitCode || 0);
}

await main();
