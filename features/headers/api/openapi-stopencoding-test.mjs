// Upstream issue jellyfin#18652: "[12.0] StopEncodingProcess API operation
// missing in OpenAPI spec" (W3-3, wave 3).
//
// Since 12.0 the whole HlsSegmentController carries
// [ApiExplorerSettings(IgnoreApi = true)] because most of its operations
// are internal segment/playlist plumbing - but that also hides
// StopEncodingProcess (DELETE /Videos/ActiveEncodings), the one
// CLIENT-FACING operation in the controller (clients use it to cancel
// encodes). Clients generated from the spec lose it.
//
// REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, my-build
// dae5753e69): the route itself is LIVE and correct (204 authenticated /
// 401 anonymous / 400 without the required deviceId+playSessionId query
// params), but the OpenAPI document at /api-docs/openapi.json (302 paths)
// does NOT contain "/Videos/ActiveEncodings" - while the genuinely
// internal /hls/ segment routes are correctly absent too.
//
// GREEN pins: the route behaves correctly (auth/authz/validation), the
// OpenAPI document is served and sane (documented routes like /Items are
// present), and the internal hls routes STAY hidden (the fix must not
// un-hide them).
// RED pins ([ISSUE #18652]) FLIPPED GREEN 2026-12-08 on the dev13
// image built from server my-build@c8390cf152 (fix 801e50de14 merged as
// c8390cf152): "/Videos/ActiveEncodings" appears in the document's
// paths with a `delete` operation, and the internal hls routes STAY
// hidden. Verified x2.
//
// Fix: branch issue-18652-stopencoding-openapi - drop the controller-wide
// IgnoreApi and hide the three internal legacy segment/playlist getters
// per-operation instead (the issue's "make just that operation visible"
// option).
//
// Usage: node features/headers/api/openapi-stopencoding-test.mjs [port|url]

import { api, setBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const DEVICE = 'qa-18652';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: DEVICE,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, deviceId: DEVICE };

// ---------------------------------------------------- the OpenAPI document
const oa = await api('/api-docs/openapi.json', admin);
assert(oa.status === 200, `OpenAPI document served at /api-docs/openapi.json (got ${oa.status})`);
const paths = Object.keys(oa.data?.paths || {});
assert(paths.length > 200, `the document is a full API surface (${paths.length} paths)`);
assert(paths.includes('/Items'), 'sanity: a known documented route (/Items) is present in the document');

// The genuinely internal hls segment/playlist routes must STAY hidden.
const hlsPaths = paths.filter(p => /\/hls\//i.test(p));
assert(hlsPaths.length === 0,
    `internal /hls/ segment routes stay hidden from the document ([${hlsPaths.join(', ')}])`);

// ------------------------------------------- the route itself (live + green)
const stopped = await api('/Videos/ActiveEncodings?deviceId=qa-18652&playSessionId=qa-18652', { method: 'DELETE', ...admin });
assert(stopped.status === 204, `the route works: authenticated DELETE returns 204 (got ${stopped.status})`);
const anon = await api('/Videos/ActiveEncodings?deviceId=qa-18652&playSessionId=qa-18652', { method: 'DELETE' });
assert(anon.status === 401, `the route requires authentication (got ${anon.status})`);
const noParams = await api('/Videos/ActiveEncodings', { method: 'DELETE', ...admin });
assert(noParams.status === 400, `the route validates its required deviceId/playSessionId params (got ${noParams.status})`);

// ---------------------------- the #18652 contract (RED until the fix ships)
const stopPath = oa.data?.paths?.['/Videos/ActiveEncodings'];
assert(!!stopPath,
    `[ISSUE #18652] "/Videos/ActiveEncodings" is present in the OpenAPI document (absent - the controller-wide IgnoreApi hides the client-facing StopEncodingProcess; flips GREEN when the fix image is rebuilt)`);
assert(!!stopPath?.delete,
    `[ISSUE #18652] the documented path defines its DELETE operation (got keys [${Object.keys(stopPath || {}).join(', ')}])`);

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18652] pins are red until the fix image ships).' : 'All pins green.'}`);
