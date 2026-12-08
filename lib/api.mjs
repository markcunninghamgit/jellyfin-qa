// Generic Jellyfin test client helpers: REST auth, sessions, items.
// Feature-specific clients (e.g. the SyncPlay session client) build on this.
//
// Credentials: admin/adminadmin and bob/bobbob (created by setup/setup-server.sh),
// overridable via TEST_ADMIN_PW / TEST_BOB_PW. The base URL defaults to
// http://localhost:8096 and can be changed with setBase() (e.g. to a
// Cloudflare tunnel URL).

let BASE = process.env.TEST_BASE || 'http://localhost:8096';
export function setBase(url) {
    BASE = url;
}
export function getBase() {
    return BASE;
}

// Credentials may be overridden via env before import side effects matter.
export const ADMIN_PW = process.env.TEST_ADMIN_PW || 'adminadmin';
export const BOB_PW = process.env.TEST_BOB_PW || 'bobbob';

const MOVIE_ID_CACHE = {};

// Access tokens cached per (username, deviceId), mirroring the web client
// which keeps its token in localStorage across page refreshes. Re-authing
// the same device rotates the token and force-ends its sessions.
const TOKEN_CACHE = new Map();
export function cachedToken(key) {
    return TOKEN_CACHE.get(key);
}
export function rememberToken(key, token) {
    TOKEN_CACHE.set(key, token);
}

export function log(...args) {
    console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...args);
}

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function api(path, { method = 'GET', token, deviceId, body, client = 'SyncPlayTest', device = 'test-device', base } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
        headers['Authorization'] = `MediaBrowser Token="${token}", Client="${client}", Device="${device}", DeviceId="${deviceId}", Version="1.0.0"`;
    } else {
        headers['Authorization'] = `MediaBrowser Client="${client}", Device="${device}", DeviceId="${deviceId}", Version="1.0.0"`;
    }
    const res = await fetch((base || BASE) + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
}

export async function getMovieId(overrides = {}) {
    if (MOVIE_ID_CACHE.id) return MOVIE_ID_CACHE.id;
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId: 'setup-device',
        body: { Username: 'admin', Pw: overrides.adminPw || ADMIN_PW }
    });
    const items = await api('/Items?recursive=true&includeItemTypes=Movie', { token: res.data.AccessToken, deviceId: 'setup-device' });
    MOVIE_ID_CACHE.id = items.data.Items[0].Id;
    return MOVIE_ID_CACHE.id;
}

export function assert(cond, label) {
    if (cond) {
        log(`PASS: ${label}`);
    } else {
        log(`FAIL: ${label}`);
        process.exitCode = 1;
    }
}
