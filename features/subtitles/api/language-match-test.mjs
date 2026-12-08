// Upstream issue jellyfin#18487: "Subtitle/audio language preference Greek
// (ell) never matches any stream".
//
// The report (12.x-era): the language-preference matching compared the raw
// preference string against stream languages, after NormalizeLanguage had
// already resolved ell to the display name "Greek, Modern (1453-)" - a
// hyphenated name no ffprobe stream ever carries - so a Greek (ell/gre)
// subtitle or audio track was never auto-selected, even with SubtitleMode
// Always.
//
// VERDICT on the my-build 13.0 line (jellyfin-dev13 @ :8097): DOES NOT
// REPRODUCE - ALREADY-FIXED-UPSTREAM by PR #18072 "Keep language variants
// distinguishable" (backport a2ca4a7b84, included in our upstream base
// b872d73030): a preference is expanded via
// ILocalizationManager.GetMediaStreamLanguageCodes to EVERY code a stream of
// that language can be tagged with (Greek: [ell, gre] - the iso6392 entry is
// `ell|gre|el`), and MediaStreamSelector.MatchesPreferredLanguage compares
// stream languages against that list. Verified live:
//   - SubtitleLanguagePreference=ell + SubtitleMode=Always -> PlaybackInfo
//     selects the Greek subtitle stream (both ell streams score as matches).
//   - gre (bibliographic three-letter) and el (two-letter) preferences match
//     the same streams.
//   - The external `Movie.gre.srt` is even probed with its language
//     NORMALIZED to ell at parse time (ExternalPathParser keeps variants
//     distinguishable, legacy codes normalized).
//   - AudioLanguagePreference=ell (PlayDefaultAudioTrack=false) selects the
//     ell audio track over the eng default track.
//
// All pins are GREEN regression guards: a red [REGRESSION #18487] pin means
// the preference-to-codes expansion regressed and the upstream bug is back.
//
// Setup: self-contained and self-cleaning. Each run crafts a THROWAWAY movie
// (unique name) with the server container's ffmpeg: testvideo + two audio
// tracks (eng default, ell) + an embedded srt subtitle tagged ell + an
// external <name>.gre.srt. Files are staged through the writable /cache bind
// (jellyfin-data13/cache) and moved into the shared media tree
// (jellyfin-data/media) from the host. The run sets bob's language
// preferences, probes PlaybackInfo, then restores bob's configuration, the
// media folder, the stage dir and the library item. testvideo is only ever
// READ (ffmpeg input).
//
// Usage: node features/subtitles/api/language-match-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { api, setBase, log, assert, sleep, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const execFileP = promisify(execFile);

const DEVICE = 'language-match-test';
const CONTAINER = 'jellyfin-dev13';
const FFMPEG = '/usr/lib/jellyfin-ffmpeg/ffmpeg';

// Host-side server data layout (docker bind mounts).
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MEDIA = path.join(REPO, 'jellyfin-data', 'media');
const STAGE = path.join(REPO, 'jellyfin-data13', 'cache', `lang-match-${Date.now()}`);

// Unique throwaway movie per run.
const TITLE = `LangMatch18487 ${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
const FOLDER = path.join(MEDIA, `${TITLE} (2010)`);
const MKV = path.join(FOLDER, `${TITLE} (2010).mkv`);
const EXT_SRT = path.join(FOLDER, `${TITLE} (2010).gre.srt`);
const SRT_EMBED = path.join(STAGE, 'ell.srt');
const SRT_EXT = path.join(STAGE, 'ext.srt');

const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-admin`,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(adminAuth.status === 200, `admin session login (got ${adminAuth.status})`);
const admin = { token: adminAuth.data.AccessToken, userId: adminAuth.data.User.Id, deviceId: `${DEVICE}-admin` };

const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-bob`,
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(bobAuth.status === 200, `bob session login (got ${bobAuth.status})`);
const bob = { token: bobAuth.data.AccessToken, userId: bobAuth.data.User.Id, deviceId: `${DEVICE}-bob` };

const run = (args, label) => execFileP('docker', ['exec', CONTAINER, FFMPEG, '-nostdin', '-y', ...args])
    .catch(e => { throw new Error(`${label} failed: ${(e.stderr || e.message).slice(-500)}`); });

let itemId = null;
let origCfg = null;
try {
    // ------------------------------------------------------------ craft media
    fs.mkdirSync(STAGE, { recursive: true });
    fs.writeFileSync(SRT_EMBED, '1\r\n00:00:00,500 --> 00:00:03,000\r\nGreek embedded track QA\r\n');
    fs.writeFileSync(SRT_EXT, '1\r\n00:00:00,500 --> 00:00:03,000\r\nGreek external gre track QA\r\n');

    // mkv: testvideo + audio eng (default) + audio ell + embedded srt tagged ell
    await run(['-i', '/media/testvideo.mp4', '-i', `/cache/${path.basename(STAGE)}/ell.srt`,
        '-map', '0:v', '-map', '0:a', '-map', '0:a', '-map', '1:0',
        '-c', 'copy', '-c:s', 'srt',
        '-metadata:s:a:0', 'language=eng',
        '-metadata:s:a:1', 'language=ell',
        '-metadata:s:s:0', 'language=ell',
        `/cache/${path.basename(STAGE)}/${path.basename(MKV)}`], 'craft mkv');

    fs.mkdirSync(FOLDER, { recursive: true });
    fs.renameSync(path.join(STAGE, path.basename(MKV)), MKV);
    fs.renameSync(SRT_EXT, EXT_SRT);
    assert(fs.existsSync(MKV) && fs.existsSync(EXT_SRT), `throwaway item crafted ("${TITLE} (2010)")`);
    log(`crafted throwaway item "${TITLE} (2010)" (mkv: audio eng+ell, embedded ell srt, external .gre.srt)`);

    // ------------------------------------------------------- scan + shape
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let item = null;
    for (let i = 0; i < 30 && !item; i++) {
        await sleep(2000);
        const res = await api(`/Items?recursive=true&searchTerm=${encodeURIComponent(TITLE)}&includeItemTypes=Movie`, admin);
        item = res.data.Items.find(x => x.Name === `${TITLE} (2010)`);
    }
    assert(!!item, `library scan picks up the throwaway item (searched for "${TITLE}")`);
    itemId = item?.Id;
    await api(`/Items/${itemId}/Refresh?MetadataRefreshMode=Default&ImageRefreshMode=Default`, { method: 'POST', ...admin });

    // Poll until both subtitle streams are probed.
    let streams = [];
    for (let i = 0; i < 20; i++) {
        const det = await api(`/Users/${admin.userId}/Items/${itemId}?fields=MediaStreams`, admin);
        streams = det.data.MediaStreams || [];
        if (streams.filter(s => s.Type === 'Subtitle').length >= 2) break;
        await sleep(1000);
    }
    const subs = streams.filter(s => s.Type === 'Subtitle');
    const auds = streams.filter(s => s.Type === 'Audio');
    const ellSubs = subs.filter(s => (s.Language || '').toLowerCase() === 'ell');
    assert(subs.length === 2, `both subtitle streams probed (got ${subs.length})`);
    assert(ellSubs.length === 2,
        `[REGRESSION #18487] the ell-tagged embedded and .gre.srt external subtitles are both probed as Greek ell ([${subs.map(s => `${s.Index}:${s.Language}${s.IsExternal ? ' ext' : ''}`).join(', ')}])`);
    assert(auds.length === 2 && auds.some(s => s.Language === 'eng') && auds.some(s => s.Language === 'ell'),
        `eng + ell audio tracks probed ([${auds.map(s => `${s.Index}:${s.Language}`).join(', ')}])`);

    // -------------------------------------------------- bob's preferences
    const udRes = await api(`/Users/${bob.userId}`, bob);
    origCfg = udRes.data.Configuration;
    assert(!!origCfg, `bob's user configuration is readable via GET /Users/{id} (got ${udRes.status})`);

    const setCfg = async (patch) => {
        const merged = { ...origCfg, ...patch };
        const r = await api(`/Users/Configuration?userId=${bob.userId}`, { method: 'POST', ...bob, body: merged });
        return r.status;
    };

    const playbackInfo = async () => {
        const r = await api(`/Items/${itemId}/PlaybackInfo?UserId=${bob.userId}`, { method: 'POST', ...bob, body: {} });
        const ms = r.data?.MediaSources?.[0];
        return {
            status: r.status,
            defSub: ms?.DefaultSubtitleStreamIndex,
            defAud: ms?.DefaultAudioStreamIndex,
            subStreams: (ms?.MediaStreams || []).filter(s => s.Type === 'Subtitle'),
            audioLangs: Object.fromEntries((ms?.MediaStreams || []).filter(s => s.Type === 'Audio').map(s => [s.Index, s.Language]))
        };
    };

    // -------------------------------------------- the #18487 contract rows
    // Row 1: ell preference + Always must select a Greek subtitle stream.
    assert(await setCfg({ SubtitleLanguagePreference: 'ell', SubtitleMode: 'Always' }) === 204,
        'bob: SubtitleLanguagePreference=ell, SubtitleMode=Always accepted');
    await sleep(400);
    let pi = await playbackInfo();
    assert(pi.status === 200, `PlaybackInfo returns 200 (got ${pi.status})`);
    assert(ellSubs.some(s => s.Index === pi.defSub),
        `[REGRESSION #18487] preference "ell" selects a Greek subtitle stream (DefaultSubtitleStreamIndex=${pi.defSub}, want one of [${ellSubs.map(s => s.Index).join(', ')}])`);
    assert(pi.subStreams.every(s => s.Index !== pi.defSub || (s.Score ?? 0) >= 10_000_000),
        `[REGRESSION #18487] the selected ell stream scores as a language match (score=${pi.subStreams.find(s => s.Index === pi.defSub)?.Score})`);

    // Row 2 (bonus): the bibliographic three-letter code gre must match too.
    assert(await setCfg({ SubtitleLanguagePreference: 'gre' }) === 204,
        'bob: SubtitleLanguagePreference=gre accepted');
    await sleep(400);
    pi = await playbackInfo();
    assert(ellSubs.some(s => s.Index === pi.defSub),
        `[REGRESSION #18487] preference "gre" (bibliographic code) matches the same Greek streams (DefaultSubtitleStreamIndex=${pi.defSub})`);

    // Row 3 (bonus): the two-letter code el must match too.
    assert(await setCfg({ SubtitleLanguagePreference: 'el' }) === 204,
        'bob: SubtitleLanguagePreference=el accepted');
    await sleep(400);
    pi = await playbackInfo();
    assert(ellSubs.some(s => s.Index === pi.defSub),
        `[REGRESSION #18487] preference "el" (two-letter code) matches the same Greek streams (DefaultSubtitleStreamIndex=${pi.defSub})`);

    // Row 4 (audio side): AudioLanguagePreference=ell must pick the ell track.
    assert(await setCfg({ SubtitleLanguagePreference: 'ell', AudioLanguagePreference: 'ell', PlayDefaultAudioTrack: false }) === 204,
        'bob: AudioLanguagePreference=ell, PlayDefaultAudioTrack=false accepted');
    await sleep(400);
    pi = await playbackInfo();
    const ellAudioIndex = Number(Object.entries(pi.audioLangs).find(([, lang]) => lang === 'ell')?.[0] ?? -1);
    assert(pi.defAud === ellAudioIndex,
        `[REGRESSION #18487] AudioLanguagePreference "ell" selects the ell audio track over the eng default (DefaultAudioStreamIndex=${pi.defAud}, ell track=${ellAudioIndex})`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (origCfg) {
        const r = await api(`/Users/Configuration?userId=${bob.userId}`, {
            method: 'POST', ...bob,
            body: {
                ...origCfg,
                SubtitleMode: origCfg.SubtitleMode,
                SubtitleLanguagePreference: origCfg.SubtitleLanguagePreference,
                AudioLanguagePreference: origCfg.AudioLanguagePreference,
                PlayDefaultAudioTrack: origCfg.PlayDefaultAudioTrack
            }
        });
        assert(r.status === 204, `bob's configuration restored (${r.status})`);
    }
    try { fs.rmSync(FOLDER, { recursive: true, force: true }); } catch { /* best effort */ }
    try { fs.rmSync(STAGE, { recursive: true, force: true }); } catch { /* best effort */ }
    if (itemId) {
        await api('/Library/Refresh', { method: 'POST', ...admin });
        let gone = false;
        for (let i = 0; i < 15 && !gone; i++) {
            await sleep(2000);
            const res = await api(`/Items?recursive=true&searchTerm=${encodeURIComponent(TITLE)}&includeItemTypes=Movie`, admin);
            gone = !(res.data.Items || []).some(x => x.Id === itemId);
        }
        assert(gone, 'cleanup: throwaway item removed from the library');
    }
    log('cleanup done (config restored, media + stage removed, item rescanned away)');
}

log(`done. ${process.exitCode ? 'FAILURES above.' : 'All pins green.'}`);
