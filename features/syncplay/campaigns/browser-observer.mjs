// Real-browser observer for chaos campaigns.
//
// Runs actual Chromium clients (the real web client, real player) against the
// campaign group and records what a human would experience while the synthetic
// personas wreak havoc: position samples, drift vs the group position, banner
// visibility, waiting-strip visibility, stuck playback. Fail-soft: incidents
// are logged and the run continues; pages that die are relaunched.
//
// One user runs as N tabs of the same browser (same localStorage => same
// session, same device) to exercise the many-tabs-one-login case in a REAL
// client, including tab churn (close one tab, open another).
//
// Usage: node browser-observer.mjs (imports resolve from the repo)
//   node chaos-observer.mjs --campaign A --out <dir> --duration 21600 \
//     --group "Chaos A" --creds /path/creds.json \
//     --users w1,w2 --tabs-user wt --tabs 3 --movie longvideo
//
// creds file: same JSON as chaos.mjs ({"A-w1": "pw", ...}).

import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import {
    BASE, login, joinGroup, playMovie, banner, bannerText, waitingStrip,
    osdTogglePause, simulateStall, videoPosition, isPlaying, collectSyncPlayLogs,
    otherTabBanner
} from '../browser/helpers.mjs';
import { startRateLimitProxy } from '../../../lib/rate-limit-proxy.mjs';

function arg(flag, def) {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : def;
}

const CAMPAIGN = arg('--campaign', 'A');
const OUT = arg('--out', `campaigns/${CAMPAIGN}`);
const DURATION = parseInt(arg('--duration', '3600'), 10) * 1000;
const GROUP = arg('--group', `${CAMPAIGN} group`);
const CREDS_FILE = arg('--creds', null);
const USERS = (arg('--users', '') || '').split(',').filter(Boolean);
const TABS_USER = arg('--tabs-user', null);
const TABS_N = parseInt(arg('--tabs', '3'), 10);
const MOVIE = arg('--movie', 'longvideo');
// --movie accepts a comma-separated list; every play action picks one at
// random so gremlins keep switching the group's media (stresses the banner).
const MOVIES = MOVIE.split(',').map(m => m.trim()).filter(Boolean);
const pickMovie = () => MOVIES[Math.floor(Math.random() * MOVIES.length)];
// --throttle-user <name>: that observer's ENTIRE client (UI, API, video
// data) runs through lib/rate-limit-proxy.mjs - real TCP-level bandwidth
// starvation. CDP throttling cannot do this (it does not apply to media
// range requests). The proxy starts unthrottled (login/join at full
// speed), drops to --throttle-rate after everyone is playing, and every
// --throttle-cycle seconds briefly reopens the pipe (recovery windows,
// waiting-strip cycles for the other members to observe).
const THROTTLE_USER = arg('--throttle-user', null);
const THROTTLE_RATE = parseInt(arg('--throttle-rate', String(50 * 1024)), 10);
const THROTTLE_CYCLE = parseInt(arg('--throttle-cycle', '240'), 10); // seconds slow between 30s recovery windows

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
const EVENTS = path.join(OUT, 'events.jsonl');
const creds = CREDS_FILE ? JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8')) : {};

const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
const S = (s) => s * 1000;
const started = Date.now();
const shouldStop = () => Date.now() - started >= DURATION;

function event(kind, actor, detail) {
    fs.appendFileSync(EVENTS, JSON.stringify({
        ts: new Date().toISOString(), campaign: CAMPAIGN, actor,
        persona: 'web', kind, detail
    }) + '\n');
    if (kind === 'incident' || kind === 'beat') {
        console.log(`[${kind}] ${actor}: ${JSON.stringify(detail).slice(0, 240)}`);
    }
}

// Screenshots on incidents, quota-limited so a bad night can't fill the disk.
const lastShot = new Map();
async function shot(actor, page, label) {
    const now = Date.now();
    if (now - (lastShot.get(actor) || 0) < 5 * 60 * 1000) return;
    lastShot.set(actor, now);
    try {
        await page.screenshot({ path: path.join(OUT, 'shots', `${actor}-${label}-${Date.now()}.png`) });
    } catch { /* page may be gone */ }
}

// Read the group state from inside the page session (REST with the client's
// own token, scanned out of localStorage — key name varies by client build).
// Parses the group banner into { state, media }. Modern React banner:
//   "<GroupName><StateLabel> — <media> (pos) — <members>"  Legacy banner:
//   "SyncPlay group: <name> — <State> — <media> — <members>".
// In both, the media segment directly follows the segment ending in the
// state word ("Nothing playing" when the group is idle).
function parseBanner(text) {
    const parts = text.split(' — ').map(s => s.trim());
    const stateIdx = parts.findIndex(p => /(Playing|Paused|Waiting|Idle)$/.test(p));
    if (stateIdx < 0) return { state: null, media: null };
    return {
        state: parts[stateIdx].match(/(Playing|Paused|Waiting|Idle)$/)[1],
        media: parts[stateIdx + 1] ?? null
    };
}

async function groupState(page) {
    return page.evaluate(async () => {
        let token = null;
        let userId = null;
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i));
            if (v && v.includes('AccessToken')) {
                try {
                    const j = JSON.parse(v);
                    token = j.AccessToken
                        || (j.Servers && j.Servers[0] && j.Servers[0].AccessToken)
                        || Object.values(j).flatMap?.(x => x?.AccessToken ? [x.AccessToken] : [])?.[0]
                        || token;
                    userId = j.UserId
                        || (j.Servers && j.Servers[0] && j.Servers[0].UserId)
                        || userId;
                } catch { /* not json */ }
            }
        }
        if (!token) return { error: 'no-token' };
        const res = await fetch('/SyncPlay/List', {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        const groups = await res.json();
        return { groups, userId };
    });
}

// The saved resume position for the given item, from the server's view
// (UserData.PlaybackPositionTicks), read inside the page session. Returns
// { posS, played, runTimeS } or null when it cannot be read (no group
// item, no credentials, network hiccup - callers treat null as "no data").
async function savedResume(page, itemId) {
    if (!itemId) return null;
    return page.evaluate(async (itemId) => {
        let token = null;
        let userId = null;
        for (let i = 0; i < localStorage.length; i++) {
            const v = localStorage.getItem(localStorage.key(i));
            if (v && v.includes('AccessToken')) {
                try {
                    const j = JSON.parse(v);
                    token = j.AccessToken
                        || (j.Servers && j.Servers[0] && j.Servers[0].AccessToken)
                        || null;
                    userId = j.UserId
                        || (j.Servers && j.Servers[0] && j.Servers[0].UserId)
                        || null;
                } catch { /* not json */ }
            }
        }
        if (!token || !userId) return null;
        const res = await fetch(`/Users/${userId}/Items/${itemId}`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        if (!res.ok) return null;
        const item = await res.json();
        const ud = item.UserData || {};
        return {
            posS: (ud.PlaybackPositionTicks || 0) / 10000000,
            played: ud.Played === true,
            runTimeS: (item.RunTimeTicks || 0) / 10000000
        };
    }, itemId).catch(() => null);
}

// Authenticated if a token is in localStorage. The guest shell also shows the
// SyncPlay toolbar button for a couple of seconds before redirecting to
// /login, so the button alone is NOT proof of an authenticated session.
async function ensureLoggedIn(page, username, password, base = BASE) {
    await page.goto(base);
    const hasCreds = await page.evaluate(() =>
        [...Array(localStorage.length).keys()].some(i =>
            localStorage.getItem(localStorage.key(i))?.includes('AccessToken')));
    if (hasCreds) {
        await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
        return;
    }
    await login(page, username, password);
}

// Dismiss any leftover action sheet / dialog (a play-confirmation sheet
// left open covers the screen: cards stay hidden and every retry fails).
async function dismissDialogs(page) {
    for (let i = 0; i < 3; i++) {
        const up = await page.locator('.actionSheet, [role="dialog"]').first().isVisible().catch(() => false);
        if (!up) return;
        await page.keyboard.press('Escape').catch(() => {});
        await page.evaluate(() => {
            const btn = [...document.querySelectorAll('.btnCancel, [data-dismiss]')].pop();
            if (btn) btn.click();
        }).catch(() => {});
        await page.waitForTimeout(500);
    }
}

// Any <video> element up = we are in the group playback UI (joining a
// playing group auto-opens the player — no need to initiate anything).
async function hasVideo(page) {
    try {
        return !!(await videoPosition(page));
    } catch {
        return false;
    }
}

// Bring one page from cold start into "playing in the campaign group".
// Tolerates: an already-authenticated context (recovery reuses it), an
// already-member session (restore), joining a group whose playback already
// auto-started (skip playMovie), and details pages slow under load (retries).
async function bringIntoGroup(page, username, password, base = BASE) {
    await ensureLoggedIn(page, username, password, base);
    try {
        await banner(page).filter({ hasText: GROUP }).waitFor({ timeout: 5_000 });
    } catch {
        try {
            await joinGroup(page, GROUP);
        } catch (e) {
            // group may not exist yet (campaign just starting) — retry window
            event('incident', username, { act: 'join-failed-retry', error: String(e?.message || e).slice(0, 150) });
            await page.waitForTimeout(S(rand(10, 20)));
            await joinGroup(page, GROUP);
        }
    }
    await page.waitForTimeout(S(2));
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
        if (await hasVideo(page)) return; // join already started playback for us
        try {
            await playMovie(page, pickMovie(), "group", base);
            await page.waitForTimeout(S(3));
            return;
        } catch (e) {
            lastErr = e;
            event('incident', username, { act: 'play-retry', attempt: attempt + 1, error: String(e?.message || e).slice(0, 150) });
            await dismissDialogs(page);
            await page.waitForTimeout(S(rand(4, 10)));
            if (await hasVideo(page)) return; // playback started mid-retry
            // a broken full-screen player state (player view up, <video>
            // gone) hides every route behind it; only a reload clears it.
            await page.reload();
            await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
            await page.goto(`${base}/web/#/home`);
        }
    }
    throw lastErr;
}

// ---------------------------------------------------------------- observer
class WebObserver {
    constructor(browser, actor, password, isTabs = false, base = BASE) {
        this.browser = browser;
        this.actor = actor;
        this.password = password;
        this.isTabs = isTabs;
        this.base = base; // may be a rate-limit proxy URL (slow friend)
        this.pages = [];
        this.samplesSinceVideo = 0;
        this.needsReplay = false;
        this.samplesSinceBanner = 0;
        this.samplesSinceBannerStale = 0;
        this.samplesWaiting = 0;
        this.samplesStripLingering = 0;
        this.stripLatched = false;
        this.incidentCount = 0;
        this.actionCount = 0;
        this.lastLeaderIdx = -1;
        this.resumeItem = null;
        this.lastResumePos = null;
        this.lastResumeVideoS = null;
        this.resumeSquelch = 0;
    }

    // Saved-resume-position drift watch (the multi-tab stale-position bug
    // class): sample the server's saved resume position for the group's
    // current item and flag a backward jump beyond one progress interval
    // (~10 s + slack). Sampled while paused too - that is exactly when a
    // stale tab's timer used to re-report an old position and overwrite
    // fresher progress. A position reset to 0 near the item's end is the
    // by-design watched-clear (MaxResumePct), not an incident.
    // videoS: this session's own playback position this sample. A backward
    // jump in BOTH the video and the saved position is a group seek
    // (legitimate: everyone moved). A backward saved position while the
    // video did NOT move backward is a stale-position overwrite - the
    // multi-tab bug class this watch exists to catch.
    async checkResume(page, group, videoS) {
        const itemId = group?.PlayingItemId ?? null;
        if (itemId !== this.resumeItem) {
            this.resumeItem = itemId; // media switch: reset the baseline
            this.lastResumePos = null;
        }
        const seeked = (
            videoS !== null && videoS !== undefined
            && this.lastResumeVideoS !== null
            && (this.lastResumeVideoS - videoS) > 12
        );
        this.lastResumeVideoS = (videoS === undefined) ? null : videoS;
        if (seeked) this.lastResumePos = null; // we moved with the group: new baseline
        // The saved position lags the video across a group seek (it is
        // reported on the 10 s interval), so a seek can surface as a
        // baseline drop one sample LATE. Squelch regressions for two
        // samples after any seek (seen once in TABSDET as a false
        // resume-regressed with videoS=0).
        if (seeked) this.resumeSquelch = 2;
        if (!itemId) return null;
        const saved = await savedResume(page, itemId);
        if (!saved) return null;
        const prev = this.lastResumePos;
        this.lastResumePos = saved.posS;
        if (prev === null) return saved;
        if (this.resumeSquelch > 0) {
            this.resumeSquelch--;
            return saved;
        }
        const drop = prev - saved.posS;
        const nearEnd = saved.runTimeS > 0 && prev > 0.9 * saved.runTimeS;
        // A drop to EXACTLY 0 while the video is also at 0 is a restart
        // (the group re-queued the item or replayed from the beginning):
        // the server legitimately resets the saved position. Trade-off: a
        // stale tab paused AT 0 would also write 0 - but the pause-timer
        // fix means paused tabs never report at all, so post-fix a 0-drop
        // is a restart; mid-position stale overwrites (the real bug shape)
        // still fire.
        const freshRestart = saved.posS === 0 && videoS !== null && videoS < 5;
        if (drop > 12 && !(saved.posS === 0 && (saved.played || nearEnd)) && !freshRestart) {
            this.incident('resume-regressed', {
                fromS: Math.round(prev), toS: Math.round(saved.posS),
                dropS: Math.round(drop), videoS: videoS === null ? null : Math.round(videoS),
                item: String(itemId).slice(0, 8)
            });
        }
        return saved;
    }

    async start() {
        this.context = await this.browser.newContext();
        this.context.setDefaultTimeout(45_000);
        const n = this.isTabs ? TABS_N : 1;
        for (let i = 0; i < n; i++) {
            const page = await this.newPage();
            await this.enter(page, i === 0);
            this.pages.push(page);
            await new Promise(r => setTimeout(r, S(rand(2, 6))));
        }
        event('obs', this.actor, { act: 'started', tabs: n });
    }

    // A tracked page: console syncplay logs + renderer-crash incident.
    async newPage() {
        const page = await this.context.newPage();
        collectSyncPlayLogs(page, []);
        page.on('crash', () => event('incident', this.actor, { act: 'page-crashed' }));
        return page;
    }

    // First page does login+join+play; further tabs of the same context share
    // localStorage, so they land in the same session (the many-tabs case).
    async enter(page, first) {
        if (first) {
            await bringIntoGroup(page, this.actor, this.password, this.base);
        } else {
            await page.goto(this.base);
            await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
        }
    }

    async sample() {
        if (this.isTabs) return this.sampleTabs();

        const page = this.pages[0];
        if (!page || page.isClosed()) throw new Error('primary page closed');
        const video = await videoPosition(page).catch(() => null);
        const state = await groupState(page).catch(e => ({ error: String(e?.message || e).slice(0, 200) }));
        const group = state.groups?.find?.(g => g.GroupName === GROUP) || null;
        const banner = await bannerText(page).catch(() => '');
        const waiting = await waitingStrip(page).isVisible().catch(() => false);

        if (!video) {
            this.samplesSinceVideo++;
        } else {
            this.samplesSinceVideo = 0;
        }
        const inGroup = group?.IsMember === true;
        if (inGroup && !/group/i.test(banner || '')) {
            this.samplesSinceBanner++;
        } else {
            this.samplesSinceBanner = 0;
        }
        // The waiting strip is CORRECT whenever the server says the group is
        // in the Waiting state: the client hides it on every group-state-change
        // (groupBanner.js updateWaiting only keeps it for state === 'Waiting').
        // TABSDET 1/3/4 analysis: across ~1150 samples the strip was visible in
        // 100% of Waiting samples and 0% of Playing/Paused samples - it tracks
        // the group state exactly. Gremlin load (set-queue/buffer/seek churn)
        // legitimately keeps a group Waiting for minutes, so a merely-long
        // Waiting period is NOT a stuck strip. "Stuck" means the strip
        // LINGERS after the group left Waiting (client failed to clear).
        // groupState is fetched just before the strip check, so a state
        // transition landing between the two reads can produce one false
        // sample - hence the 2-sample threshold (~15-35 s). Unknown group
        // state (fetch error) never counts (fail-soft).
        const groupWaiting = group?.State === 'Waiting';
        if (waiting) this.samplesWaiting++; else this.samplesWaiting = 0;
        const stripLingering = waiting && group !== null && !groupWaiting;
        if (stripLingering) this.samplesStripLingering++; else this.samplesStripLingering = 0;

        // Stuck-playback incident: group says playing but our video is paused
        // or absent for several consecutive samples.
        const groupPlaying = group?.State === 'Playing';
        const videoPausedOrGone = !video || video.paused;
        const stuck = groupPlaying && videoPausedOrGone && this.samplesSinceVideo + (video?.paused ? 1 : 0) >= 4;

        const driftS = (video && group?.CurrentPositionTicks)
            ? Math.abs(video.time - group.CurrentPositionTicks / 10_000_000)
            : null;

        const saved = await this.checkResume(page, group, video ? video.time : null).catch(() => null);

        event('obs', this.actor, {
            act: 'sample',
            videoTime: video?.time ?? null,
            paused: video?.paused ?? null,
            groupState: group?.State ?? null,
            groupPlaying,
            groupPosS: group?.CurrentPositionTicks ? group.CurrentPositionTicks / 10_000_000 : null,
            groupPlayingItem: group?.PlayingItemName ?? null,
            members: group?.Participants?.length ?? null,
            waiting,
            groupWaiting,
            banner: /group/i.test(banner || ''),
            driftS,
            savedPosS: saved?.posS ?? null,
            inGroup
        });

        if (stuck) {
            this.incident('stuck-playback', { groupState: group?.State, video: video ? 'paused' : 'absent', since: this.samplesSinceVideo });
            // When our player is gone while the group plays, try to get back
            // in (what a real user would do); rate-limited by the incident
            // screenshot quota (5 min).
            if (!video) this.needsReplay = true;
        }
        if (inGroup && this.samplesSinceBanner >= 4) {
            this.incident('banner-missing', { banner: (banner || '').slice(0, 120) });
        }
        // Banner content vs the server's own group info (from REST). The
        // reported real-server bug: playback switches for everyone but the
        // banner keeps claiming "Nothing playing". Three consecutive
        // disagreeing samples (~1 minute) means genuinely stale banner data,
        // not the ~1s settle after a media switch.
        if (inGroup && banner) {
            const m = parseBanner(banner);
            const serverState = group?.State ?? null;
            const serverMedia = group?.PlayingItemName ?? null;
            const stateMismatch = Boolean(serverState && m.state && m.state !== serverState);
            const mediaMismatch = Boolean(
                (serverMedia && (!m.media || !m.media.startsWith(serverMedia)))
                || (!serverMedia && m.media && !/nothing playing/i.test(m.media))
            );
            if (stateMismatch || mediaMismatch) {
                this.samplesSinceBannerStale++;
                if (this.samplesSinceBannerStale >= 3) {
                    this.incident('banner-stale', {
                        bannerState: m.state, serverState,
                        bannerMedia: (m.media || '').slice(0, 60), serverMedia,
                        banner: banner.slice(0, 140)
                    });
                }
            } else {
                this.samplesSinceBannerStale = 0;
            }
        } else {
            this.samplesSinceBannerStale = 0;
        }
        if (this.samplesStripLingering >= 2) {
            // One incident per episode: latch until the strip actually
            // clears (the old code refired on every sample, so a single
            // long window reported as many incidents - the TABSDET4
            // "growth" 8 -> 15 -> 31 was really 2 -> 5 -> 6 windows with
            // per-sample refiring on top).
            if (!this.stripLatched) {
                this.stripLatched = true;
                this.incident('waiting-strip-stuck', {
                    samples: this.samplesStripLingering,
                    groupState: group?.State ?? null,
                    consecutiveWaiting: this.samplesWaiting
                });
            }
        } else {
            this.stripLatched = false;
        }
        if (group && !inGroup) {
            this.incident('membership-lost', { groupState: group.State });
        }

        // Tabs lockstep check: all tabs of one session must track together.
        if (this.isTabs && video) {
            for (let i = 1; i < this.pages.length; i++) {
                const other = await videoPosition(this.pages[i]).catch(() => null);
                if (other && Math.abs(other.time - video.time) > 5) {
                    this.incident('tab-drift', { tabA: video.time, tabB: other.time, diffS: Math.abs(other.time - video.time) });
                }
            }
        }
    }

    // Tab-leadership sampling: exactly one tab (the leader) may run the
    // session's SyncPlay playback; follower tabs show the other-tab banner.
    async sampleTabs() {
        const states = [];
        for (let i = 0; i < this.pages.length; i++) {
            const p = this.pages[i];
            if (!p || p.isClosed()) { states.push({ i, closed: true }); continue; }
            const video = await videoPosition(p).catch(() => null);
            const follower = await otherTabBanner(p).isVisible().catch(() => false);
            states.push({ i, video, follower });
        }

        const openStates = states.filter(s => !s.closed);
        if (openStates.length === 0) {
            this.incident('all-pages-closed', {});
            return;
        }

        const playing = states.filter(s => s.video);
        const state = await groupState(this.pages[openStates[0].i]).catch(e => ({ error: String(e?.message || e).slice(0, 200) }));
        const group = state.groups?.find?.(g => g.GroupName === GROUP) || null;
        const inGroup = group?.IsMember === true;
        const groupPlaying = group?.State === 'Playing';

        // Leadership invariants: a follower must never play, and two tabs
        // must never both run playback.
        for (const s of playing) {
            if (s.follower) this.incident('follower-playing', { tab: s.i, time: s.video.time });
        }
        for (let a = 0; a < playing.length; a++) {
            for (let b = a + 1; b < playing.length; b++) {
                const diffS = Math.abs(playing[a].video.time - playing[b].video.time);
                if (diffS > 5) {
                    this.incident('tab-drift', { tabA: playing[a].i, tabB: playing[b].i, diffS });
                }
            }
        }

        const saved = await this.checkResume(this.pages[openStates[0].i], group, playing[0]?.video?.time ?? null).catch(() => null);

        const leaderIdx = playing.length ? playing[0].i : -1;
        if (leaderIdx !== -1 && this.lastLeaderIdx !== -1 && leaderIdx !== this.lastLeaderIdx) {
            event('beat', this.actor, { act: 'leader-change', from: this.lastLeaderIdx, to: leaderIdx });
        }
        if (leaderIdx !== -1) this.lastLeaderIdx = leaderIdx;

        // Stuck: the group plays but no tab of this session has a player
        // (e.g. a takeover that never completed).
        if (groupPlaying && playing.length === 0) {
            this.samplesSinceVideo++;
            if (this.samplesSinceVideo >= 4) {
                this.incident('takeover-stuck', { groupState: group?.State, since: this.samplesSinceVideo });
                this.needsReplay = true;
            }
        } else if (groupPlaying && playing[0]?.video?.paused) {
            this.samplesSinceVideo++;
            if (this.samplesSinceVideo >= 4) {
                this.incident('stuck-playback', { groupState: group?.State, video: 'paused' });
            }
        } else {
            this.samplesSinceVideo = 0;
        }

        event('obs', this.actor, {
            act: 'sample-tabs',
            leaderTab: leaderIdx,
            playingTabs: playing.map(s => s.i),
            followers: states.filter(s => s.follower).length,
            groupState: group?.State ?? null,
            groupPlaying,
            inGroup,
            members: group?.Participants?.length ?? null,
            leaderPosS: playing[0]?.video?.time ?? null,
            leaderPaused: playing[0]?.video?.paused ?? null,
            groupPosS: group?.CurrentPositionTicks ? group.CurrentPositionTicks / 10_000_000 : null,
            savedPosS: saved?.posS ?? null
        });

        if (group && !inGroup) {
            this.incident('membership-lost', { groupState: group.State });
        }
    }

    async incident(act, extra = {}) {
        this.incidentCount++;
        event('incident', this.actor, { act, ...extra });
        await shot(this.actor, this.pages[0], act);
    }

    // Occasional real user interactions: pause/unpause, a fake stall
    // (drives the real buffering pipeline), or browse away and come back.
    async interact() {
        const page = this.pages[0];
        const playerUp = await hasVideo(page);
        let roll = Math.random();
        if (!playerUp && roll < 0.55) roll = 0.75; // skip player-only actions
        this.actionCount++;
        try {
            if (roll < 0.30) {
                event('action', this.actor, { act: 'osd-pause' });
                await osdTogglePause(page);
                await page.waitForTimeout(S(rand(2, 6)));
                await osdTogglePause(page);
                event('action', this.actor, { act: 'osd-unpause' });
            } else if (roll < 0.55) {
                event('action', this.actor, { act: 'stall-begin' });
                await simulateStall(page, true);
                await page.waitForTimeout(S(rand(5, 15)));
                await simulateStall(page, false);
                event('action', this.actor, { act: 'stall-end' });
            } else if (roll < 0.70 && !this.isTabs) {
                // browse away from the player, come back later (real
                // "close the player while in a group" behavior)
                event('action', this.actor, { act: 'browse-away' });
                await page.goto(`${this.base}/web/#/home`);
                await page.waitForTimeout(S(rand(30, 90)));
                event('action', this.actor, { act: 'browse-back-replay' });
                if (await hasVideo(page)) return; // group playback auto-resumed
                try {
                    await playMovie(page, pickMovie(), "group", this.base);
                } catch (e) {
                    // TABSDET lesson: joining a playing group auto-opens the
                    // full-screen player DURING playMovie's card wait - the
                    // cards exist but are hidden behind the player, which
                    // looks exactly like a broken interact. A video element
                    // appearing means it actually worked.
                    if (await hasVideo(page)) {
                        event('beat', this.actor, { act: 'replay-raced-player' });
                        return;
                    }
                    throw e;
                }
            } else if (this.isTabs && roll < 0.90) {
                // tab churn: close a secondary tab, or sometimes the LEADER
                // tab (exercises the Web Lock handover to a waiting tab)
                const leaderVictim = Math.random() < 0.4;
                const victim = leaderVictim ? 0 : rand(1, this.pages.length);
                event('action', this.actor, { act: 'tab-close', tab: victim, leader: leaderVictim });
                await this.pages[victim].close();
                const fresh = await this.newPage();
                await fresh.goto(this.base);
                await fresh.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
                this.pages[victim] = fresh;
                event('action', this.actor, { act: 'tab-open', tab: victim });
            }
        } catch (e) {
            event('incident', this.actor, { act: 'interact-failed', error: String(e?.message || e).slice(0, 200) });
        }
    }

    // If the primary page died or playback is gone, rebuild the session.
    async recover() {
        try {
            if (this.isTabs) {
                const open = this.pages.filter(p => p && !p.isClosed());
                if (open.length === TABS_N) {
                    // Replay must go to the LEADER tab: a follower cannot
                    // start group playback (takeover sheet instead).
                    let leader = null;
                    for (const p of open) {
                        if (await banner(p).isVisible().catch(() => false)) { leader = p; break; }
                    }
                    if (leader && await hasVideo(leader)) return;
                    if (leader) {
                        await dismissDialogs(leader);
                        await playMovie(leader, pickMovie(), 'group', this.base).catch(async (e) => {
                            if (await hasVideo(leader)) {
                                event('beat', this.actor, { act: 'replay-raced-player' });
                                return;
                            }
                            event('incident', this.actor, { act: 'replay-failed', error: String(e?.message || e).slice(0, 150) });
                        });
                        return;
                    }
                    // No leader banner at all: fall through to rebuild.
                }
            } else if (this.pages[0] && !this.pages[0].isClosed()) {
                if (await hasVideo(this.pages[0])) return;
                // page alive but no player: replay (browse-away case, queue reset)
                await dismissDialogs(this.pages[0]);
                await playMovie(this.pages[0], pickMovie(), 'group', this.base).catch(async (e) => {
                    if (await hasVideo(this.pages[0])) {
                        event('beat', this.actor, { act: 'replay-raced-player' });
                        return;
                    }
                    event('incident', this.actor, { act: 'replay-failed', error: String(e?.message || e).slice(0, 150) });
                });
                return;
            }
            event('incident', this.actor, { act: 'page-dead-rebuilding' });
            for (const p of this.pages) { if (!p.isClosed()) await p.close().catch(() => {}); }
            this.pages = [];
            const page = await this.newPage();
            await bringIntoGroup(page, this.actor, this.password, this.base);
            this.pages.push(page);
            if (this.isTabs) {
                for (let i = 1; i < TABS_N; i++) {
                    const p = await this.newPage();
                    await p.goto(this.base);
                    await p.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
                    this.pages.push(p);
                }
            }
            this.samplesSinceVideo = 0;
        } catch (e) {
            event('incident', this.actor, { act: 'recovery-failed', error: String(e?.message || e).slice(0, 200) });
        }
    }

    async run() {
        while (!shouldStop()) {
            await new Promise(r => setTimeout(r, S(rand(12, 22))));
            try {
                await this.sample();
            } catch (e) {
                event('incident', this.actor, { act: 'sample-failed', error: String(e?.message || e).slice(0, 200) });
                await this.recover();
            }
            if (this.needsReplay) {
                this.needsReplay = false;
                await this.recover();
            }
            if (Math.random() < 0.10) await this.interact();
        }
        event('beat', this.actor, { act: 'observer-end', actions: this.actionCount, incidents: this.incidentCount });
    }
}

async function main() {
    const browser = await chromium.launch({
        args: ['--autoplay-policy=no-user-gesture-required']
    });
    event('beat', 'orchestrator', {
        act: 'observer-campaign-start', users: USERS, tabsUser: TABS_USER,
        tabs: TABS_N, movie: MOVIE, base: BASE.startsWith('http://localhost') ? BASE : 'remote',
        durationSec: DURATION / 1000
    });

    // The slow friend runs its WHOLE client through the rate-limit proxy
    // (TCP-paced; CDP throttling does not reach media range requests).
    // Unthrottled while joining; the slow/recovery cycle starts below.
    let slowProxy = null;
    let slowUser = null;
    if (THROTTLE_USER && USERS.includes(THROTTLE_USER)) {
        slowProxy = await startRateLimitProxy({ upstream: BASE, bytesPerSec: Infinity });
        slowUser = THROTTLE_USER;
        event('beat', 'orchestrator', { act: 'slow-proxy-up', url: slowProxy.baseUrl, rate: THROTTLE_RATE });
    }

    const observers = [];
    for (const u of USERS) {
        const username = creds[`${CAMPAIGN}-${u}`] ? `${CAMPAIGN}-${u}` : u;
        const base = (u === slowUser && slowProxy) ? slowProxy.baseUrl : BASE;
        const obs = new WebObserver(browser, username, creds[`${CAMPAIGN}-${u}`] || creds[username] || 'chaospass', false, base);
        await obs.start().catch(e => event('incident', username, { act: 'start-failed', error: String(e?.message || e).slice(0, 200) }));
        observers.push(obs);
    }
    if (TABS_USER) {
        const username = creds[`${CAMPAIGN}-${TABS_USER}`] ? `${CAMPAIGN}-${TABS_USER}` : TABS_USER;
        const obs = new WebObserver(browser, username, creds[`${CAMPAIGN}-${TABS_USER}`] || creds[username] || 'chaospass', true);
        await obs.start().catch(e => event('incident', username, { act: 'start-failed', error: String(e?.message || e).slice(0, 200) }));
        observers.push(obs);
    }

    // Slow/recovery cycle: starve the slow friend's data path, then briefly
    // reopen it - each cycle should show up as a waiting-strip episode for
    // the other members, then a recovery.
    let slowCycleTimer = null;
    if (slowProxy) {
        const slowUsername = creds[`${CAMPAIGN}-${slowUser}`] ? `${CAMPAIGN}-${slowUser}` : slowUser;
        slowProxy.setRate(THROTTLE_RATE);
        event('action', slowUsername, { act: 'throttled', rateBps: THROTTLE_RATE });
        slowCycleTimer = setInterval(async () => {
            slowProxy.setRate(Infinity);
            event('action', slowUsername, { act: 'throttle-recovery-window' });
            setTimeout(() => {
                slowProxy.setRate(THROTTLE_RATE);
                event('action', slowUsername, { act: 'throttled', rateBps: THROTTLE_RATE });
            }, 30_000);
        }, THROTTLE_CYCLE * 1000);
    }

    await Promise.all(observers.map(o => o.run()));
    if (slowCycleTimer) clearInterval(slowCycleTimer);
    if (slowProxy) await slowProxy.close().catch(() => {});
    await browser.close();
    event('beat', 'orchestrator', { act: 'observer-campaign-end' });
    console.log('web observer done');
}

process.on('SIGTERM', () => { event('beat', 'orchestrator', { act: 'sigterm' }); process.exit(0); });
process.on('SIGINT', () => { event('beat', 'orchestrator', { act: 'sigint' }); process.exit(0); });

main().catch(e => { event('incident', 'orchestrator', { act: 'fatal', error: String(e?.message || e).slice(0, 300) }); process.exit(1); });
