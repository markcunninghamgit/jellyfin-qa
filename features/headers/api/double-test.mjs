// Custom-header injection behind a Cloudflare-Access-style boundary.
//
// Runs the local "headers-double" (setup/headers-double/) - a TLS edge
// enforcing per-route header pairs (302 to an HTML login page like Cloudflare
// Access, or 403/401 for generic proxies), an frp outbound tunnel, and an
// isolated origin jellyfin with NO published ports - and drives it with a
// Node client that models the android app's contract: the boundary headers
// must be carried on EVERY transport (API, auth, images, the /socket
// websocket, media range requests), and rejections must be surfaced as
// connection errors, never parsed as API responses.
//
// The edge has two interchangeable implementations (EDGE_IMPL=caddy|envoy,
// default caddy; selected in up.sh and here - they must MATCH):
//   - caddy: lightweight, but its idle timeout does NOT fire on hijacked
//     (websocket) streams, so rows 6-7 fall back to a deterministic forced
//     drop (edge restart).
//   - envoy: stream_idle_timeout fires on websocket streams too, so rows
//     6-7 run at their original intent - an IDLE ws is dropped by the edge
//     within ~2x the (shortened) idle timeout, keepalive traffic survives.
//     This is Cloudflare's ~100s idle disconnect, compressed to 15s.
//
// Matrix (from the QA notes in tmp/server-custom-header-and-cloudflare-test-
// info.md, adapted): rows 1-15. The edge enforces headers on every route, so
// any transport that would miss the interceptor fails here with a 302/403
// instead of the expected response.
//
// Requires: docker compose; run `bash setup/headers-double/up.sh` first
// (with the same EDGE_IMPL you pass here). The spec re-execs itself with
// NODE_EXTRA_CA_CERTS pointing at the edge CA if needed, and reconfigures
// the edge (rejection mode, header names, idle timeout) via compose env
// between sections.

import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { log, sleep } from '../../../lib/api.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DOUBLE = path.join(REPO, 'setup/headers-double');
const CA = path.join(DOUBLE, 'ca/root.crt');
const COMPOSE_FILE = path.join(DOUBLE, 'docker-compose.yml');
const EDGE = 'https://jellyfin.test:8443';
const OTHER = 'https://other.test:8443';
const LOGIN = 'https://login.test:8443';

// Self-configure TLS trust (undici/fetch honors NODE_EXTRA_CA_CERTS).
if ((process.env.NODE_EXTRA_CA_CERTS || '') !== CA) {
    if (!fs.existsSync(CA)) {
        console.error(`edge CA missing (${CA}) - run: bash setup/headers-double/up.sh`);
        process.exit(1);
    }
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
        stdio: 'inherit',
        env: { ...process.env, NODE_EXTRA_CA_CERTS: CA }
    });
    process.exit(r.status ?? 1);
}

const CA_PEM = fs.readFileSync(CA);

// Which edge implementation to exercise - must match the one up.sh started
// (they publish the same port 8443, so only one can run at a time).
const EDGE_IMPL = process.env.EDGE_IMPL === 'envoy' ? 'envoy' : 'caddy';
const EDGE_SVC = EDGE_IMPL === 'envoy' ? 'edge-envoy' : 'edge';

// The default service-token pair (mirrors compose defaults).
const PAIR = {
    'CF-Access-Client-Id': 'qa-client-id',
    'CF-Access-Client-Secret': 'qa-client-secret'
};
const OTHER_PAIR = {
    'CF-Access-Client-Id': 'other-id',
    'CF-Access-Client-Secret': 'other-secret'
};

async function req(url, { headers = {}, method = 'GET', body, range } = {}) {
    const res = await fetch(url, {
        method,
        redirect: 'manual',
        headers: {
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(range ? { Range: range } : {}),
            ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text().catch(() => '');
    return { status: res.status, location: res.headers.get('location'), type: res.headers.get('content-type') || '', text, res };
}

function compose(args, env = {}) {
    return execSync(`docker compose -f ${JSON.stringify(COMPOSE_FILE)} --profile ${EDGE_IMPL} ${args}`, {
        env: { ...process.env, ...env },
        encoding: 'utf8'
    });
}

// Reconfigure the edge (recreate the active edge service with new env) and
// wait until it answers again (a header-less probe must 302 under reject302;
// for reject403 we just wait for any response).
async function reedge(env, { expectReject = 302 } = {}) {
    compose(`up -d --no-deps --force-recreate ${EDGE_SVC}`, env);
    for (let i = 0; i < 30; i++) {
        try {
            const r = await req(`${EDGE}/System/Info/Public`);
            if (r.status === expectReject) return;
        } catch { /* not up yet */ }
        await sleep(1000);
    }
    throw new Error(`edge did not come back up (expected reject=${expectReject})`);
}

let passed = 0;
const ok = (cond, label) => {
    if (!cond) {
        console.error(`FAIL: ${label}`);
        process.exitCode = 1;
        return;
    }
    passed++;
    log(`ok: ${label}`);
};

async function main() {
    // --- preconditions -------------------------------------------------------
    const probe = await req(`${EDGE}/System/Info/Public`).catch(() => null);
    if (!probe) {
        console.error('edge unreachable - run: bash setup/headers-double/up.sh');
        process.exit(1);
    }
    ok(fs.existsSync(CA), 'edge CA exported');

    // The selected EDGE_IMPL must be the edge that is actually running (the
    // two variants publish the same port; reedge() recreates only this one).
    const isUp = (name) => {
        try {
            return execSync(`docker ps --filter name=${name} --format '{{.Names}}'`, { encoding: 'utf8' }).trim().length > 0;
        } catch { return false; }
    };
    const wanted = EDGE_IMPL === 'envoy' ? 'headers-double-edge-envoy-1' : 'headers-double-edge-1';
    const other = EDGE_IMPL === 'envoy' ? 'headers-double-edge-1' : 'headers-double-edge-envoy-1';
    if (!isUp(wanted) || isUp(other)) {
        console.error(`edge mismatch: EDGE_IMPL=${EDGE_IMPL} but the running edge is not ${wanted}. Run: EDGE_IMPL=${EDGE_IMPL} bash setup/headers-double/up.sh`);
        process.exit(1);
    }
    log(`edge implementation: ${EDGE_IMPL} (${EDGE_SVC})`);

    // Invariant: the origin has no published ports; the edge net cannot reach
    // it directly (only through the frp tunnel). Probed from a throwaway
    // container on the edge network (impl-agnostic, no edge tools needed).
    let originReachable = true;
    try {
        execSync(`docker run --rm --network headers-double_edge node:24-alpine node -e "fetch('http://jellyfin:8096/System/Info/Public',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0)).catch(()=>process.exit(1))"`, { stdio: 'pipe' });
    } catch { originReachable = false; }
    ok(!originReachable, 'origin unreachable from the edge net (tunnel-only)');

    // --- rows 1-3: rejection modes ------------------------------------------
    // 1. no headers: 302 to an HTML login page (the Access failure mode).
    const noHdr = await req(`${EDGE}/System/Info/Public`);
    ok(noHdr.status === 302, 'row1: no headers -> 302');
    ok((noHdr.location || '').startsWith(LOGIN), 'row1: Location -> login.test');
    const loginPage = await req(noHdr.location);
    ok(loginPage.status === 200 && /html/i.test(loginPage.type), 'row1: rejection target is an HTML page');

    // 2. wrong secret: rejected, same failure mode.
    const wrongVal = await req(`${EDGE}/System/Info/Public`, {
        headers: { 'CF-Access-Client-Id': 'qa-client-id', 'CF-Access-Client-Secret': 'wrong' }
    });
    ok(wrongVal.status === 302, 'row2: wrong secret -> 302');

    // 3. wrong header NAMES (raw mode: edge expects a different pair).
    log('row3: reconfiguring edge to raw header mode (X-Proxy-Secret/X-Proxy-Token)...');
    await reedge({
        EDGE_HEADER_ID: 'X-Proxy-Secret', EDGE_HEADER_SECRET: 'X-Proxy-Token',
        EDGE_ID_VALUE: 'letmein', EDGE_SECRET_VALUE: 'hunter2'
    });
    const cfNames = await req(`${EDGE}/System/Info/Public`, { headers: PAIR });
    ok(cfNames.status === 302, 'row3: CF-named headers rejected by a raw-mode edge');
    const rawNames = await req(`${EDGE}/System/Info/Public`, {
        headers: { 'X-Proxy-Secret': 'letmein', 'X-Proxy-Token': 'hunter2' }
    });
    ok(rawNames.status === 200, 'row3: the configured raw pair is accepted');
    log('row3: restoring CF service-token mode...');
    await reedge({});

    // --- row 4: correct headers - login + browse ----------------------------
    const sys = await req(`${EDGE}/System/Info/Public`, { headers: PAIR });
    ok(sys.status === 200 && sys.text.includes('Jellyfin'), 'row4: system info through the boundary');

    const auth = await req(`${EDGE}/Users/AuthenticateByName`, {
        method: 'POST',
        headers: { ...PAIR, Authorization: 'MediaBrowser Client="hd-qa", Device="spec", DeviceId="hd-spec-1", Version="1.0"' },
        body: { Username: 'admin', Pw: 'adminadmin' }
    });
    ok(auth.status === 200, 'row4: authenticate through the boundary');
    const token = JSON.parse(auth.text).AccessToken;
    const authHdr = { ...PAIR, Authorization: `MediaBrowser Token="${token}", Client="hd-qa", Device="spec", DeviceId="hd-spec-1", Version="1.0"` };

    const items = await req(`${EDGE}/Items?recursive=true&includeItemTypes=Movie`, { headers: authHdr });
    const item = JSON.parse(items.text).Items?.[0];
    ok(items.status === 200 && !!item, 'row4: browse through the boundary');
    log(`  movie: ${item.Name}`);

    // --- row 5: headers on EVERY transport -----------------------------------
    // Images.
    const img = await req(`${EDGE}/Items/${item.Id}/Images/Primary`, { headers: authHdr });
    ok(img.status === 200 || img.status === 404, `row5: image route carries headers (status ${img.status}; 404 = no artwork, but the edge LET IT THROUGH)`);

    // Media range request (the ExoPlayer/Media3 transport).
    const range1 = await req(`${EDGE}/Videos/${item.Id}/stream?static=true&api_key=${token}`, { headers: PAIR, range: 'bytes=0-999999' });
    ok(range1.status === 206, 'row5: media range request through the boundary -> 206');
    ok((range1.res.headers.get('content-range') || '').startsWith('bytes 0-999999/'), 'row5: range honored');

    // A header-less media request must be rejected by the edge (this is the
    // exact class the android interceptors exist to prevent).
    const rangeNoHdr = await req(`${EDGE}/Videos/${item.Id}/stream?static=true&api_key=${token}`, { range: 'bytes=0-999' });
    ok(rangeNoHdr.status === 302, 'row5: media range WITHOUT boundary headers -> 302 (never reaches origin)');

    // WebSocket handshake with headers, then a message round trip.
    const wsUrl = `wss://jellyfin.test:8443/socket?ApiKey=${token}`;
    const wsResult = await new Promise((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
        const t = setTimeout(() => { try { ws.terminate(); } catch {} resolve({ err: 'ws timeout' }); }, 10_000);
        ws.on('open', () => {
            ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        });
        ws.on('message', (m) => {
            clearTimeout(t);
            try { ws.close(); } catch {}
            resolve({ opened: true, msg: String(m).slice(0, 120) });
        });
        ws.on('error', (e) => { clearTimeout(t); resolve({ err: String(e.message || e) }); });
    });
    ok(wsResult.opened && !wsResult.err, 'row5: websocket carries the boundary headers (upgrade accepted)');
    log(`  ws first message: ${wsResult.msg}`);

    // And a header-less websocket must be rejected by the edge.
    const wsNoHdr = await new Promise((resolve) => {
        const ws = new WebSocket(wsUrl, { ca: CA_PEM });
        ws.on('error', (e) => resolve({ err: String(e.message || e) }));
        ws.on('unexpected-response', (_req, res) => { try { ws.terminate(); } catch {} resolve({ status: res.statusCode }); });
        ws.on('open', () => { try { ws.close(); } catch {} resolve({ opened: true }); });
    });
    ok(wsNoHdr.status === 302, 'row5: websocket WITHOUT boundary headers -> 302 (edge rejects the upgrade)');

    // --- row 10: token scoping ----------------------------------------------
    const jellyfinPairOnOther = await req(`${OTHER}/`, { headers: PAIR });
    ok(jellyfinPairOnOther.status === 302, 'row10: jellyfin pair rejected by other.test');
    const otherPairOnJellyfin = await req(`${EDGE}/System/Info/Public`, { headers: OTHER_PAIR });
    ok(otherPairOnJellyfin.status === 302, 'row10: other pair rejected by jellyfin.test');
    const otherPairOnOther = await req(`${OTHER}/`, { headers: OTHER_PAIR });
    ok(otherPairOnOther.status === 200, 'row10: other pair accepted by other.test');

    // --- rows 11-12: two independent auth layers -----------------------------
    const badCreds = await req(`${EDGE}/Users/AuthenticateByName`, {
        method: 'POST',
        headers: { ...PAIR, Authorization: 'MediaBrowser Client="hd-qa", Device="spec", DeviceId="hd-spec-2", Version="1.0"' },
        body: { Username: 'admin', Pw: 'not-the-password' }
    });
    ok(badCreds.status === 401, 'row11: boundary passes + jellyfin auth fails -> jellyfin 401 (not a proxy error)');
    const noBoundaryValidCreds = await req(`${EDGE}/System/Info/Public?api_key=${token}`);
    ok(noBoundaryValidCreds.status === 302, 'row12: valid jellyfin creds + missing boundary headers -> 302 (edge rejects first)');

    // --- row 13: generic-proxy rejection (403) --------------------------------
    log('row13: reconfiguring edge to reject403...');
    await reedge({ REJECT_SNIPPET: 'reject403' }, { expectReject: 403 });
    const forbidden = await req(`${EDGE}/System/Info/Public`);
    ok(forbidden.status === 403, 'row13: 403 rejection mode');
    log('row13: restoring reject302...');
    await reedge({}, { expectReject: 302 });

    // --- rows 6-7: websocket reliability ------------------------------------
    if (EDGE_IMPL === 'envoy') {
        // NOTE (envoy): the envoy edge models Cloudflare's idle disconnect
        // for real: stream_idle_timeout fires on hijacked (websocket) streams
        // too. Rows 6-7 run at their ORIGINAL intent, with the edge's idle
        // timeout compressed from Cloudflare's ~100s to 15s for test time:
        // an IDLE ws must be dropped by the edge within ~2x the timeout,
        // and keepalive traffic every 5s must survive well past it.
        // (The origin's own ForceKeepAlive cadence is 60s, so it does not
        // interfere at 15s. Under caddy this cannot be modeled at all - its
        // idle timeout only applies BETWEEN requests - so the caddy path
        // below falls back to a deterministic forced drop.)
        log('rows6-7: reconfiguring envoy edge: EDGE_IDLE_TIMEOUT=15s...');
        await reedge({ EDGE_IDLE_TIMEOUT: '15s' });

        // 6. a websocket with keepalive traffic every 5s stays healthy well
        //    past the 15s stream idle timeout.
        const keepaliveOk = await new Promise((resolve) => {
            const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
            let alive = 0;
            ws.on('open', () => {
                const ping = setInterval(() => { try { ws.send(JSON.stringify({ MessageType: 'KeepAlive' })); } catch {} }, 5000);
                const done = setTimeout(() => { clearInterval(ping); try { ws.close(); } catch {} resolve({ survived: alive > 0 }); }, 35_000);
                ws.on('close', () => { clearInterval(ping); clearTimeout(done); resolve({ survived: false }); });
                ws.on('message', () => { alive++; });
            });
            ws.on('error', () => resolve({ survived: false, err: true }));
        });
        ok(keepaliveOk.survived, 'row6: keepalive traffic (5s) keeps a ws alive through a 15s stream idle timeout');

        // 7. an IDLE websocket is DROPPED by the edge (the Cloudflare idle
        //    disconnect), and the next connect succeeds (reconnect contract).
        const t0 = Date.now();
        const idleDrop = await new Promise((resolve) => {
            const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
            const giveUp = setTimeout(() => { try { ws.terminate(); } catch {} resolve(false); }, 30_000); // ~2x timeout
            const dropped = () => { clearTimeout(giveUp); resolve(true); };
            ws.on('close', dropped);
            ws.on('error', dropped);
        });
        const droppedIn = (Date.now() - t0) / 1000;
        ok(idleDrop, `row7: IDLE ws dropped by the edge after ${droppedIn.toFixed(1)}s (15s stream idle timeout)`);
        const wsReconnect = await new Promise((resolve) => {
            const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
            ws.on('open', () => { try { ws.close(); } catch {} resolve(true); });
            ws.on('error', () => resolve(false));
        });
        ok(wsReconnect, 'row7: reconnect after the idle drop succeeds');
        log('rows6-7: restoring the default idle timeout...');
        await reedge({});
    } else {
        // NOTE (caddy): servers.timeouts.idle applies BETWEEN REQUESTS only;
        // it does not fire on hijacked (websocket) streams, so Cloudflare's
        // ~100s idle disconnect cannot be modeled with this edge (verified:
        // an idle ws survives >77s under a 15s idle timeout). Row 6 therefore
        // proves a long-lived socket with traffic; row 7 forces the drop
        // deterministically (edge restart) and proves the reconnect contract.
        // Full idle-drop semantics: run with EDGE_IMPL=envoy.
        const keepaliveOk = await new Promise((resolve) => {
            const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
            let alive = 0;
            ws.on('open', () => {
                const ping = setInterval(() => { try { ws.send(JSON.stringify({ MessageType: 'KeepAlive' })); } catch {} }, 5000);
                const done = setTimeout(() => { clearInterval(ping); try { ws.close(); } catch {} resolve({ survived: alive > 0 }); }, 35_000);
                ws.on('close', () => { clearInterval(ping); clearTimeout(done); resolve({ survived: false }); });
                ws.on('message', () => { alive++; });
            });
            ws.on('error', () => resolve({ survived: false, err: true }));
        });
        ok(keepaliveOk.survived, 'row6: keepalive traffic keeps a long-lived ws healthy through the double');

        // 7. a connection the boundary kills is dropped client-side, and the
        // next connect succeeds (the reconnect contract the app must
        // implement). Under caddy the kill is forced (restart) because its
        // idle timeout never fires on hijacked streams.
        const idleDrop = await new Promise((resolve) => {
            const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
            ws.on('open', () => {
                compose(`restart ${EDGE_SVC}`);
                ws.on('close', () => resolve(true));
                ws.on('error', () => resolve(true));
            });
            ws.on('error', () => resolve(false));
        });
        ok(idleDrop, 'row7: a boundary-killed ws drops on the client');
        let edgeBack = false;
        for (let i = 0; i < 30; i++) {
            const r = await req(`${EDGE}/System/Info/Public`).catch(() => null);
            if (r?.status === 302) { edgeBack = true; break; }
            await sleep(1000);
        }
        ok(edgeBack, 'row7: edge back up after restart');
        const wsReconnect = await new Promise((resolve) => {
            const ws = new WebSocket(wsUrl, { headers: PAIR, ca: CA_PEM });
            ws.on('open', () => { try { ws.close(); } catch {} resolve(true); });
            ws.on('error', () => resolve(false));
        });
        ok(wsReconnect, 'row7: reconnect after the drop succeeds');
    }

    // --- row 8: tunnel down / up ----------------------------------------------
    compose('stop frpc');
    const tunnelDown = await req(`${EDGE}/System/Info/Public`, { headers: PAIR }).catch(e => ({ status: 0, err: String(e.message || e) }));
    // Both edges answer with a proxy error, never a silent success: caddy
    // gives 502 (bad gateway), envoy 503 (upstream reset before headers).
    ok(tunnelDown.status === 502 || tunnelDown.status === 503 || tunnelDown.status === 0,
        `row8: tunnel down -> ${tunnelDown.status || 'conn failure'} (not a silent success)`);
    compose('start frpc');
    let recovered = false;
    for (let i = 0; i < 30; i++) {
        const r = await req(`${EDGE}/System/Info/Public`, { headers: PAIR }).catch(() => null);
        if (r?.status === 200) { recovered = true; break; }
        await sleep(1000);
    }
    ok(recovered, 'row8: tunnel restored -> next attempt succeeds');

    // --- row 9 + perf: streaming through the double --------------------------
    const CH = 8 * 1024 * 1024;
    const t0 = Date.now();
    const big = await req(`${EDGE}/Videos/${item.Id}/stream?static=true&api_key=${token}`, { headers: PAIR, range: `bytes=0-${CH - 1}` });
    const secs = (Date.now() - t0) / 1000;
    ok(big.status === 206, 'row9: 8MB range through the double -> 206');
    const mbps = (big.text.length / 1024 / 1024) / secs;
    ok(mbps > 1, `row9/perf: ${mbps.toFixed(1)} MB/s through the double (must stay usable)`);
    log(`  range download: ${(big.text.length / 1024 / 1024).toFixed(1)} MiB in ${secs.toFixed(2)}s = ${mbps.toFixed(1)} MB/s`);

    // API latency overhead through the boundary (informational).
    let lat = 0;
    for (let i = 0; i < 10; i++) {
        const s = Date.now();
        await req(`${EDGE}/System/Info/Public`, { headers: PAIR });
        lat += Date.now() - s;
    }
    log(`  api latency through the double: ${(lat / 10).toFixed(0)}ms average (informational)`);
    passed++; // informational row

    // Seek: a far range also works (the seek case).
    const tail = await req(`${EDGE}/Videos/${item.Id}/stream?static=true&api_key=${token}`, { headers: PAIR, range: `bytes=${CH}-` });
    ok(tail.status === 206, 'row9: far range (seek) through the double');

    // --- row 14: persistence across restarts ---------------------------------
    compose('restart jellyfin');
    let jfBack = false;
    for (let i = 0; i < 45; i++) {
        const r = await req(`${EDGE}/System/Info/Public`, { headers: PAIR }).catch(() => null);
        if (r?.status === 200) { jfBack = true; break; }
        await sleep(2000);
    }
    ok(jfBack, 'row14: origin restarts, edge + tunnel still serve');
    // The library probe retries: Kestrel answers /System/Info/Public a few
    // seconds BEFORE the MVC controllers register (see up.sh), so a single
    // probe right after the restart can 404 even though all state survived.
    let itemsAfter = null;
    for (let i = 0; i < 15 && itemsAfter?.status !== 200; i++) {
        itemsAfter = await req(`${EDGE}/Items?recursive=true&includeItemTypes=Movie`, { headers: authHdr }).catch(() => null);
        if (itemsAfter?.status !== 200) await sleep(2000);
    }
    ok(itemsAfter?.status === 200 && JSON.parse(itemsAfter.text).Items?.length > 0, 'row14: library + users survive the restart');

    // --- row 15: TLS canary ----------------------------------------------------
    let tlsFail = null;
    try {
        execSync(`curl -sS -o /dev/null https://jellyfin.test:8443/System/Info/Public`, { encoding: 'utf8', stdio: 'pipe' });
        tlsFail = 'no-error';
    } catch (e) { tlsFail = { status: e.status, stderr: String(e.stderr || '') }; }
    ok(tlsFail.status === 60 || /SSL|certificate/i.test(tlsFail.stderr || ''),
        `row15: untrusted CA is a distinct TLS error (curl exit ${tlsFail.status})`);
    const tlsOk = execSync(`curl -s -o /dev/null -w '%{http_code}' --cacert ${CA} -H 'CF-Access-Client-Id: qa-client-id' -H 'CF-Access-Client-Secret: qa-client-secret' https://jellyfin.test:8443/System/Info/Public`, { encoding: 'utf8' });
    ok(tlsOk.trim() === '200', 'row15: same request with the CA trusted -> 200');

    console.log(`\nheaders-double matrix: ${passed} checks passed${process.exitCode ? ' (WITH FAILURES)' : ''}`);
    process.exit(process.exitCode || 0);
}

main().catch((e) => {
    console.error(`FAILED after ${passed} checks: ${e.message}`);
    process.exit(1);
});
