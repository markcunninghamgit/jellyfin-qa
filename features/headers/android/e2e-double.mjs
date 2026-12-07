// True client-side E2E for the custom-headers feature: the REAL android app
// (debug APK, native media3 player, embedded jellyfin-web) driven through the
// headers-double boundary (setup/headers-double/) - the app-level half the
// node spec (features/headers/api/double-test.mjs) cannot cover.
//
// What this proves, end to end and on a real device:
//   1. the app's connect probe + custom-headers editor carry the CF service
//      token pair through the header-enforcing TLS edge,
//   2. the WebView (no way to attach headers!) gets through via the
//      CF_Authorization cookie bridge (CloudflareAccessManager + the edge's
//      token->cookie issuance, exactly the real Access contract),
//   3. login + browse + NATIVE playback of longvideo work through the
//      tunnel, verified SERVER-SIDE via /Sessions PositionTicks advancing,
//   4. every rejection mode (wrong secret / tunnel down / 403 edge) surfaces
//      as a clean, readable error on the connect screen - never a crash,
//      never HTML parsed as an API response.
//
// Emulator prep done by this script (idempotent, needs an emulator started
// with -writable-system so the system store is writable):
//   - /etc/hosts: jellyfin.test, login.test, other.test -> 10.0.2.2 (the
//     host the edge publishes 8443 on)
//   - edge CA (ca/root.crt) into the system trust store AND into the
//     Conscrypt APEX view of it (Android 14+ snapshots the store at boot:
//     a tmpfs over /apex/com.android.conscrypt/cacerts makes the new CA
//     visible to apps without a reboot)
//
// Usage:  node features/headers/android/e2e-double.mjs
// Env:    AVD (default testavd), APP (default org.jellyfin.mobile.mc.debug -
//         the my-build fork id; override for an upstream-id APK),
//         APK (default: the contrib clone's libre debug APK),
//         ANDROID_HOME (default ~/android-sdk)
// Requires: headers-double up with EDGE_IMPL=caddy (its Caddyfile implements
// the CF_Authorization cookie issuance this spec exercises), `ws` (npm i).
// Artifacts (screenshots, positions, logcat excerpts): test-results/headers-android/
//
// Verdict: PASS:/FAIL: lines + exit code 0 iff all scenarios passed.

import { execSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DOUBLE = path.join(REPO, 'setup/headers-double');
const COMPOSE_FILE = path.join(DOUBLE, 'docker-compose.yml');
const CA = path.join(DOUBLE, 'ca/root.crt');
const ART = path.join(REPO, 'test-results/headers-android');
const EDGE = 'https://jellyfin.test:8443';

// Self-configure TLS trust for the host-side server-truth probes.
if ((process.env.NODE_EXTRA_CA_CERTS || '') !== CA) {
    if (!fs.existsSync(CA)) {
        console.error(`edge CA missing (${CA}) - run: bash setup/headers-double/up.sh`);
        process.exit(1);
    }
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
        stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: CA }
    });
    process.exit(r.status ?? 1);
}

const AVD = process.env.AVD || 'testavd';
// The contrib clone's my-build HEAD installs as org.jellyfin.mobile.mc.debug
// (fork identity: alongside the official app). An APK built from an older
// commit had the upstream id org.jellyfin.mobile.debug - override with APP=.
const APP = process.env.APP || 'org.jellyfin.mobile.mc.debug';
const APK = process.env.APK ||
    path.join(path.dirname(REPO), 'jellyfin-android-contrib/app/build/outputs/apk/libre/debug/jellyfin-android-v0.0.0-dev.1-libre-debug.apk');
const SDK = process.env.ANDROID_HOME || `${os.homedir()}/android-sdk`;
const ADB = `${SDK}/platform-tools/adb`;
const EMU = `${SDK}/emulator/emulator`;
const CDP_PORT = 9330;
const CDP = `http://localhost:${CDP_PORT}`;

// The default service-token pair (mirrors compose defaults).
const PAIR = {
    'CF-Access-Client-Id': 'qa-client-id',
    'CF-Access-Client-Secret': 'qa-client-secret'
};
const DB = {
    user: 'admin', password: 'adminadmin',
    deviceId: 'hd-android-e2e', device: 'hd-e2e-harness', client: 'hd-e2e'
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
let failures = 0;
function pass(msg) { console.log(`PASS: ${msg}`); }
function fail(msg) { failures++; console.log(`FAIL: ${msg}`); }
function check(cond, msg) { cond ? pass(msg) : fail(msg); }

function adb(cmd, timeoutMs = 30_000) {
    try {
        return execSync(`${ADB} ${cmd}`, {
            encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
    } catch {
        return null;
    }
}
function adbOk(cmd, timeoutMs = 30_000) {
    try {
        execSync(`${ADB} ${cmd}`, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] });
        return true;
    } catch {
        return false;
    }
}
function compose(args) {
    return execSync(`docker compose -f ${JSON.stringify(COMPOSE_FILE)} --profile caddy ${args}`, {
        encoding: 'utf8'
    });
}
function composeOk(args) {
    try { compose(args); return true; } catch { return false; }
}

// ---------------------------------------------------------------- server truth
// Host-side probes through the boundary (the pair is attached; the CA is
// trusted via NODE_EXTRA_CA_CERTS).
let adminToken = null;
async function edgeReq(p, { method = 'GET', body, token, headers = {}, boundary = true } = {}) {
    const res = await fetch(EDGE + p, {
        method,
        redirect: 'manual',
        headers: {
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `MediaBrowser Token="${token}", Client="${DB.client}", Device="${DB.device}", DeviceId="${DB.deviceId}", Version="1.0"` } : {}),
            ...(boundary ? PAIR : {}),
            ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, json: await res.json().catch(() => null), res };
}
async function ensureAdminToken() {
    if (adminToken) return adminToken;
    const r = await edgeReq('/Users/AuthenticateByName', {
        method: 'POST',
        headers: { Authorization: `MediaBrowser Client="${DB.client}", Device="${DB.device}", DeviceId="${DB.deviceId}", Version="1.0"` },
        body: { Username: DB.user, Pw: DB.password }
    });
    if (r.status !== 200) throw new Error(`admin auth through the edge failed: ${r.status}`);
    adminToken = r.json.AccessToken;
    return adminToken;
}
async function appPlayState() {
    const token = await ensureAdminToken();
    const r = await edgeReq('/Sessions', { token });
    const mine = (r.json || []).find(s => /android|mobile/i.test((s.Client || '') + ' ' + (s.Device || '')));
    return {
        id: mine?.Id, client: mine?.Client, device: mine?.Device,
        nowPlaying: mine?.NowPlayingItem?.Name ?? null,
        posS: mine?.PlayState?.PositionTicks ? mine.PlayState.PositionTicks / 10_000_000 : null,
        paused: mine?.PlayState?.IsPaused ?? null
    };
}

// ---------------------------------------------------------------- device prep
async function ensureEmulator() {
    if (adb('get-state') === 'device' && adb('shell getprop sys.boot_completed')?.includes('1')) {
        log('emulator already running'); return true;
    }
    log(`booting emulator ${AVD} headless (-writable-system: the CA + hosts prep needs it)...`);
    const proc = spawn(EMU, ['-avd', AVD, '-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'angle_indirect', '-writable-system', '-no-snapshot-save'], {
        detached: true, stdio: 'ignore',
        env: { ...process.env, ANDROID_HOME: SDK, ANDROID_SDK_ROOT: SDK }
    });
    proc.unref();
    for (let i = 0; i < 120; i++) {
        await sleep(5000);
        if (adb('get-state') === 'device' && adb('shell getprop sys.boot_completed')?.includes('1')) {
            log(`emulator ${AVD} booted`); return true;
        }
    }
    fail('emulator never finished booting');
    return false;
}

async function prepDevice() {
    adb('root'); await sleep(2000);
    if (!adbOk('remount')) {
        // First remount after a -writable-system boot sets up overlayfs and
        // asks for a reboot; a second attempt after the reboot succeeds.
        const out = adb('remount') || '';
        if (!/Remount succeeded/.test(out)) {
            fail('adb remount failed - boot the emulator with -writable-system');
            return false;
        }
    }
    // /etc/hosts: point the double's vhosts at the host (10.0.2.2 guest->host).
    let rebooted = false;
    for (const host of ['jellyfin.test', 'login.test', 'other.test']) {
        if (!(adb('shell cat /etc/hosts') || '').includes(host)) {
            adb(`shell "echo '10.0.2.2 ${host} # headers-double' >> /etc/hosts"`);
            rebooted = true;
        }
    }
    // CA: system store + hashed name.
    const hash = execSync(`openssl x509 -subject_hash_old -noout -in ${JSON.stringify(CA)}`, { encoding: 'utf8' }).trim();
    const certPath = `/system/etc/security/cacerts/${hash}.0`;
    if (!adb(`shell ls ${certPath}`)) {
        adb(`push ${JSON.stringify(CA)} /data/local/tmp/root.crt`);
        adb(`shell "cp /data/local/tmp/root.crt ${certPath} && chmod 644 ${certPath}"`);
        rebooted = true;
    }
    if (rebooted) {
        // Both hosts and the system store are snapshotted at boot; a reboot
        // makes them authoritative. (The apex view is handled below.)
        log('hosts/CA changed: rebooting emulator once...');
        adb('reboot'); adb('wait-for-device');
        for (let i = 0; i < 60; i++) {
            await sleep(5000);
            if (adb('shell getprop sys.boot_completed')?.includes('1')) break;
        }
        adb('root'); await sleep(2000); adb('remount');
    }
    const hostsOk = (adb('shell cat /etc/hosts') || '').includes('jellyfin.test');
    const certOk = !!adb(`shell ls ${certPath}`);
    check(hostsOk, 'hosts: jellyfin.test/login.test -> 10.0.2.2 (host edge)');
    check(certOk, `CA in system trust store (${hash}.0)`);
    if (!hostsOk || !certOk) return false;

    // Android 14+ (API 35): apps read the store through the Conscrypt APEX,
    // which snapshotted it at boot - bind-mounting the (now updated) system
    // store over the apex view makes the new CA live again. Two subtleties,
    // both found the hard way:
    //   - zygote runs in its OWN mount namespace: the mount must be done
    //     INSIDE it (nsenter) or app forks never see it;
    //   - do NOT copy files onto a tmpfs over the apex dir: the copies get
    //     appdomain_tmpfs SELinux labels and untrusted_app cannot read them
    //     ("Trust anchor for certification path not found"). The bind mount
    //     keeps the system store's system_security_cacerts_file labels.
    // Does not survive a reboot -> redone on every run; apps must be
    // (re)started after it, which this spec does per scenario anyway.
    const zpid = (adb('shell "ps -A -o PID,NAME | grep -w -e zygote64 -e zygote"') || '').trim().split(/\s+/)[0];
    const zView = `shell ls /proc/${zpid}/root/apex/com.android.conscrypt/cacerts/${hash}.0`;
    if (!adb(zView)) {
        adb(`shell "nsenter -t ${zpid} -m -- mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts"`);
    }
    check(!!adb(zView), `CA visible in zygote's Conscrypt APEX view (app-visible, zygote pid ${zpid})`);
    return true;
}

function installApk() {
    adb(`uninstall ${APP}`);
    const ok = adbOk(`install -r ${JSON.stringify(APK)}`);
    check(ok, `APK installed (${path.basename(APK)})`);
    return ok;
}

// ---------------------------------------------------------------- native UI
// uiautomator-based driving of the Compose connect screen. Nodes are parsed
// from the accessibility dump; every tap is verified against a re-dump when
// it matters (focus moves, text lands in the right field).
function uiNodes() {
    adb('shell uiautomator dump /sdcard/ui.xml');
    const xml = adb('shell cat /sdcard/ui.xml') || '';
    const nodes = [];
    const re = /<node\s+([^>]+?)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
        const attrs = {};
        const are = /(\w[\w-]*)="([^"]*)"/g;
        let a;
        while ((a = are.exec(m[1]))) attrs[a[1]] = a[2];
        const b = (attrs.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
        if (b) nodes.push({
            text: attrs.text || '', desc: attrs['content-desc'] || '',
            cls: attrs.class || '', clickable: attrs.clickable === 'true',
            focused: attrs.focused === 'true',
            x1: +b[1], y1: +b[2], x2: +b[3], y2: +b[4],
            cx: Math.round((+b[1] + +b[3]) / 2), cy: Math.round((+b[2] + +b[4]) / 2)
        });
    }
    return nodes;
}
function editTexts() {
    // y-sorted text fields; entry N's name field = 2N-1, value field = 2N (0-based: 2N-2 / 2N-1)
    return uiNodes().filter(n => n.cls === 'android.widget.EditText').sort((a, b) => a.y1 - b.y1);
}
function findText(pattern, { exact = false, last = false } = {}) {
    const nodes = uiNodes().filter(n =>
        exact ? n.text === pattern : (n.text.includes(pattern) || n.desc.includes(pattern)));
    return nodes.length ? (last ? nodes[nodes.length - 1] : nodes.find(n => n.clickable) || nodes[0]) : null;
}
function tapNode(n) { adb(`shell input tap ${n.cx} ${n.cy}`); }
function tapText(pattern, opts) {
    const n = findText(pattern, opts);
    if (!n) return false;
    tapNode(n);
    return true;
}
function imeShown() {
    return (adb('shell dumpsys input_method') || '').includes('mInputShown=true');
}
function hideIme() {
    // BACK only when the IME is actually shown, so it can never background
    // the app (the connect screen treats BACK as "leave").
    for (let i = 0; i < 4 && imeShown(); i++) {
        adb('shell input keyevent KEYCODE_BACK');
        sleep(1000);
    }
    return !imeShown();
}
async function typeInto(index, text) {
    // Fill the y-sorted EditText #index. The IME is hidden FIRST: with the
    // keyboard open, Compose pans the layout and the target field can end up
    // UNDER the IME - a tap at its dump coordinates then lands on the
    // suggestion strip and inserts garbage into whatever field holds focus.
    // Every attempt re-dumps, verifies FOCUS landed on the right field (by
    // order, not bounds - bounds shift under the IME), clears, types, and
    // verifies the text landed.
    for (let attempt = 0; attempt < 5; attempt++) {
        hideIme();
        await sleep(800);
        let fields = editTexts();
        if (fields.length <= index) { await sleep(800); continue; }
        tapNode(fields[index]);
        await sleep(900);
        fields = editTexts();
        const focusedIdx = fields.findIndex(n => n.focused);
        if (focusedIdx !== index) {
            log(`  typeInto(${index}): focus on field ${focusedIdx} (want ${index}), retrying`);
            continue;
        }
        if (fields[index].text !== '') {
            adb('shell input keyevent KEYCODE_MOVE_HOME');
            adb('shell input keyevent --longpress KEYCODE_SHIFT_LEFT KEYCODE_MOVE_END');
            adb('shell input keyevent KEYCODE_DEL');
            for (let i = 0; i < 40; i++) adb('shell input keyevent KEYCODE_DEL');
            await sleep(300);
            fields = editTexts();
            if (fields[index].text !== '') {
                log(`  typeInto(${index}): could not clear ("${fields[index].text.slice(0, 30)}"), retrying`);
                continue;
            }
        }
        adb(`shell input text '${text.replace(/ /g, '%s')}'`);
        await sleep(600);
        fields = editTexts();
        if (fields[index]?.text === text) return true;
        if (fields[index]) log(`  typeInto(${index}): typed got "${(fields[index].text || '').slice(0, 40)}" (want "${text}"), retrying`);
    }
    return false;
}
function screenshot(name) {
    try {
        execSync(`${ADB} exec-out screencap -p > ${JSON.stringify(path.join(ART, name))}`, { shell: '/bin/bash' });
    } catch { /* cosmetic */ }
}
function appPid() { return adb(`shell pidof ${APP}`) || null; }
function crashInLogcat() {
    const out = adb('shell logcat -d', 20_000) || '';
    return /FATAL EXCEPTION|Force finishing activity.*jellyfin/.test(out) ? out.match(/FATAL EXCEPTION[\s\S]{0,600}/)?.[0] : null;
}

async function freshApp() {
    adb('shell pm clear ' + APP);
    adb(`shell am start -n ${APP}/org.jellyfin.mobile.MainActivity`);
    // Dismiss the battery-optimization notice (up to 3 OK dialogs).
    for (let i = 0; i < 24; i++) {
        await sleep(2500);
        const nodes = uiNodes();
        if (nodes.some(n => n.text === 'Connect to Server')) break;
        const ok = nodes.find(n => n.text === 'OK' && n.clickable) || nodes.find(n => n.text === 'OK');
        if (ok) tapNode(ok);
    }
    for (let i = 0; i < 12; i++) {
        if (uiNodes().some(n => n.text === 'Connect to Server')) return true;
        await sleep(2000);
    }
    return uiNodes().some(n => n.text === 'Connect to Server');
}

// Configure the server + the CF service-token pair in the app's real editor,
// then hit Connect. `secret` allows the reject scenarios to corrupt the pair.
async function connectViaEditor({ secret = PAIR['CF-Access-Client-Secret'], shot = '01-connect-configured.png' } = {}) {
    // 1. server address into the Host field (the only EditText on fresh state)
    check(await typeInto(0, 'https://jellyfin.test:8443'), 'editor: server address typed');
    hideIme();
    // 2. expand Advanced settings, add TWO entries, fill the CF pair
    check(tapText('Advanced settings', { exact: true }), 'editor: Advanced settings expanded');
    await sleep(1200);
    check(tapText('Add header', { exact: true }), 'editor: entry 1 added');
    await sleep(1200);
    check(await typeInto(1, 'CF-Access-Client-Id'), 'editor: header 1 name typed');
    check(await typeInto(2, 'qa-client-id'), 'editor: header 1 value typed');
    hideIme();
    check(tapText('Add header', { exact: true }), 'editor: entry 2 added');
    await sleep(1200);
    check(await typeInto(3, 'CF-Access-Client-Secret'), 'editor: header 2 name typed');
    check(await typeInto(4, secret), `editor: header 2 value typed (${secret === PAIR['CF-Access-Client-Secret'] ? 'correct' : 'WRONG'} secret)`);
    screenshot(shot);
    // 3. hide the IME (BACK only while it is shown) and connect
    check(hideIme(), 'editor: keyboard hidden');
    check(tapText('Connect', { exact: true }), 'Connect tapped');
}

// ---------------------------------------------------------------- CDP (WebView)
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
function send(method, params = {}) {
    return new Promise((resolve, reject) => {
        const mid = ++msgId;
        const timer = setTimeout(() => { pending.delete(mid); reject(new Error(`cdp timeout: ${method}`)); }, 20_000);
        pending.set(mid, (msg) => { clearTimeout(timer); resolve(msg); });
        try { ws.send(JSON.stringify({ id: mid, method, params })); }
        catch (e) { clearTimeout(timer); pending.delete(mid); reject(e); }
    });
}
async function evaluate(expr) {
    const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 200));
    return res.result?.result?.value;
}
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
function forwardCdp() {
    const pid = appPid();
    if (pid) adb(`forward tcp:${CDP_PORT} localabstract:webview_devtools_remote_${pid}`);
}

// ---------------------------------------------------------------- edge knobs
// Recreate the edge with a new rejection mode and wait until it answers.
// The poll is header-less: with a valid pair the edge always proxies (200),
// so the mode is observable only on a bare probe.
async function setRejectMode(mode) {
    const env = { ...process.env, REJECT_SNIPPET: mode };
    execSync(`docker compose -f ${JSON.stringify(COMPOSE_FILE)} --profile caddy up -d --no-deps --force-recreate edge`, { env, encoding: 'utf8' });
    for (let i = 0; i < 30; i++) {
        const r = await edgeReq('/System/Info/Public', { boundary: false }).catch(() => null);
        if (r?.status === (mode === 'reject403' ? 403 : 302)) return true;
        await sleep(1000);
    }
    return false;
}

// ---------------------------------------------------------------- scenarios
// Wait for the connect attempt to settle: either the app moved to the
// WebView (success) or the connect screen shows its error text. A WebView
// page at login.test means the header pair passed but the CF_Authorization
// cookie bridge failed (the web client was bounced to the Access login).
async function connectOutcome(timeoutS) {
    for (let i = 0; i < timeoutS / 3; i++) {
        await sleep(3000);
        if (!appPid()) return { connected: false, crashed: true };
        forwardCdp();
        const url = await (async () => {
            try {
                const targets = await (await fetch(`${CDP}/json`, { signal: AbortSignal.timeout(2000) })).json();
                const page = targets.find(t => t.type === 'page');
                return page?.url ?? null;
            } catch { return null; }
        })();
        if (url && url.startsWith(EDGE)) return { connected: true, url };
        if (url && url.includes('login.test')) return { connected: false, loginPage: url };
        const nodes = uiNodes();
        const err = nodes.find(n => n.text.includes('without success') || n.text.includes('Unable to reach server'));
        if (err) return { connected: false, error: true };
        // still probing (spinner replaces the buttons)
    }
    return { connected: false, error: false };
}

async function assertCleanRejection(scenario, screenshotName) {
    const pid = appPid();
    check(!!pid, `${scenario}: app process alive (no crash)`);
    const crash = crashInLogcat();
    check(!crash, `${scenario}: no FATAL EXCEPTION in logcat`);
    if (crash) log(`  crash excerpt: ${crash.slice(0, 300)}`);
    const nodes = uiNodes();
    const errText = nodes.find(n => n.text.includes('without success'))?.text
        || nodes.find(n => n.text.includes('Unable to reach server'))?.text || '';
    check(!!errText, `${scenario}: clean error message rendered (not HTML, not a crash)`);
    if (errText) log(`  error text: "${errText.replace(/\n/g, ' | ').slice(0, 160)}"`);
    const stillConnectScreen = nodes.some(n => n.text === 'Connect to Server');
    check(stillConnectScreen, `${scenario}: connect screen still usable (retry possible)`);
    screenshot(screenshotName);
    return !!pid && !crash && !!errText && stillConnectScreen;
}

async function scenarioHappy() {
    log('=== A: happy path (connect with headers -> login -> browse -> play) ===');
    adb('shell logcat -c');
    check(await freshApp(), 'A: fresh app at connect screen');
    await connectViaEditor();

    const out = await connectOutcome(120);
    if (out.crashed) {
        const crash = crashInLogcat();
        check(false, `A: connect attempt CRASHED the app${crash ? `: ${crash.split('\n').slice(0, 3).join(' / ')}` : ''}`);
    }
    if (out.loginPage) {
        check(false, `A: WebView landed on the Access login page (${out.loginPage}) - the CF_Authorization cookie bridge failed`);
        const exch = (adb('shell logcat -d', 20_000) || '').match(/Cloudflare Access[^\n]*/)?.[0];
        if (exch) log(`  logcat: ${exch}`);
    }
    check(out.connected, `A: connected through the boundary (WebView at ${out.url || 'never'})`);
    if (!out.connected) {
        screenshot('A-connect-failed.png');
        const crash = crashInLogcat();
        if (crash) log(`  crash: ${crash.slice(0, 400)}`);
        const ssl = (adb('shell logcat -d', 20_000) || '').match(/Trust anchor[^\n]*|SSLException[^\n]*|SecureConnectionException[^\n]*/)?.[0];
        if (ssl) log(`  TLS diagnostic: ${ssl}`);
        return;
    }
    check(out.url.startsWith(EDGE), 'A: WebView served jellyfin-web (cookie bridge works, not the login.test rejection page)');

    forwardCdp();
    const cdpUrl = await cdpConnect(60);
    check(!!cdpUrl, `A: WebView CDP session up (${cdpUrl || 'none'})`);
    if (!cdpUrl) return;

    // Log in through the WebView (web traffic = cookie-authenticated).
    await evaluate(`location.hash = '#/login'`);
    let loginForm = false;
    for (let i = 0; i < 15; i++) {
        loginForm = await evaluate(`!!document.querySelector('#txtManualName')`).catch(() => false);
        if (loginForm) break;
        await sleep(2000);
    }
    check(loginForm, 'A: web login form reached');
    if (loginForm) {
        await evaluate(`(() => {
            const set = (sel, v) => { const el = document.querySelector(sel); if (!el) return false;
                const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
                if (setter) setter.call(el, v); else el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
            return set('#txtManualName', ${JSON.stringify(DB.user)}) && set('#txtManualPassword', ${JSON.stringify(DB.password)});
        })()`);
        await evaluate(`(async () => {
            const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'Sign In');
            if (btn) { btn.click(); return 'clicked'; }
            const pass = document.querySelector('#txtManualPassword'); if (pass) { pass.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); return 'enter'; }
            return 'none';
        })()`);
        await sleep(12_000);
    }
    const authed = await evaluate(`(async () => {
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i));
            if (v && v.includes('AccessToken')) {
                try { const t = JSON.parse(v).Servers[0].AccessToken;
                    const r = await fetch('/Sessions', { headers: { Authorization: 'MediaBrowser Token="' + t + '"' } });
                    return r.status === 200;
                } catch {}
            }
        }
        return false;
    })()`).catch(() => false);
    check(authed, 'A: authenticated through the boundary (stored token accepted by REST)');
    screenshot('02-connected-webview.png');

    // Browse the library.
    await evaluate(`location.hash = '#/movies'`);
    let cards = 0;
    for (let i = 0; i < 15; i++) {
        cards = await evaluate(`[...document.querySelectorAll('.card')].filter(c => c.offsetParent !== null).length`).catch(() => 0);
        if (cards > 0) break;
        await sleep(2000);
    }
    check(cards > 0, `A: movies library rendered through the boundary (${cards} cards)`);

    // Play longvideo (native media3; no <video> element ever exists).
    const token = await ensureAdminToken();
    const items = await edgeReq('/Items?recursive=true&includeItemTypes=Movie&limit=5', { token });
    const item = items.json?.Items?.find(i => /longvideo/i.test(i.Name || '')) || items.json?.Items?.[0];
    check(!!item, 'A: movie item resolved server-side');
    if (!item) return;
    log(`  item: ${item.Name} (${item.Id})`);
    await evaluate(`location.hash = '#/details?id=${item.Id}&serverId=${item.ServerId}'`);
    let tapped = false;
    for (let i = 0; i < 15; i++) {
        await sleep(2000);
        if (await evaluate(`!!document.querySelector('.btnPlay')`).catch(() => false)) {
            tapped = await realTap('.btnPlay');
            break;
        }
    }
    check(tapped, 'A: playback initiated (real tap on Play)');
    screenshot('03-playback-starting.png');

    // Server-side truth: now-playing must appear and ADVANCE.
    let v0 = null;
    for (let i = 0; i < 20; i++) {
        const st = await appPlayState().catch(() => null);
        if (st && st.nowPlaying && !st.paused) { v0 = st; break; }
        await sleep(3000);
    }
    check(!!v0, `A: playback started server-side (now playing: ${v0?.nowPlaying ?? 'none'}, client: ${v0?.client})`);
    if (v0) {
        log(`  position sample 1: ${v0.posS?.toFixed(1)}s`);
        await sleep(30_000);
        const v1 = await appPlayState().catch(() => null);
        log(`  position sample 2 (+30s): ${v1?.posS?.toFixed(1)}s`);
        check(v1 && v1.posS > v0.posS + 5,
            `A: playback ADVANCING through the boundary (${v0.posS?.toFixed(1)}s -> ${v1?.posS?.toFixed(1)}s, native media3 range requests carry the headers)`);
        fs.appendFileSync(path.join(ART, 'positions.txt'),
            `${new Date().toISOString()} ${v0.posS?.toFixed(1)} -> ${v1?.posS?.toFixed(1)} (${v1?.nowPlaying})\n`);
        screenshot('04-playback-running.png');

        // Stop with the media stop key; server must see it end.
        adb('shell input keyevent 86');
        let stopped = false;
        for (let i = 0; i < 10; i++) {
            const st = await appPlayState().catch(() => null);
            if (st && !st.nowPlaying) { stopped = true; break; }
            await sleep(2000);
        }
        check(stopped, 'A: stopped cleanly (server: no now-playing after media stop)');
    }

    // --- in-session tunnel down: the connected app must surface it cleanly --
    log('A+: tunnel down while connected...');
    check(composeOk('stop frpc'), 'A+: frpc stopped');
    await sleep(2000);
    let webErr = null;
    for (let i = 0; i < 3; i++) {
        webErr = await evaluate(`fetch('/System/Info/Public', { signal: AbortSignal.timeout(5000) }).then(r => 'status-' + r.status).catch(e => String(e.name || e.message || e))`).catch(e => String(e));
        if (webErr && !String(webErr).startsWith('status-2')) break;
        await sleep(2000);
    }
    const aliveMid = appPid();
    check(!!aliveMid && !/TypeError/.test(String(webErr)), `A+: tunnel down surfaces as a network error in the web session (${webErr})`);
    check(!!appPid(), 'A+: app alive with the tunnel down');
    screenshot('05-tunnel-down.png');

    // Tunnel back up: the web session must recover without an app restart.
    check(composeOk('start frpc'), 'A+: frpc started again');
    let recovered = false;
    for (let i = 0; i < 30; i++) {
        const r = await edgeReq('/System/Info/Public').catch(() => null);
        if (r?.status === 200) { recovered = true; break; }
        await sleep(1000);
    }
    check(recovered, 'A+: tunnel restored (edge serves again)');
    let webOk = null;
    for (let i = 0; i < 12 && webOk !== 'ok-200'; i++) {
        webOk = await evaluate(`fetch('/System/Info/Public', { signal: AbortSignal.timeout(5000) }).then(r => 'ok-' + r.status).catch(e => 'err-' + String(e.name || e))`).catch(() => 'err-cdp');
        if (webOk !== 'ok-200') await sleep(5000);
    }
    check(webOk === 'ok-200', `A+: connected app recovers after the tunnel returns (${webOk})`);
    screenshot('06-recovered.png');

    const crash = crashInLogcat();
    check(!crash, 'A: no FATAL EXCEPTION across the whole happy path');
    if (crash) log(`  crash excerpt: ${crash.slice(0, 400)}`);
}

async function scenarioRejectFresh(name, { secret, screenshotName, shot = screenshotName, preEdge }) {
    log(`=== ${name} ===`);
    adb('shell logcat -c');
    if (preEdge) await preEdge();
    check(await freshApp(), `${name}: fresh app at connect screen`);
    await connectViaEditor({ secret, shot });
    const out = await connectOutcome(150);
    check(!out.connected, `${name}: connect refused (boundary rejects, app did NOT connect)`);
    await assertCleanRejection(name, screenshotName);
}

async function main() {
    fs.mkdirSync(ART, { recursive: true });
    log('headers-double android E2E starting');

    // Preconditions: the double must be up, caddy edge (it implements the
    // CF_Authorization cookie bridge), frpc running.
    const containers = execSync(`docker ps --format '{{.Names}}'`, { encoding: 'utf8' });
    if (!containers.includes('headers-double-edge-1')) {
        console.error('headers-double caddy edge not running - run: bash setup/headers-double/up.sh');
        process.exit(1);
    }
    const noHdr = await edgeReq('/System/Info/Public', { boundary: false }).catch(() => null);
    check(noHdr?.status === 302, 'boundary intact: probe without headers -> 302 (before anything)');
    const withHdr = await edgeReq('/System/Info/Public').catch(() => null);
    check(withHdr?.status === 200, 'boundary intact: probe with the CF pair -> 200');
    const cookieOnly = await fetch(`${EDGE}/System/Info/Public`, {
        headers: { Cookie: 'CF_Authorization=eyJhbGciOiJub25lIn0.eyJleHAiOjk5OTk5OTk5OTl9.qa-double-signature' }
    }).catch(() => null);
    check(cookieOnly?.status === 200, 'boundary: valid CF_Authorization cookie alone -> 200 (the WebView path)');
    await ensureAdminToken();
    const items = await edgeReq('/Items?recursive=true&includeItemTypes=Movie&limit=1', { token: adminToken });
    check(items.json?.TotalRecordCount > 0, 'origin: longvideo indexed (playback test possible)');

    if (!await ensureEmulator()) return finish();
    adb('shell svc power stayon true');
    adb('shell settings put system screen_off_timeout 7200000');
    if (!await prepDevice()) return finish();
    if (!installApk()) return finish();

    // A. happy path (also asserts the in-session tunnel down/up + recovery)
    await scenarioHappy();

    // B. wrong secret in the editor -> clean connect error
    await scenarioRejectFresh('B: wrong CF secret', {
        secret: 'wrong-secret', screenshotName: '07-reject-wrong-secret.png'
    });

    // C. correct headers but the tunnel is down -> clean connect error
    await scenarioRejectFresh('C: tunnel down (frpc stopped)', {
        screenshotName: '08-reject-tunnel-down.png',
        preEdge: async () => {
            check(composeOk('stop frpc'), 'C: frpc stopped');
            const r = await edgeReq('/System/Info/Public').catch(() => null);
            check(r?.status === 502, `C: edge answers 502 with the tunnel down (not a silent success)`);
        }
    });
    check(composeOk('start frpc'), 'C: frpc started again');
    let tunnelBack = false;
    for (let i = 0; i < 30; i++) {
        const r = await edgeReq('/System/Info/Public').catch(() => null);
        if (r?.status === 200) { tunnelBack = true; break; }
        await sleep(1000);
    }
    check(tunnelBack, 'C: tunnel restored');

    // D. generic-proxy rejection mode (403 instead of 302): valid traffic must
    // still pass, and a refused client must surface it cleanly.
    check(await setRejectMode('reject403'), 'D: edge recreated in reject403 mode');
    adb('shell logcat -c');
    check(await freshApp(), 'D1 (403 mode, valid pair): fresh app at connect screen');
    await connectViaEditor({ shot: '09a-403-valid-pair.png' });
    const d1 = await connectOutcome(120);
    check(d1.connected, `D1 (403 mode, valid pair): still connects through the boundary (${d1.url || 'never'})`);
    if (!d1.connected) screenshot('09a-403-valid-pair-failed.png');
    adb('shell logcat -c');
    check(await freshApp(), 'D2 (403 mode, wrong secret): fresh app at connect screen');
    await connectViaEditor({ secret: 'wrong-secret', shot: '09b-403-wrong-secret.png' });
    const d2 = await connectOutcome(150);
    check(!d2.connected, 'D2 (403 mode, wrong secret): connect refused (403, app did NOT connect)');
    await assertCleanRejection('D2: 403 rejection mode', '09-reject-403.png');
    check(await setRejectMode('reject302'), 'D: edge restored to reject302');

    // Boundary intact after everything.
    const finalProbe = await edgeReq('/System/Info/Public', { boundary: false }).catch(() => null);
    check(finalProbe?.status === 302, 'boundary intact: no-header probe still 302 (after everything)');

    finish();
}

function finish() {
    // Leave the double in its default state regardless of the verdict.
    try { compose('start frpc'); } catch { /* already up */ }
    console.log(failures === 0
        ? '\nHEADERS-ANDROID E2E PASS'
        : `\nHEADERS-ANDROID E2E FAIL (${failures} failures)`);
    console.log(`artifacts: ${ART}`);
    try { ws?.close(); } catch { /* already closed */ }
    process.exitCode = failures ? 1 : 0;
    process.exit(process.exitCode);
}

main().catch((e) => {
    console.error(`FAILED: ${e.stack || e.message}`);
    fail('aborted by an unexpected error (see FAILED above)');
    finish();
});
