// Cross-endpoint authorization matrix: admin vs non-admin (bob) vs anonymous.
// The server-side truth behind the "web UI shows affordances the backend
// forbids" (and the inverse) class of reports: which endpoints are
// admin-only, which any authenticated user may read, and which are public.
//
// Findings pinned here (v12.4, verified against the controller attributes in
// Jellyfin.Api/Controllers/SystemController.cs, ConfigurationController.cs,
// UserController.cs - see notes per row):
//   - /System/Info, /System/Configuration (GET), /Users (list + by id) are
//     readable by ANY authenticated user by design (class-level [Authorize] /
//     FirstTimeSetupOrIgnoreParentalControl / IgnoreParentalControl). Non-admin
// clients DO see the full server config, other users' names/ids/last-login.
//     This is upstream policy, not a leak - but it is why UI-side gating must
//     not assume the API refuses.
//   - Write paths on the same config endpoints are elevated (bob POST 403).
//   - /ScheduledTasks, /Plugins, /Startup/Configuration, /System/Logs,
//     /System/Info/Storage are elevation-gated reads (bob 403).
//   - /Sessions returns 200 for everyone authenticated but is CONTENT
//     filtered: bob sees only sessions whose UserName is bob.
//
// Usage: node features/authz/api/endpoint-matrix-test.mjs  (repo root)

import { api, log, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'authz-matrix-admin',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'authz-matrix-bob',
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(adminAuth.status === 200 && bobAuth.status === 200,
    `admin and bob both authenticate (got ${adminAuth.status}/${bobAuth.status})`);
const A = { token: adminAuth.data.AccessToken, deviceId: 'authz-matrix-admin' };
const B = { token: bobAuth.data.AccessToken, deviceId: 'authz-matrix-bob' };
const adminId = adminAuth.data.User.Id;

// Status matrix. anon: expected status with NO Authorization header.
// "note" records the controller-side reason, so a future status change is
// traceable to the policy that moved.
const MATRIX = [
    { name: 'System/Info',                 path: '/System/Info',                  admin: 200, bob: 200, anon: 401, note: 'FirstTimeSetupOrIgnoreParentalControl - any authenticated user' },
    { name: 'System/Info/Public',           path: '/System/Info/Public',          admin: 200, bob: 200, anon: 200, note: 'AllowAnonymous' },
    { name: 'System/Info/Storage',          path: '/System/Info/Storage',         admin: 200, bob: 403, anon: 401, note: 'RequiresElevation' },
    { name: 'System/Configuration GET',    path: '/System/Configuration',        admin: 200, bob: 200, anon: 401, note: 'class [Authorize]: readable by all users' },
    { name: 'System/Logs',                 path: '/System/Logs',                 admin: 200, bob: 403, anon: 401, note: 'RequiresElevation' },
    { name: 'Users list',                  path: '/Users',                       admin: 200, bob: 200, anon: 401, note: 'class [Authorize]: all users visible to any user' },
    { name: 'Users by id (other user)',    path: `/Users/${adminId}`,            admin: 200, bob: 200, anon: 401, note: 'IgnoreParentalControl - any user can GET any user' },
    { name: 'Users/Me',                    path: '/Users/Me',                    admin: 200, bob: 200, anon: 401, note: 'authenticated self' },
    { name: 'Sessions',                    path: '/Sessions',                   admin: 200, bob: 200, anon: 401, note: 'authenticated; content-filtered per user (asserted below)' },
    { name: 'Items query',                 path: '/Items?recursive=true&limit=1', admin: 200, bob: 200, anon: 401, note: 'library access for any user with enabled folders' },
    { name: 'ScheduledTasks',              path: '/ScheduledTasks',              admin: 200, bob: 403, anon: 401, note: 'RequiresElevation' },
    { name: 'Plugins',                     path: '/Plugins',                     admin: 200, bob: 403, anon: 401, note: 'RequiresElevation' },
    { name: 'Startup/Configuration',       path: '/Startup/Configuration',       admin: 200, bob: 403, anon: 401, note: 'RequiresElevation + startup-only' },
];

let checked = 0;
for (const row of MATRIX) {
    const [adminRes, bobRes, anonRes] = await Promise.all([
        api(row.path, A),
        api(row.path, B),
        api(row.path) // no token -> anonymous
    ]);
    assert(adminRes.status === row.admin, `${row.name}: admin ${row.admin} (got ${adminRes.status}) - ${row.note}`);
    assert(bobRes.status === row.bob, `${row.name}: bob ${row.bob} (got ${bobRes.status}) - ${row.note}`);
    assert(anonRes.status === row.anon, `${row.name}: anon ${row.anon} (got ${anonRes.status})`);
    checked += 3;
    log(`${row.name}: admin=${adminRes.status} bob=${bobRes.status} anon=${anonRes.status} (${row.note})`);
}

// Write path on the readable config: elevated. Garbage body is fine - the
// 403 is decided by authorization before model binding; nothing is written.
const bobCfgPost = await api('/System/Configuration', { method: 'POST', ...B, body: {} });
assert(bobCfgPost.status === 403,
    `System/Configuration POST: bob 403 - read is open but write is elevated (got ${bobCfgPost.status})`);
checked++;

// Content-level: /Sessions is status-200 for bob but must be filtered to his
// own sessions only; admin sees both users' sessions.
const bobSessions = await api('/Sessions', B);
const adminSessions = await api('/Sessions', A);
const bobSeen = new Set(bobSessions.data.map(s => s.UserName));
const adminSeen = new Set(adminSessions.data.map(s => s.UserName));
assert([...bobSeen].every(u => u === 'bob'),
    `bob's /Sessions lists only bob sessions (saw ${[...bobSeen].join(', ')})`);
assert(adminSeen.has('admin') && adminSeen.has('bob'),
    `admin's /Sessions lists both users' sessions (saw ${[...adminSeen].join(', ')})`);

// Content-level: the open-by-design reads really do return full data to bob -
// pin that so a future tightening (or loosening) of these policies is caught.
const bobCfg = await api('/System/Configuration', B);
assert(bobCfg.status === 200 && bobCfg.data && 'PreferredMetadataLanguage' in bobCfg.data,
    'bob reads full server configuration (open-by-design, pinned)');
const bobUsers = await api('/Users', B);
assert(bobUsers.status === 200 && bobUsers.data.some(u => u.Name === 'admin'),
    'bob sees admin in the user list (open-by-design, pinned)');

log(`authz endpoint matrix: ${checked + 3} checks green`);
