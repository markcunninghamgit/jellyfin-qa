// Drives the Jellyfin Android app's WebView via raw CDP (the WebView devtools
// endpoint does not support Playwright's connectOverCDP). Re-runnable.
// Requires: emulator running, app open, clients/android/webview-devtools.sh forwarded.
//
// Usage: node webview.mjs <flow>   (state | login | syncplay | eval)
//   eval: extra CLI arg is a JS expression evaluated in the page.
import WebSocket from 'ws';

const FLOW = process.argv[2] || 'state';

const targets = await (await fetch('http://localhost:9222/json')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) throw new Error('no page target in WebView');
console.log('WebView:', page.url);

const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

let id = 0;
const pending = new Map();
ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
        if (process.env.WEBVIEW_ALL_CONSOLE || /syncplay|sync play|web socket|websocket/i.test(text)) console.log('WEBVIEW:', text.slice(0, 220));
    }
});

// Dispatches a real mouse click at the center of the first element matching
// the selector, using CDP input events so the WebView counts a user gesture.
const realTap = async (selector) => {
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
};

const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
});

await send('Runtime.enable');

async function evaluate(expr) {
    const res = await send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true
    });
    if (res.result?.exceptionDetails) {
        throw new Error('evaluate failed: ' + JSON.stringify(res.result.exceptionDetails).slice(0, 400));
    }
    return res.result?.result?.value;
}

// Helpers evaluated inside the WebView.
const CLICK_BUTTON = `(label) => {
    const btn = [...document.querySelectorAll('button, [role="button"]')]
        .find(b => (b.getAttribute('aria-label') || b.textContent || '').trim() === label);
    if (!btn) return false;
    btn.click();
    return true;
}`;

const CLICK_TEXT = `(label) => {
    const all = [...document.querySelectorAll('button, [role="button"], .actionSheetMenuItem, li, [role="menuitem"]')];
    const el = all
        .filter(b => ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).includes(label))
        .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
    if (!el) return false;
    el.click();
    return true;
}`;

const FILL_INPUT = `(sel, value) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    // React controlled inputs ignore a plain value assignment; set through
    // the native descriptor so the change reaches React's onChange.
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
}`;

if (FLOW === 'state') {
    const state = await evaluate(`(() => ({
        url: location.href,
        ua: navigator.userAgent.slice(0, 140),
        hasNativePlayer: typeof window.NativePlayer !== 'undefined',
        hasNativePlayerApi: typeof window.JellyfinNativePlayer !== 'undefined',
        video: !!document.querySelector('video')
    }))()`);
    console.log(JSON.stringify(state, null, 2));
} else if (FLOW === 'login') {
    await evaluate(`(${FILL_INPUT})('#txtManualName', 'admin')`);
    await evaluate(`(${FILL_INPUT})('#txtManualPassword', 'adminadmin')`);
    const submitted = await evaluate(`(${CLICK_BUTTON})('Sign In')`);
    console.log('sign in clicked:', submitted);
    await new Promise((r) => setTimeout(r, 10000));
    console.log('after login:', await evaluate('location.href'));
} else if (FLOW === 'syncplay') {
    const clicked = await evaluate(`(${CLICK_BUTTON})('SyncPlay')`);
    console.log('syncplay button clicked:', clicked);
    await new Promise((r) => setTimeout(r, 2000));
    const menu = await evaluate(`(() => {
        const m = document.querySelector('#app-sync-play-menu');
        return m ? (m.textContent || '').trim().slice(0, 300) : null;
    })()`);
    console.log('menu:', menu);
    await evaluate(`document.querySelector('[aria-label="SyncPlay"]')?.blur(); window.scrollTo(0,0); true`);
} else if (FLOW === 'groupe2e') {
    // Full SyncPlay round trip inside the app WebView: create a group,
    // play the short test video in group mode, verify the banner and the
    // html player actually playing (the native player declines while
    // SyncPlay is enabled), then leave the group.
    const WAIT = async (ms) => new Promise((r) => setTimeout(r, ms));

    // The WebView caches index.html; drop the cache so the app runs the web
    // build the server currently ships, then reload and wait for the shell.
    await send('Network.enable');
    await send('Network.clearBrowserCache');
    await evaluate('location.reload(); true');
    await WAIT(12_000);
    console.log('reloaded:', await evaluate('location.href'));
    let syncBtn = false;
    for (let i = 0; i < 15 && !syncBtn; i++) {
        syncBtn = await evaluate(`!!document.querySelector('button[aria-label="SyncPlay"]')`);
        if (!syncBtn) await WAIT(1000);
    }
    console.log('app ready:', syncBtn);

    // Open the SyncPlay menu (keep trying; it animates in).
    await evaluate(`(${CLICK_BUTTON})('SyncPlay')`);
    let menuUp = false;
    for (let i = 0; i < 10 && !menuUp; i++) {
        menuUp = await evaluate(`!!document.querySelector('#app-sync-play-menu')`);
        if (!menuUp) await WAIT(500);
    }
    console.log('menu open:', menuUp);
    if (!menuUp) process.exit(1);

    // Create the group.
    await evaluate(`(${CLICK_TEXT})('Create a new group')`);
    let named = false;
    for (let i = 0; i < 10 && !named; i++) {
        named = await evaluate(`!!document.querySelector('#sync-play-group-name')`);
        if (!named) await WAIT(500);
    }
    console.log('name dialog open:', named);
    // Modern layout uses the CreateGroupDialog input; the mobile layout
    // falls back to the generic prompt's #txtInput.
    const filled = await evaluate(`(${FILL_INPUT})('#sync-play-group-name', 'App Group')`) ||
        await evaluate(`(${FILL_INPUT})('#txtInput', 'App Group')`);
    console.log('name filled:', filled);
    await evaluate(`(${CLICK_TEXT})('OK')`);
    let banner = null;
    for (let i = 0; i < 10 && !banner; i++) {
        banner = await evaluate(`document.querySelector('[data-syncplay-clock]')?.innerText || null`);
        if (!banner) await WAIT(1000);
    }
    console.log('banner after create:', JSON.stringify(banner));

    // Play the short test video in group mode.
    await evaluate(`location.hash = '#/movies'`);
    await WAIT(3000);
    for (let i = 0; i < 5; i++) {
        const found = await evaluate(`!![...document.querySelectorAll('.card')].find(c => c.textContent.includes('testvideo'))`);
        if (found) break;
        await WAIT(2000);
    }
    // On the mobile layout clicking the card itself does not navigate;
    // follow the card's detail link instead.
    const opened = await evaluate(`(() => {
        const card = [...document.querySelectorAll('.card')].find(c => c.textContent.includes('testvideo'));
        if (!card) return 'no card';
        const link = card.querySelector('a[href*="#/details"]') || card.querySelector('a');
        if (link) { location.hash = link.getAttribute('href').slice(1); return 'navigated'; }
        card.click();
        return 'clicked';
    })()`);
    console.log('card:', opened);
    await WAIT(2500);
    let playBtn = false;
    for (let i = 0; i < 10 && !playBtn; i++) {
        playBtn = await evaluate(`!!document.querySelector('.btnPlay')`);
        if (!playBtn) await WAIT(500);
    }
    console.log('detail page:', playBtn);
    const playClicked = await realTap('.btnPlay');
    console.log('play clicked (real tap):', playClicked);
    let confirmState = 'none';
    for (let i = 0; i < 10 && confirmState === 'none'; i++) {
        const dialogUp = await evaluate(`!!document.querySelector('.actionSheet, [role="dialog"]')`);
        if (!dialogUp) { confirmState = 'none'; }
        else {
            await evaluate(`(() => {
                const dialog = document.querySelector('.actionSheet, [role="dialog"]');
                const item = [...dialog.querySelectorAll('button, [role="button"]')]
                    .find(b => (b.textContent || '').includes('Play for everyone'));
                if (item) item.dataset.__tap = '1';
            })()`);
            const tapped = await realTap('.actionSheet [data-__tap="1"], [role="dialog"] [data-__tap="1"]');
            confirmState = tapped ? 'group play' : 'no group option';
        }
        if (confirmState === 'none') await WAIT(500);
    }
    console.log('confirm:', confirmState);

    // Wait for the video to start, then sample the position.
    let playing = false;
    let lastVideo = null;
    for (let i = 0; i < 25 && !playing; i++) {
        await WAIT(3000);
        lastVideo = await evaluate(`(() => {
            const v = document.querySelector('video');
            return v ? JSON.stringify({ time: Math.round(v.currentTime), paused: v.paused, ready: v.readyState }) : null;
        })()`);
        try {
            const s = JSON.parse(lastVideo);
            if (s && !s.paused && s.time > 0) playing = true;
        } catch {}
    }
    const banner2 = await evaluate(`(() => document.querySelector('[data-syncplay-clock]')?.innerText || null)()`);
    console.log('video:', lastVideo);
    console.log('banner while playing:', JSON.stringify(banner2));
    console.log('PLAYING:', playing);

    // Leave the group.
    await evaluate(`(${CLICK_BUTTON})('SyncPlay')`);
    await WAIT(2000);
    const left = await evaluate(`(() => {
        const menu = document.querySelector('#app-sync-play-menu');
        if (!menu) return 'no menu';
        const item = [...menu.querySelectorAll('button')]
            .find(b => (b.getAttribute('aria-label') || b.textContent || '').includes('Leave group'));
        if (!item) return 'no leave item: ' + menu.innerText.slice(0, 80);
        item.click();
        return 'left';
    })()`);
    console.log('leave:', left);
    let banner3 = 'still there';
    for (let i = 0; i < 10 && banner3 === 'still there'; i++) {
        banner3 = await evaluate(`document.querySelector('[data-syncplay-clock]') ? 'still there' : 'gone'`);
        if (banner3 === 'still there') await WAIT(1000);
    }
    console.log('banner after leave:', banner3);
} else if (FLOW === 'eval') {
    console.log(JSON.stringify(await evaluate(process.argv[3])));
}

ws.close();
console.log('flow', FLOW, 'done');
