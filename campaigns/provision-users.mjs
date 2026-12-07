// Provision dedicated chaos users with random passwords (idempotent).
//
// Why not admin/bob: sessions are keyed by (client, deviceId, userId); sharing
// users between campaigns and real-client tests would make device tokens and
// session lifecycles interfere. Dedicated users per campaign keep everything
// isolated, and a public quick-tunnel URL never exposes real credentials.
//
// Also resolves the campaign movie item id by name.
//
// Usage:
//   node provision-users.mjs --out <creds.json> --prefix A \
//       --users g1,g2,f1,z1,t1,l1 [--movie-name "longvideo"]
// Writes: { "<prefix>-<user>": "<random password>", "_movie": "<itemId>" }

import fs from 'node:fs';
import crypto from 'node:crypto';
import { api, ADMIN_PW, setBase } from '../lib/api.mjs';

function arg(flag, def) {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : def;
}

const OUT = arg('--out', 'creds.json');
const PREFIX = arg('--prefix', 'chaos');
const USERS = (arg('--users', '') || '').split(',').filter(Boolean);
const MOVIE_NAME = arg('--movie-name', null);
const BASE = arg('--base', 'http://localhost:8096');
setBase(BASE);

async function main() {
    // Unique device id per provisioning run: concurrent campaigns must not
    // rotate each other's admin token (auth on the same device id does).
    const deviceId = `provision-${crypto.randomUUID()}`;
    const auth = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId,
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    if (auth.status !== 200) throw new Error(`admin auth failed: ${auth.status}`);
    const token = auth.data.AccessToken;
    const headers = { token, deviceId };

    const existing = (await api('/Users', headers)).data || [];
    const creds = {};

    for (const short of USERS) {
        const name = `${PREFIX}-${short}`;
        const pw = crypto.randomBytes(12).toString('hex');
        let user = existing.find(u => u.Name === name);
        if (!user) {
            // /Users/New (same endpoint setup-server.sh uses for bob); the bare
            // /Users endpoint rejects the request without policy provider ids.
            const res = await api('/Users/New', { method: 'POST', ...headers, body: { Name: name, Password: pw } });
            if (res.status !== 200 && res.status !== 204) throw new Error(`create ${name}: ${res.status} ${JSON.stringify(res.data)}`);
            user = res.data;
            console.log(`created user ${name}`);
        }
        // If the user already existed, (re)set the password to a fresh random
        // value. Admin can set another user's password without CurrentPw.
        const res = await api(`/Users/${user.Id}/Password`, {
            method: 'POST', ...headers, body: { Id: user.Id, NewPw: pw }
        });
        if (res.status !== 204 && res.status !== 200) throw new Error(`password for ${name}: ${res.status}`);
        creds[name] = pw;
    }

    if (MOVIE_NAME) {
        const items = await api(`/Items?recursive=true&includeItemTypes=Movie&searchTerm=${encodeURIComponent(MOVIE_NAME)}`, headers);
        const movie = (items.data?.Items || []).find(i => i.Name.toLowerCase().includes(MOVIE_NAME.toLowerCase()));
        if (!movie) throw new Error(`movie not found: ${MOVIE_NAME}`);
        creds._movie = movie.Id;
        console.log(`movie ${movie.Name}: ${movie.Id}`);
    }

    fs.writeFileSync(OUT, JSON.stringify(creds, null, 2), { mode: 0o600 });
    console.log(`wrote ${USERS.length} creds to ${OUT}`);
}

main().catch(e => { console.error(e); process.exit(1); });
