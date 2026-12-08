// Remote/local subtitle permission matrix, admin vs non-admin (bob), with the
// EnableSubtitleManagement policy flag flipped for bob and back. Documents the
// exact statuses per user class for the five subtitle-management endpoints -
// the server-side truth behind the "non-admin sees subtitle menu entries that
// do nothing" report:
//
//   - search (GET  /Items/{id}/RemoteSearch/Subtitles/{lang})
//   - download (POST /Items/{id}/RemoteSearch/Subtitles/{subId})
//   - remote sub file fetch (GET /Providers/Subtitles/Subtitles/{subId})
//   - upload (POST /Videos/{id}/Subtitles)
//   - delete (DELETE /Videos/{id}/Subtitles/{index})
//
// Verified behavior (v12.4 syncplay-fork): search/download/fetch/upload are
// gated on the SubtitleManagement policy == PermissionKind.EnableSubtitleManagement
// (default false; admins always pass); delete is gated on RequiresElevation
// (admin only) and stays 403 even with EnableSubtitleManagement=true.
// A FAILED download: on the v12.4 line the controller swallowed the exception
// and returned a false 204; on the 13.0.0 my-build line the failure surfaces
// (server commit "Subtitles: push SubtitleChanged to sessions, surface
// download failures, 404 deleted streams" rethrows after logging), so an
// invalid subtitle id is answered with an error status (observed 500).
//
// Constraint: the Movies library mounts read-only here, so the upload-round
// flips SaveSubtitlesWithMedia off and restores it (see lib/subtitle-helpers).
//
// Usage: node subtitle-permissions-test.mjs  (from the repo root)

import { api, getBase, log, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';
import {
    flipSubtitleSaveFlag,
    restoreSubtitleSaveFlag,
    subtitleStreams,
    pollStreams
} from '../lib/subtitle-helpers.mjs';

const SRT = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA permissions subtitle\r\n';
const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'subtitle-perm-admin',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'subtitle-perm-bob',
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(adminAuth.status === 200 && bobAuth.status === 200,
    `admin and bob both authenticate (got ${adminAuth.status}/${bobAuth.status})`);
const A = { token: adminAuth.data.AccessToken, deviceId: 'subtitle-perm-admin', client: 'QASubtitles' };
const B = { token: bobAuth.data.AccessToken, deviceId: 'subtitle-perm-bob', client: 'QASubtitles' };
const adminId = adminAuth.data.User.Id;
const bobId = bobAuth.data.User.Id;

const search = await api('/Items?recursive=true&searchTerm=testvideo&includeItemTypes=Movie', A);
const ID = search.data.Items[0].Id;
assert(search.data.Items.length === 1 && search.data.Items[0].Name === 'testvideo', 'found testvideo');

// GET the current user policy objects (used as the flip base and to restore).
const bobUser = await api(`/Users/${bobId}`, A);
const bobPolicy = bobUser.data.Policy;
assert(bobPolicy.IsAdministrator === false, 'bob is a plain non-admin');
assert(bobPolicy.EnableSubtitleManagement === false,
    `bob starts with EnableSubtitleManagement=false (the default) - got ${bobPolicy.EnableSubtitleManagement}`);

// No subtitle providers are installed on this server (no Open Subtitles
// plugin), so search legitimately returns [] for allowed users; the AUTHZ
// verdict is what matters, not the result count.
const providers = await api('/Plugins', A);
const hasSubtitlePlugin = (providers.data || []).some(p => /subtitle/i.test(p.Name));
log(`subtitle provider plugins installed: ${hasSubtitlePlugin ? 'yes' : 'none - search will return [] for allowed users'}`);

// ---------------------------------------------------- bob with the flag OFF
log('--- bob (EnableSubtitleManagement=false) ---');
const bobSearch = await api(`/Items/${ID}/RemoteSearch/Subtitles/eng`, B);
assert(bobSearch.status === 403, `bob remote subtitle SEARCH is forbidden: 403 (got ${bobSearch.status})`);
const bobDownload = await api(`/Items/${ID}/RemoteSearch/Subtitles/0deadbeef_1`, { method: 'POST', ...B });
assert(bobDownload.status === 403, `bob remote subtitle DOWNLOAD is forbidden: 403 (got ${bobDownload.status})`);
const bobFetch = await api(`/Providers/Subtitles/Subtitles/0deadbeef_1`, B);
assert(bobFetch.status === 403, `bob remote subtitle FILE fetch is forbidden: 403 (got ${bobFetch.status})`);
const bobUpload = await api(`/Videos/${ID}/Subtitles`, {
    method: 'POST', ...B,
    body: { Language: 'en', Format: 'srt', IsForced: false, IsHearingImpaired: false, Data: Buffer.from(SRT).toString('base64') }
});
assert(bobUpload.status === 403, `bob subtitle UPLOAD is forbidden: 403 (got ${bobUpload.status})`);
const bobDelete = await api(`/Videos/${ID}/Subtitles/2`, { method: 'DELETE', ...B });
assert(bobDelete.status === 403, `bob subtitle DELETE is forbidden (RequiresElevation): 403 (got ${bobDelete.status})`);

// ------------------------------------------------------------------- admin
log('--- admin (IsAdministrator) ---');
const adminSearch = await api(`/Items/${ID}/RemoteSearch/Subtitles/eng`, A);
assert(adminSearch.status === 200 && Array.isArray(adminSearch.data),
    `admin remote subtitle SEARCH is allowed: 200 + array (got ${adminSearch.status})`);
const adminDownload = await api(`/Items/${ID}/RemoteSearch/Subtitles/0deadbeef_1`, { method: 'POST', ...A });
assert(adminDownload.status >= 400,
    `admin DOWNLOAD of an INVALID subtitle id surfaces an error (>=400), not a false 204 (13.0 line rethrows after logging; got ${adminDownload.status})`);

// ----------------------------------------- flip EnableSubtitleManagement for bob
log('--- bob after admin flips EnableSubtitleManagement=true ---');
const flip = await api(`/Users/${bobId}/Policy`, {
    method: 'POST', ...A,
    body: { ...bobPolicy, EnableSubtitleManagement: true }
});
assert(flip.status === 204, `policy flip accepted (got ${flip.status})`);

const bobSearchOn = await api(`/Items/${ID}/RemoteSearch/Subtitles/eng`, B);
assert(bobSearchOn.status === 200 && Array.isArray(bobSearchOn.data),
    `bob with the flag: SEARCH allowed, 200 (got ${bobSearchOn.status})`);
const bobFetchOn = await api(`/Providers/Subtitles/Subtitles/0deadbeef_1`, B);
assert(bobFetchOn.status === 500,
    `bob with the flag: remote FILE fetch of an unknown provider id is a 500 (policy passes, provider lookup throws; got ${bobFetchOn.status})`);
const bobDownloadOn = await api(`/Items/${ID}/RemoteSearch/Subtitles/0deadbeef_1`, { method: 'POST', ...B });
assert(bobDownloadOn.status >= 400,
    `bob with the flag: DOWNLOAD passes the policy; invalid id surfaces an error (>=400), not a false 204 (13.0 line; got ${bobDownloadOn.status})`);

// Upload needs the writable save path: flip the library flag for this round.
let saveFlag;
try {
    saveFlag = await flipSubtitleSaveFlag(A);

    const bobUploadOn = await api(`/Videos/${ID}/Subtitles`, {
        method: 'POST', ...B,
        body: { Language: 'en', Format: 'srt', IsForced: false, IsHearingImpaired: false, Data: Buffer.from(SRT).toString('base64') }
    });
    assert(bobUploadOn.status === 204,
        `bob with the flag: UPLOAD allowed, 204 (got ${bobUploadOn.status}) - EnableSubtitleManagement is the intended non-admin subtitle capability`);

    const appeared = await pollStreams(A, adminId, ID, list => list.length > 0, 20000);
    assert(appeared.length === 1, `bob's uploaded subtitle becomes a MediaStreams entry (got ${appeared.length})`);
    const IDX = appeared[0].Index;

    // Delivery of an existing subtitle is a PLAYBACK concern, not a
    // management one: any user (even unauthenticated) can fetch the stream.
    const bobStream = await fetch(`${getBase()}/Videos/${ID}/${ID}/Subtitles/${IDX}/Stream.srt`,
        { headers: { Authorization: `MediaBrowser Token="${B.token}"` } });
    assert(bobStream.status === 200,
        `bob can FETCH the subtitle delivery stream: 200 (got ${bobStream.status}) - track selection during playback is not policy-gated`);

    // Delete stays admin-only even with the flag.
    const bobDeleteOn = await api(`/Videos/${ID}/Subtitles/${IDX}`, { method: 'DELETE', ...B });
    assert(bobDeleteOn.status === 403,
        `bob with the flag: DELETE still forbidden (RequiresElevation, not EnableSubtitleManagement): 403 (got ${bobDeleteOn.status})`);

    const adminDelete = await api(`/Videos/${ID}/Subtitles/${IDX}`, { method: 'DELETE', ...A });
    assert(adminDelete.status === 204, `admin deletes bob's uploaded subtitle: 204 (got ${adminDelete.status})`);
    const gone = await pollStreams(A, adminId, ID, list => list.length === 0, 20000);
    assert(gone.length === 0, `subtitle stream cleaned up (got ${gone.length} left)`);
} finally {
    if (saveFlag) {
        try {
            await restoreSubtitleSaveFlag(A, saveFlag);
            log('PASS: Movies library SaveSubtitlesWithMedia restored');
        } catch (e) {
            log(`FAIL: could not restore library save flag: ${e.message}`);
            process.exitCode = 1;
        }
    }
}

// ------------------------------------------------ restore bob's flag, verify
log('--- restore EnableSubtitleManagement=false ---');
const restore = await api(`/Users/${bobId}/Policy`, {
    method: 'POST', ...A,
    body: { ...bobPolicy, EnableSubtitleManagement: false }
});
assert(restore.status === 204, `policy restore accepted (got ${restore.status})`);
const bobSearchOff = await api(`/Items/${ID}/RemoteSearch/Subtitles/eng`, B);
assert(bobSearchOff.status === 403,
    `after restore, bob's SEARCH is 403 again (got ${bobSearchOff.status}) - the flag fully gates the surface`);

const finalStreams = await subtitleStreams(A, adminId, ID);
assert(finalStreams.length === 0, `testvideo left with no subtitle streams (got ${finalStreams.length})`);
log('VERDICT EVIDENCE (issue 2): the server consistently enforces EnableSubtitleManagement '
    + '(search/download/fetch/upload) and RequiresElevation (delete). A non-admin getting a '
    + '"download" UI action that does nothing is either the web showing the menu without the '
    + 'policy, or the web swallowing the 403 promise rejection - see FINDINGS.md.');
