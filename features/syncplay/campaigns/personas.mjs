// Chaos campaign: long-running fail-soft stress clients for SyncPlay.
//
// Each actor is a synthetic session (REST + websocket, exactly what the server
// sees from a web client) running a "persona" — a behavior script that keeps
// doing deliberately hostile things: seek storms, pause bursts, join/leave
// flapping, session death + late rejoin, many-tabs-one-login.
//
// Design: fail-soft. Every action and every observation is appended to a
// JSONL event log; errors are logged as incidents and the campaign CONTINUES.
// The only fatal conditions are handled by the orchestrator (run-campaign.sh):
// server /health down for minutes, or every client stuck out of the group.
//
// Usage:
//   node chaos.mjs --campaign A --out <dir> --duration <secs> \
//                  --base http://localhost:8096 --group "Chaos A" \
//                  --creds <file.json> --movie <movieId> \
//                  --actors g1:gremlin,g2:gremlin,f1:flapper,z1:zombie,t1:tabs,l1:lurker
//
// creds file: { "A-g1": "password", ... } — created by run-campaign.sh
// (dedicated chaos users, NOT admin/bob, so campaigns don't interfere with
// real-client tests or each other's sessions).

import fs from 'node:fs';
import path from 'node:path';
import { Client } from '../lib/client.mjs';
import { setBase, log, sleep } from '../../../lib/api.mjs';

// ------------------------------------------------------------------ args

function arg(flag, def) {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : def;
}

const CAMPAIGN = arg('--campaign', 'chaos');
const OUT = arg('--out', `campaigns/${CAMPAIGN}`);
const DURATION = parseInt(arg('--duration', '3600'), 10) * 1000;
const BASE = arg('--base', 'http://localhost:8096');
const GROUP_NAME = arg('--group', `${CAMPAIGN} group`);
const CREDS_FILE = arg('--creds', null);
const MOVIE = arg('--movie', null);
const ACTORS = (arg('--actors', 'g1:gremlin') || '').split(',').map(s => {
    const [name, persona] = s.split(':');
    return { name, persona };
});

setBase(BASE);
fs.mkdirSync(OUT, { recursive: true });
const EVENTS = path.join(OUT, 'events.jsonl');

// ------------------------------------------------------------------ log

function event(kind, actor, persona, detail) {
    const rec = { ts: new Date().toISOString(), campaign: CAMPAIGN, actor, persona, kind, detail };
    fs.appendFileSync(EVENTS, JSON.stringify(rec) + '\n');
    if (kind === 'incident' || kind === 'beat') {
        log(`[${kind}] ${actor}: ${JSON.stringify(detail).slice(0, 300)}`);
    }
}

// ------------------------------------------------------------------ helpers

const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const S = (s) => s * 1000;

// One actor = one persona. Wraps a lib Client and adds campaign behaviors:
// recovery (reopen socket + rejoin group), action logging, group sampling.
class Actor {
    constructor({ name, persona, username, password }) {
        this.name = name;
        this.persona = persona;
        this.username = username;
        this.password = password;
        this.deviceId = `chaos-${CAMPAIGN}-${name}`;
        this.client = new Client(name, username, password, this.deviceId);
        this.groupId = null;
        this.playlistItemId = null;
        this.stopped = false;
        this.actionCount = 0;
        this.incidentCount = 0;

        // Track group broadcasts for invariants.
        this.clientMessages = this.client.messages;
    }

    // Log in, open socket, join the campaign group (create it if we're first).
    async start(movieId) {
        await this.client.auth();
        await this.client.openSocket();
        const groups = (await this.client.listGroups()).data || [];
        let group = groups.find(g => g.GroupName === GROUP_NAME);
        if (!group) {
            const res = await this.client.createGroup(GROUP_NAME);
            if (res.status === 200) {
                this.groupId = res.data.GroupId;
                event('action', this.name, this.persona, { act: 'create-group', group: GROUP_NAME });
            } else {
                // Someone else created it concurrently; find it.
                const again = ((await this.client.listGroups()).data || []).find(g => g.GroupName === GROUP_NAME);
                this.groupId = again?.GroupId ?? null;
            }
        } else {
            this.groupId = group.GroupId;
        }
        if (this.groupId && !group?.IsMember) {
            const res = await this.client.joinGroup(this.groupId);
            event('action', this.name, this.persona, { act: 'join', status: res.status });
        }
        event('obs', this.name, this.persona, { act: 'started', group: this.groupId });

        // Track PlayQueue updates so buffer/ready carry a valid playlist item.
        this.client.ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.MessageType === 'SyncPlayGroupUpdate' && msg.Data.Type === 'PlayQueue') {
                const pl = msg.Data.Data?.Playlist;
                if (pl?.length) this.playlistItemId = pl[msg.Data.Data.PlayingItemIndex].PlaylistItemId;
            }
            if (msg.MessageType === 'SyncPlayGroupUpdate' && msg.Data.Type === 'GroupLost') {
                event('incident', this.name, this.persona, { act: 'GroupLost' });
                this.incidentCount++;
            }
        });
        return this;
    }

    // Every action goes through here: log it, catch failures as incidents.
    async act(detail, fn) {
        try {
            const res = await fn();
            this.actionCount++;
            event('action', this.name, this.persona, { ...detail, ...(res?.status !== undefined ? { status: res.status } : {}) });
            return res;
        } catch (e) {
            this.incidentCount++;
            event('incident', this.name, this.persona, { ...detail, error: String(e?.message || e) });
            return null;
        }
    }

    // Recovery: if our socket died, reopen and rejoin the remembered group.
    async ensureConnected() {
        if (this.client.ws && this.client.ws.readyState === 1) return true;
        try {
            await this.client.auth();
            await this.client.openSocket();
            // Re-attach the PlayQueue/GroupLost trackers (new socket).
            this.client.ws.on('message', (raw) => {
                const msg = JSON.parse(raw.toString());
                if (msg.MessageType === 'SyncPlayGroupUpdate' && msg.Data.Type === 'PlayQueue') {
                    const pl = msg.Data.Data?.Playlist;
                    if (pl?.length) this.playlistItemId = pl[msg.Data.Data.PlayingItemIndex].PlaylistItemId;
                }
                if (msg.MessageType === 'SyncPlayGroupUpdate' && msg.Data.Type === 'GroupLost') {
                    event('incident', this.name, this.persona, { act: 'GroupLost' });
                    this.incidentCount++;
                }
            });
            if (this.groupId) {
                const groups = ((await this.client.listGroups()).data || []).find(g => g.GroupId === this.groupId);
                if (groups && !groups.IsMember) {
                    await this.client.joinGroup(this.groupId);
                    event('action', this.name, this.persona, { act: 'rejoin-after-reconnect' });
                }
            }
            return true;
        } catch (e) {
            event('incident', this.name, this.persona, { act: 'reconnect-failed', error: String(e?.message || e) });
            this.incidentCount++;
            return false;
        }
    }

    // Periodic group observation: state, position, member count.
    async sample() {
        try {
            const groups = (await this.client.listGroups()).data || [];
            const g = groups.find(x => x.GroupId === this.groupId);
            if (!g) {
                event('incident', this.name, this.persona, { act: 'group-vanished' });
                this.incidentCount++;
                return;
            }
            event('obs', this.name, this.persona, {
                act: 'sample',
                state: g.State ?? null,
                positionS: g.CurrentPositionTicks ? g.CurrentPositionTicks / 10_000_000 : null,
                playingItem: g.PlayingItemName ?? null,
                members: g.Participants?.length ?? g.Members?.length ?? null,
                isMember: g.IsMember
            });
        } catch (e) {
            event('incident', this.name, this.persona, { act: 'sample-failed', error: String(e?.message || e) });
            this.incidentCount++;
        }
    }

    stop() {
        this.stopped = true;
    }
}

// ------------------------------------------------------------------ personas

// gremlin: seeks all over, pause bursts, fake buffering, occasional queue resets.
async function gremlin(actor, shouldStop) {
    while (!shouldStop()) {
        await actor.ensureConnected();
        const roll = Math.random();
        if (roll < 0.30) {
            const secs = rand(30, 1500); // jump anywhere in the first 25 minutes
            await actor.act({ act: 'seek', secs }, () => actor.client.seek(secs * 10_000_000));
        } else if (roll < 0.50) {
            await actor.act({ act: 'pause' }, () => actor.client.pause());
            await sleep(S(rand(1, 4)));
            if (Math.random() < 0.8) {
                await actor.act({ act: 'unpause' }, () => actor.client.unpause());
            }
        } else if (roll < 0.62) {
            // burst: rapid pause/unpause toggling
            for (let i = 0; i < rand(2, 5); i++) {
                await actor.act({ act: 'burst-pause' }, () => actor.client.pause());
                await sleep(S(rand(0.2, 0.8)));
                await actor.act({ act: 'burst-unpause' }, () => actor.client.unpause());
                await sleep(S(rand(0.2, 0.8)));
            }
        } else if (roll < 0.72 && actor.playlistItemId) {
            // fake buffering stall -> group Waiting -> catch up
            await actor.act({ act: 'buffer' }, () =>
                actor.client.buffer(actor.playlistItemId, rand(0, 600) * 10_000_000, true));
            await sleep(S(rand(2, 6)));
            await actor.act({ act: 'ready-after-buffer' }, () =>
                actor.client.ready(actor.playlistItemId, rand(0, 600) * 10_000_000, true));
        } else if (roll < 0.78 && MOVIE) {
            // queue reset: changes what EVERYONE watches
            await actor.act({ act: 'set-queue' }, () => actor.client.setNewQueue([MOVIE]));
        } else if (roll < 0.85) {
            await actor.act({ act: 'ping' }, () => actor.client.ping(rand(20, 200)));
        } else {
            await actor.sample();
        }
        await sleep(S(rand(8, 25)));
    }
}

// flapper: joins and leaves in a loop, sometimes dropping the socket instead.
async function flapper(actor, shouldStop) {
    while (!shouldStop()) {
        await actor.ensureConnected();
        if (Math.random() < 0.25) {
            await actor.act({ act: 'socket-drop' }, async () => { actor.client.killSocket(); });
        } else {
            await actor.act({ act: 'leave' }, () => actor.client.leaveGroup());
        }
        await sleep(S(rand(2, 6)));
        if (actor.groupId) {
            const groups = ((await actor.client.listGroups()).data || []).find(g => g.GroupId === actor.groupId);
            if (!groups) {
                // group died (last member left) — recreate it
                const res = await actor.act({ act: 'recreate-group' }, () => actor.client.createGroup(GROUP_NAME));
                if (res?.status === 200) actor.groupId = res.data.GroupId;
            } else if (!groups.IsMember) {
                await actor.act({ act: 'rejoin' }, () => actor.client.joinGroup(actor.groupId));
            }
        }
        await sleep(S(rand(15, 40)));
    }
}

// zombie: dies completely (socket + session), comes back minutes later and rejoins.
async function zombie(actor, shouldStop) {
    while (!shouldStop()) {
        await actor.ensureConnected();
        await actor.sample();
        await sleep(S(rand(20, 45)));
        // die: kill socket. The server ends the session and drops membership.
        event('action', actor.name, actor.persona, { act: 'zombie-die' });
        actor.client.killSocket();
        // stay dead for a while (session churn: page closed, user comes back later)
        await sleep(S(rand(90, 300)));
        // come back: token reuse (like localStorage), new socket, rejoin.
        await actor.act({ act: 'zombie-resurrect' }, async () => {
            await actor.client.openSocket();
        });
        actor.client.ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.MessageType === 'SyncPlayGroupUpdate' && msg.Data.Type === 'GroupLost') {
                event('incident', actor.name, actor.persona, { act: 'GroupLost' });
                actor.incidentCount++;
            }
        });
        const groups = ((await actor.client.listGroups()).data || []).find(g => g.GroupName === GROUP_NAME);
        if (groups) {
            actor.groupId = groups.GroupId;
            if (!groups.IsMember) {
                await actor.act({ act: 'zombie-rejoin' }, () => actor.client.joinGroup(actor.groupId));
            }
        } else {
            const res = await actor.act({ act: 'zombie-recreate-group' }, () => actor.client.createGroup(GROUP_NAME));
            if (res?.status === 200) actor.groupId = res.data.GroupId;
        }
        await sleep(S(rand(30, 90)));
    }
}

// tabs: one user, one deviceId, N sockets = N tabs of the same browser. Tabs
// open and close; only the "active" tab sends commands. Exercises the
// session-splits/multi-socket paths server-side.
async function tabs(actor, shouldStop) {
    const TAB_COUNT = 3;
    const tabClients = [];
    // All tabs share the session (same user + deviceId => same session).
    for (let i = 0; i < TAB_COUNT; i++) {
        const c = new Client(`${actor.name}-tab${i}`, actor.username, actor.password, actor.deviceId);
        await c.auth();
        await c.openSocket();
        tabClients.push(c);
        event('action', actor.name, actor.persona, { act: 'tab-open', tab: i });
        await sleep(S(1));
    }
    let active = 0;
    while (!shouldStop()) {
        await sleep(S(rand(10, 30)));
        const roll = Math.random();
        if (roll < 0.35) {
            // active tab does a gremlin-lite action
            const c = tabClients[active];
            await actor.act({ act: 'tab-seek', tab: active }, () => c.seek(rand(30, 1500) * 10_000_000));
            await sleep(S(rand(2, 5)));
            await actor.act({ act: 'tab-unpause', tab: active }, () => c.unpause());
        } else if (roll < 0.60) {
            // close a random tab, open a fresh one later (tab churn)
            const victim = rand(0, TAB_COUNT);
            event('action', actor.name, actor.persona, { act: 'tab-close', tab: victim });
            tabClients[victim].killSocket();
            await sleep(S(rand(3, 10)));
            const c = new Client(`${actor.name}-tab${rand(0, 9999)}`, actor.username, actor.password, actor.deviceId);
            await c.auth();
            await c.openSocket();
            tabClients[victim] = c;
            event('action', actor.name, actor.persona, { act: 'tab-reopen', tab: victim });
        } else if (roll < 0.75) {
            // switch which tab is "focused" (the one issuing commands)
            active = rand(0, TAB_COUNT);
            event('action', actor.name, actor.persona, { act: 'tab-focus', tab: active });
        } else {
            await actor.sample();
        }
    }
}

// lurker: joins and just watches. Samples the group state like a quiet user.
async function lurker(actor, shouldStop) {
    while (!shouldStop()) {
        await actor.ensureConnected();
        await actor.sample();
        await actor.act({ act: 'ping' }, () => actor.client.ping(rand(10, 60)));
        await sleep(S(rand(20, 60)));
    }
}

// companion: a well-behaved watch-party member — occasional pause, small
// seeks, no queue resets or buffer storms; restarts the movie if the group
// goes idle (the campaign queue holds a single item). For happy-path soaks.
async function companion(actor, shouldStop) {
    while (!shouldStop()) {
        await actor.ensureConnected();
        const roll = Math.random();
        try {
            const g = (((await actor.client.listGroups()).data) || []).find(x => x.GroupId === actor.groupId);
            if (g?.State === 'Idle' && MOVIE) {
                // movie ended; friends replay it (exercises the
                // end-of-movie + no-auto-resume path deliberately)
                await actor.act({ act: 'restart-movie' }, () => actor.client.setNewQueue([MOVIE]));
                await sleep(S(2));
                await actor.act({ act: 'restart-unpause' }, () => actor.client.unpause());
            } else if (roll < 0.12) {
                // small seek around the current group position
                const pos = (g?.CurrentPositionTicks ?? 0) / 10_000_000;
                const target = Math.max(5, pos + rand(-30, 30));
                await actor.act({ act: 'small-seek', secs: Math.round(target) }, () => actor.client.seek(target * 10_000_000));
            } else if (roll < 0.22) {
                await actor.act({ act: 'pause' }, () => actor.client.pause());
                await sleep(S(rand(5, 20)));
                await actor.act({ act: 'unpause' }, () => actor.client.unpause());
            } else if (roll < 0.30) {
                await actor.act({ act: 'ping' }, () => actor.client.ping(rand(10, 60)));
            }
        } catch (e) {
            event('incident', actor.name, { act: 'companion-error', error: String(e?.message || e).slice(0, 120) });
        }
        await actor.sample();
        await sleep(S(rand(60, 180)));
    }
}

const PERSONAS = { gremlin, flapper, zombie, tabs, lurker, companion };

// ------------------------------------------------------------------ main

async function main() {
    const creds = CREDS_FILE ? JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8')) : {};
    log(`chaos campaign "${CAMPAIGN}": ${ACTORS.length} actors, ${DURATION / 1000}s, base ${BASE.replace(/\/\/[^/]*@/, '//***@')}`);
    event('beat', 'orchestrator', null, { act: 'campaign-start', actors: ACTORS.map(a => `${a.name}:${a.persona}`), durationSec: DURATION / 1000, base: BASE.startsWith('http://localhost') || BASE.startsWith('http://127.') ? BASE : 'remote', group: GROUP_NAME, movie: MOVIE });

    const started = Date.now();
    const shouldStop = () => Date.now() - started >= DURATION;

    const actors = [];
    for (const a of ACTORS) {
        const username = creds[`${CAMPAIGN}-${a.name}`] ? `${CAMPAIGN}-${a.name}` : a.name;
        const actor = new Actor({
            name: a.name,
            persona: a.persona,
            username,
            password: creds[`${CAMPAIGN}-${a.name}`] || creds[username] || 'chaospass'
        });
        try {
            await actor.start(MOVIE);
            actors.push(actor);
        } catch (e) {
            event('incident', a.name, a.persona, { act: 'start-failed', error: String(e?.message || e) });
        }
        await sleep(S(rand(1, 3)));
    }

    await Promise.all(actors.map(actor => {
        const persona = PERSONAS[actor.persona];
        if (!persona) {
            event('incident', actor.name, actor.persona, { act: 'unknown-persona' });
            return Promise.resolve();
        }
        return persona(actor, shouldStop).catch(e => {
            event('incident', actor.name, actor.persona, { act: 'persona-crashed', error: String(e?.message || e) });
        });
    }));

    // Final sample + clean close.
    for (const actor of actors) {
        try { await actor.sample(); await actor.client.closeSocket(); } catch { /* campaign over */ }
    }
    event('beat', 'orchestrator', null, {
        act: 'campaign-end',
        durationSec: Math.round((Date.now() - started) / 1000),
        perActor: Object.fromEntries(actors.map(a => [`${a.name}:${a.persona}`, { actions: a.actionCount, incidents: a.incidentCount }]))
    });
    log('chaos campaign done');
}

process.on('SIGTERM', () => { event('beat', 'orchestrator', null, { act: 'sigterm' }); process.exit(0); });
process.on('SIGINT', () => { event('beat', 'orchestrator', null, { act: 'sigint' }); process.exit(0); });

main().catch(e => { event('incident', 'orchestrator', null, { act: 'fatal', error: String(e?.message || e) }); process.exit(1); });
