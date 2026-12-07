// Debug: capture WebSocket lifecycle in the app WebView via CDP.
// Usage: node android-wsdebug.mjs
import WebSocket from 'ws';

const targets = await (await fetch('http://localhost:9222/json')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) throw new Error('no page target');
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
    } else if (msg.method?.startsWith('Network.webSocket')) {
        const p = msg.params;
        const line = {
            'Network.webSocketCreated': `created ${p.url}`,
            'Network.webSocketWillSendHandshakeRequest': `handshake-> ${p.url}`,
            'Network.webSocketHandshakeResponseReceived': `handshake<- status ${p.response?.status}`,
            'Network.webSocketFrameSent': `sent ${p.response?.payloadData?.slice(0, 60)}`,
            'Network.webSocketFrameReceived': `recv ${p.response?.payloadData?.slice(0, 60)}`,
            'Network.webSocketClosed': `closed code ${p.code}`,
            'Network.webSocketFrameError': `error ${p.errorMessage}`
        }[msg.method] || msg.method;
        console.log('[ws]', line);
    }
});
const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
});

await send('Runtime.enable');
await send('Network.enable');

// Force a fresh websocket attempt.
await send('Runtime.evaluate', { expression: 'window.ApiClient._sdk.subscribe(["SyncPlayGroupUpdate", "SyncPlayCommand"], (m) => window.__sdkmsg = (window.__sdkmsg||[]).concat(m.MessageType)); "go"', returnByValue: true });
await new Promise((r) => setTimeout(r, 70000));

const sdkMsgs = await send('Runtime.evaluate', { expression: 'window.__sdkmsgs || []', returnByValue: true });
console.log('manager sees:', JSON.stringify(sdkMsgs.result?.result?.value));
ws.close();
console.log('done');
