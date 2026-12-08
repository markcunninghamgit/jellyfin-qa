// Upstream issue jellyfin#18544: "External Greek subtitles get a full
// language name instead of an ISO code, creating an empty language
// filter" (W3-8, wave 3) - GREEN REGRESSION GUARD: does NOT reproduce on
// the 13.0 line.
//
// Reported against 12.2: external `Movie.el.srt` subtitles ended up with
// Language = "Greek, Modern (1453-)" (the localication DISPLAY name)
// instead of an ISO code, so the subtitle-language filter offered an
// option that matched nothing - selecting it returned an empty list even
// though the items carried exactly that value.
//
// NOT REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, 13.0.0,
// my-build 50e0fa3f88, probed 2026-12-08): an external `Movie.el.srt`
// parses to Language = "ell" (an ISO 639 code - the same normalization
// our #18487 spec observed for `.gre.srt`; upstream PR #18072 "Keep
// language variants distinguishable" normalized the external-sub
// parser's language resolution), the control `Movie.en.srt` parses to
// "eng", and GET /Items?Filters=HasSubtitles&SubtitleLanguages=<stored
// code> returns the item for both. No display name is ever stored on the
// stream, so no dead filter option can appear. This spec pins that
// working contract so a regression of the parser normalization (or of
// the code-based SubtitleLanguages filter) goes red.
//
// DOCUMENTED 13.0 semantics (not part of the #18544 contract, pinned so a
// change is noticed): the SubtitleLanguages FILTER is an exact match on
// the STORED stream code - the two-letter "el" and the bibliographic
// "gre" do NOT match the stored "ell". Filter options are derived from
// the stored values (which are codes), so users are always offered a
// working value; this is deliberately different from language
// PREFERENCES, which expand variants via
// ILocalizationManager.GetMediaStreamLanguageCodes (see
// features/subtitles/api/language-match-test.mjs, #18487).
//
// Setup: a throwaway folder-per-movie (`<TITLE> (2010)/`) with a copy of
// testvideo plus `Movie.el.srt` and a control `Movie.en.srt` written
// directly into the Movies library root (host path jellyfin-data/media,
// container /media). Self-cleaning: a start-of-run sweep removes crashed
// leftovers; the finally block deletes the folder and rescans.
// testvideo is only ever READ (cp source).
//
// Usage: node features/subtitles/api/external-language-code-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const TITLE = `EllFilter18544-${RUN}`;
const FOLDER_NAME = `${TITLE} (2010)`;
const DIR = path.join(MEDIA, FOLDER_NAME);

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `ellfilter-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `ellfilter-${RUN}` };

// sweep crashed-run leftovers (folders + item rows)
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('EllFilter18544-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover "${entry}"`);
    }
}
const findMine = () => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${TITLE}&Fields=Path,MediaStreams`, admin)
    .then(r => (r.data?.Items || []).find(x => (x.Path || '').includes(FOLDER_NAME)) || null);
await api('/Library/Refresh', { method: 'POST', ...admin });
for (let i = 0; i < 20 && await findMine(); i++) await sleep(2000);
assert(!(await findMine()), 'start-of-run sweep: no leftover EllFilter18544 items from crashed runs');

// ------------------------------------------------------------- craft + scan
fs.mkdirSync(DIR, { recursive: true });
fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${FOLDER_NAME}.mp4`));
const srt = n => `1\n00:00:01,000 --> 00:00:02,000\nhello ${n}\n`;
fs.writeFileSync(path.join(DIR, `${FOLDER_NAME}.el.srt`), srt('greek'));
fs.writeFileSync(path.join(DIR, `${FOLDER_NAME}.en.srt`), srt('english'));

await api('/Library/Refresh', { method: 'POST', ...admin });
let item = null;
for (let i = 0; i < 30 && !item; i++) { await sleep(2000); item = await findMine(); }
assert(!!item, `scan picks up the crafted movie (folder "${FOLDER_NAME}")`);

try {
    const subs = (item.MediaStreams || []).filter(s => s.Type === 'Subtitle');
    assert(subs.length === 2, `both external subtitles are probed onto the item (got ${subs.length} subtitle streams)`);

    const ell = subs.find(s => s.IsExternal && s.Language !== 'eng');
    const eng = subs.find(s => s.Language === 'eng');
    assert(!!ell && !!eng, 'the Greek and the English external subtitle streams are both present (el/en files)');

    // --------------------------------------- the #18544 contract (green guards)
    assert(/^(el|ell|gre)$/i.test(ell.Language || ''),
        `[REGRESSION #18544] the external Greek subtitle's Language is an ISO code "${ell.Language}", not the display name "Greek, Modern (1453-)" (a display name here would recreate the dead filter option from the 12.2 report)`);
    assert(!/[\s()]/.test(ell.Language || ''),
        `[REGRESSION #18544] the stored language contains no spaces or parentheses (got "${ell.Language}") - the 12.2 bug stored "Greek, Modern (1453-)" verbatim`);
    assert(ell.IsExternal === true && ell.Codec === 'subrip',
        `the Greek stream is the external .el.srt (IsExternal=${ell.IsExternal}, codec ${ell.Codec})`);
    assert((ell.DisplayTitle || '').toLowerCase().includes('greek'),
        `the display title localizes the code for the UI ("${ell.DisplayTitle}")`);

    // filtering by the STORED code must return the item (the 12.2 filter was dead)
    const fEll = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&Filters=HasSubtitles&SubtitleLanguages=${encodeURIComponent(ell.Language)}&Fields=Path`, admin);
    assert((fEll.data?.Items || []).some(i => (i.Path || '').includes(FOLDER_NAME)),
        `[REGRESSION #18544] the subtitle-language filter matches when filtering by the stored code "${ell.Language}" (got ${(fEll.data?.Items || []).length} items - the 12.2 bug returned an empty list for the offered option)`);

    // ------------------------------------------------------ control English row
    assert(eng.IsExternal === true && eng.Codec === 'subrip',
        `the English control stream is the external .en.srt (lang "${eng.Language}", codec ${eng.Codec})`);
    assert(/^(en|eng)$/i.test(eng.Language || ''),
        `the English external subtitle also stores a code ("${eng.Language}"), not a display name`);
    const fEng = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&Filters=HasSubtitles&SubtitleLanguages=${encodeURIComponent(eng.Language)}&Fields=Path`, admin);
    assert((fEng.data?.Items || []).some(i => (i.Path || '').includes(FOLDER_NAME)),
        `the subtitle-language filter also matches the English control row (filtering by "${eng.Language}")`);

    // --------------------------- documented exact-code filter semantics (13.0)
    const fEl = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&Filters=HasSubtitles&SubtitleLanguages=el&Fields=Path`, admin);
    assert((fEl.data?.Items || []).every(i => !(i.Path || '').includes(FOLDER_NAME)),
        'documented 13.0 semantics: SubtitleLanguages is an exact match on the STORED code - the two-letter "el" does not match the stored "ell" (filter options are derived from stored values, so users are offered working codes; language PREFERENCES are the variant-expanding side, cf. #18487)');
} finally {
    // --------------------------------------------------------------- cleanup
    fs.rmSync(DIR, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) { await sleep(2000); left = await findMine() ? 1 : 0; }
    log(left === 0 ? 'cleanup: crafted movie gone after rescan (library pristine)' : 'cleanup WARNING: item still listed after rescan');
}

log('done. All pins green - #18544 does not reproduce on the 13.0 line; this spec guards the ISO-code contract.');
