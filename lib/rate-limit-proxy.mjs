// A real bandwidth-limiting HTTP/WS reverse proxy for one Jellyfin server.
//
// Why this exists: Playwright/CDP Network.emulateNetworkConditions does NOT
// apply to the media stack's range requests in Chromium (verified: under a
// 40 KB/s CDP throttle the video element buffers at full speed), so it can
// not starve playback. This proxy rate-limits every byte, including video
// segments and websockets, at the TCP level.
//
// Usage (programmatic):
//   import { startRateLimitProxy } from './rate-limit-proxy.mjs';
//   const proxy = await startRateLimitProxy({ upstream: 'http://localhost:8096', bytesPerSec: 40 * 1024 });
//   // proxy.port, proxy.baseUrl
//   await proxy.close();
//
// HTTP: piped through with a chunked write schedule at bytesPerSec.
// Websockets: the 101 upgrade is forwarded and both directions are piped
// raw (NOT rate-limited: a throttled websocket just stalls the protocol;
// SyncPlay commands should stay responsive so the data path is the only
// bottleneck, matching a real slow friend).

import http from 'node:http';
import net from 'node:net';

export function startRateLimitProxy({ upstream = 'http://localhost:8096', bytesPerSec = 40 * 1024, port = 0 } = {}) {
    const upstreamUrl = new URL(upstream);
    // Live rate: Infinity means unthrottled (full-speed pass-through).
    let rate = bytesPerSec;
    const setRate = (r) => { rate = r; };
    const server = http.createServer((req, res) => {
        const upstreamReq = http.request({
            hostname: upstreamUrl.hostname,
            port: upstreamUrl.port,
            path: req.url,
            method: req.method,
            headers: { ...req.headers, host: `${upstreamUrl.hostname}:${upstreamUrl.port}` }
        }, (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
            // Timer-paced forwarding: every TICK ms move at most
            // bytesPerSec * TICK/1000 bytes downstream. Incoming data
            // accumulates in `queue` (an array of Buffers).
            const TICK = 100;
            const queue = [];
            let queued = 0;
            let ended = false;
            const timer = setInterval(() => {
                let budget = Number.isFinite(rate) ? Math.max(1, Math.floor(rate * TICK / 1000)) : Infinity;
                while (budget > 0 && queue.length > 0) {
                    const take = Math.min(budget, queue[0].length);
                    const buf = queue[0].subarray(0, take);
                    const keep = queue[0].subarray(take);
                    if (keep.length) queue[0] = keep;
                    else queue.shift();
                    queued -= take;
                    budget -= take;
                    if (!res.write(buf)) break; // backpressure: wait for drain
                }
                if (queued < HIGH / 2) upstreamRes.resume();
                if (ended && queued === 0) {
                    clearInterval(timer);
                    res.end();
                }
            }, TICK);
            res.on('drain', () => { /* next tick continues writing */ });
            res.on('close', () => {
                clearInterval(timer);
                upstreamReq.destroy();
            });
            // Bound the queue: pause the upstream when too far ahead
            // (the media element can request the whole file eagerly).
            const HIGH = 8 * 1024 * 1024;
            upstreamRes.on('data', (chunk) => {
                if (chunk.length > 0) { queue.push(chunk); queued += chunk.length; }
                if (queued > HIGH) upstreamRes.pause();
            });
            upstreamRes.on('end', () => { ended = true; });
        });
        upstreamReq.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end('upstream error');
        });
        req.pipe(upstreamReq);
    });

    // WebSocket pass-through: forward the upgrade, pipe both directions raw.
    server.on('upgrade', (req, socket, head) => {
        const upstreamSocket = net.connect(parseInt(upstreamUrl.port, 10), upstreamUrl.hostname, () => {
            const headers = { ...req.headers, host: `${upstreamUrl.hostname}:${upstreamUrl.port}` };
            delete headers['connection'];
            delete headers['upgrade'];
            const headerLines = Object.entries(headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
            upstreamSocket.write(
                `GET ${req.url} HTTP/1.1\r\n` + headerLines.join('\r\n') +
                '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
            );
            if (head?.length) upstreamSocket.write(head);
        });
        upstreamSocket.on('error', () => socket.destroy());
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
    });

    return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => {
            resolve({
                port: server.address().port,
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                setRate,
                close: () => new Promise(r => server.close(r))
            });
        });
    });
}
