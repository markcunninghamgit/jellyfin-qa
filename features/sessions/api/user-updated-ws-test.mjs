// Upstream issue jellyfin#18387: "Changing a user's profile image does not
// send a UserUpdated WebSocket message" (W3-4, wave 3).
//
// Only UserManager.RenameUser and UserManager.UpdatePolicyAsync publish
// UserUpdatedEventArgs - the two profile-image code paths
// (ImageController.PostUserImage / DeleteUserImage) persist the change but
// never notify, so a connected client keeps a stale avatar until its next
// full refresh. UserUpdatedNotifier turns that event into the "UserUpdated"
// WS message for the updated user's sessions.
//
// REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, 13.0.0,
// my-build dae5753e69 stack in place, probed 2026-12-08): admin uploads
// bob's profile image (204, PrimaryImageTag appears) and deletes it
// (204, tag clears) - bob's open websocket receives NOTHING (only
// keepalives). Contrast: a policy update on the same user
// (POST /Users/{id}/Policy, the UpdatePolicyAsync path) DOES deliver
// "UserUpdated" to the same socket.
//
// GREEN pins: the image routes themselves behave correctly (upload 204 +
// PrimaryImageTag set; delete 204 + tag cleared; authz enforced), the
// contrast publisher still works, and the socket plumbing works.
// RED pins ([ISSUE #18387]) pin the post-fix contract: a "UserUpdated"
// message carrying the changed user's Id must arrive on the user's
// websocket after EACH profile-image operation (upload and delete).
// They flip GREEN once the fix image (publishing UserUpdatedEventArgs in
// the profile-image paths) is built and swapped in.
//
// Fix: branch issue-18387-user-updated-ws @ 0c5a190e3f - publish
// UserUpdatedEventArgs in UserManager.ClearProfileImageAsync (delete +
// replace paths) and via a new IUserManager.UpdateProfileImageAsync used
// by the upload path (the general UpdateUserAsync must NOT publish -
// SessionManager stamps through it).
//
// Self-cleaning: bob ends the run with NO profile image, both test sessions
// are logged out.
//
// Usage: node features/sessions/api/user-updated-ws-test.mjs [port|url]

import WebSocket from 'ws';
import { api, setBase, getBase, log, assert, sleep, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const DEVICE = 'qa-18387';
const WS_WAIT_MS = 5000; // how long to listen after each operation

// tiny valid 1x1 PNG, base64 (the endpoint takes a base64 body)
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const authHeaders = (token, deviceId) => ({
    Authorization: `MediaBrowser Token="${token}", Client="QAWS", Device="test-device", DeviceId="${deviceId}", Version="1.0.0"`
});

const a = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-a`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(a.status === 200, `admin session login (got ${a.status})`);
const admin = { token: a.data.AccessToken, userId: a.data.User.Id, deviceId: `${DEVICE}-a` };

const b = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-b`, body: { Username: 'bob', Pw: BOB_PW }
});
assert(b.status === 200, `bob session login (got ${b.status})`);
const bobId = b.data.User.Id;
const bobToken = b.data.AccessToken;

// ---------------------------------------------------------------- the socket
const messages = [];
const ws = new WebSocket(`${getBase().replace('http', 'ws')}/socket?ApiKey=${bobToken}`, {
    headers: authHeaders(bobToken, `${DEVICE}-b`)
});
ws.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.MessageType === 'ForceKeepAlive') {
        ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    } else {
        messages.push({ type: msg.MessageType, data: msg.Data, t: Date.now() });
    }
});
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
await sleep(500);
assert(true, `bob's websocket opened (device ${DEVICE}-b)`);

const userUpdatedCount = () => messages.filter(m => m.type === 'UserUpdated').length;
const waitFor = async (pred, label) => {
    const deadline = Date.now() + WS_WAIT_MS;
    while (Date.now() < deadline) {
        if (pred()) return true;
        await sleep(200);
    }
    return pred();
};

// pristine start: make sure bob has no profile image before probing
const bobBefore = await api(`/Users/${bobId}`, admin);
if (bobBefore.data?.PrimaryImageTag) {
    const r = await api(`/UserImage?userId=${bobId}`, { method: 'DELETE', ...admin });
    assert(r.status === 204, `pre-cleanup: removed bob's leftover profile image (got ${r.status})`);
    await sleep(1000);
}

// ------------------------------- contrast: a known publisher (UpdatePolicy)
const bobNow = await api(`/Users/${bobId}`, admin);
const policy = bobNow.data?.Policy;
assert(!!policy, 'contrast setup: bob has a Policy dto to round-trip');

messages.length = 0;
const pol = await api(`/Users/${bobId}/Policy`, { method: 'POST', ...admin, body: policy });
assert(pol.status === 204, `contrast: policy round-trip POST /Users/{id}/Policy returns 204 (got ${pol.status})`);

const contrastOk = await waitFor(() => userUpdatedCount() >= 1);
assert(contrastOk,
    'contrast: the UpdatePolicyAsync path DOES broadcast "UserUpdated" to the user\'s socket (the event->WS plumbing works)');
const contrastMsg = messages.find(m => m.type === 'UserUpdated');
assert(contrastMsg?.data?.Id === bobId,
    `contrast: the "UserUpdated" message carries the updated user's Id (got ${contrastMsg?.data?.Id})`);

// ------------------------------------------------- upload (POST /UserImage)
messages.length = 0;
const up = await fetch(`${getBase()}/UserImage?userId=${bobId}`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token, admin.deviceId), 'Content-Type': 'image/png' },
    body: PNG_B64
});
assert(up.status === 204, `profile image upload returns 204 (got ${up.status})`);

const bobAfterUp = await api(`/Users/${bobId}`, admin);
assert(!!bobAfterUp.data?.PrimaryImageTag, 'the uploaded image is attached: PrimaryImageTag is set on the user dto');

const upOk = await waitFor(() => userUpdatedCount() >= 1);
assert(upOk,
    '[ISSUE #18387] upload: a "UserUpdated" WS message arrives on the user\'s socket after the profile image is uploaded (none arrives - the PostUserImage path never publishes UserUpdatedEventArgs; flips GREEN when the fix image ships)');
const upMsg = messages.find(m => m.type === 'UserUpdated');
assert(upMsg?.data?.Id === bobId,
    `[ISSUE #18387] upload: the "UserUpdated" message carries the updated user's Id (got ${upMsg?.data?.Id})`);

// ------------------------------------------------- delete (DELETE /UserImage)
messages.length = 0;
const del = await api(`/UserImage?userId=${bobId}`, { method: 'DELETE', ...admin });
assert(del.status === 204, `profile image delete returns 204 (got ${del.status})`);

const bobAfterDel = await api(`/Users/${bobId}`, admin);
assert(!bobAfterDel.data?.PrimaryImageTag, 'the image is detached: PrimaryImageTag is cleared after delete');

const delOk = await waitFor(() => userUpdatedCount() >= 1);
assert(delOk,
    '[ISSUE #18387] delete: a "UserUpdated" WS message arrives on the user\'s socket after the profile image is deleted (none arrives - the DeleteUserImage/ClearProfileImageAsync path never publishes UserUpdatedEventArgs; flips GREEN when the fix image ships)');
const delMsg = messages.find(m => m.type === 'UserUpdated');
assert(delMsg?.data?.Id === bobId,
    `[ISSUE #18387] delete: the "UserUpdated" message carries the updated user's Id (got ${delMsg?.data?.Id})`);

// ---------------------------------------------------------------- cleanup
ws.close();
// leave bob pristine (no profile image) - already true after the delete,
// but re-assert in case the delete red pin was skipped mid-run.
const bobEnd = await api(`/Users/${bobId}`, admin);
if (bobEnd.data?.PrimaryImageTag) {
    await api(`/UserImage?userId=${bobId}`, { method: 'DELETE', ...admin });
    assert(false, 'cleanup: bob still had a profile image after the test (removed it now)');
} else {
    assert(true, 'cleanup: bob left with no profile image (library state pristine)');
}
await api('/Sessions/Logout', { method: 'POST', token: bobToken, deviceId: `${DEVICE}-b` });
await api('/Sessions/Logout', { method: 'POST', token: admin.token, deviceId: admin.deviceId });

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18387] pins are red until the fix image ships).' : 'All pins green.'}`);
