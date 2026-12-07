// SyncPlay test client: one Client = one (user, deviceId) pair, i.e. one
// session, with a websocket attached — mirrors how the web client presents
// itself to the server. Generic auth/REST helpers live in lib/api.mjs.

import WebSocket from 'ws';
import { api, log, getBase, cachedToken, rememberToken } from '../../../lib/api.mjs';

export class Client {
    constructor(name, username, password, deviceId) {
        this.name = name;
        this.username = username;
        this.password = password;
        this.deviceId = deviceId;
        this.token = null;
        this.sessionId = null;
        this.ws = null;
        this.messages = [];      // all SyncPlay ws messages
        this.commands = [];      // SyncPlayCommand messages
        this.groupUpdates = [];  // SyncPlayGroupUpdate messages
        this._waiters = [];
    }

    async auth() {
        const cacheKey = `${this.username}|${this.deviceId}`;
        if (cachedToken(cacheKey)) {
            this.token = cachedToken(cacheKey);
            const res = await this.call('/Sessions');
            const mine = (res.data || []).find(s => s.DeviceId === this.deviceId);
            this.sessionId = mine?.Id ?? null;
            log(`${this.name}: reused token, session=${this.sessionId}`);
            return this;
        }

        const res = await api('/Users/AuthenticateByName', {
            method: 'POST', deviceId: this.deviceId,
            body: { Username: this.username, Pw: this.password }
        });
        if (res.status !== 200) throw new Error(`${this.name}: auth failed ${res.status} ${JSON.stringify(res.data)}`);
        this.token = res.data.AccessToken;
        this.sessionId = res.data.SessionInfo?.Id ?? null;
        rememberToken(cacheKey, this.token);
        log(`${this.name}: authenticated, session=${this.sessionId}`);
        return this;
    }

    openSocket() {
        return new Promise((resolve, reject) => {
            this.ws = new WebSocket(`${getBase().replace('http', 'ws')}/socket?ApiKey=${this.token}`, {
                headers: {
                    'Authorization': `MediaBrowser Token="${this.token}", Client="SyncPlayTest", Device="test-device", DeviceId="${this.deviceId}", Version="1.0.0"`
                }
            });
            this.ws.on('open', () => { log(`${this.name}: websocket open`); resolve(); });
            this.ws.on('message', (raw) => {
                const msg = JSON.parse(raw.toString());
                this.messages.push(msg);
                // Mirror the stock web client: the server probes with
                // ForceKeepAlive and closes the socket if we don't answer.
                if (msg.MessageType === 'ForceKeepAlive') {
                    this.ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
                }
                if (msg.MessageType === 'SyncPlayCommand') {
                    this.commands.push(msg.Data);
                    log(`${this.name}: <- command ${msg.Data.Command} at ${msg.Data.When}`);
                } else if (msg.MessageType === 'SyncPlayGroupUpdate') {
                    this.groupUpdates.push(msg.Data);
                    log(`${this.name}: <- update ${msg.Data.Type}${msg.Data.Data?.State ? ` (${msg.Data.Data.State}/${msg.Data.Data.Reason})` : ''}`);
                }
                this._waiters.forEach(w => {
                    if (w.match(msg)) { w.resolve(msg); }
                });
            });
            this.ws.on('error', reject);
            this.ws.on('close', () => log(`${this.name}: websocket closed`));
        });
    }

    closeSocket() {
        return new Promise((resolve) => {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return resolve();
            this.ws.on('close', () => resolve());
            this.ws.close();
        });
    }

    // Abruptly destroy the socket without a close handshake, like a crashed
    // tab or a proxy dropping the connection.
    killSocket() {
        if (this.ws) this.ws.terminate();
    }

    // Wait for a ws message matching a predicate. Checks the backlog first.
    wait(match, timeoutMs = 10000, label = 'message') {
        const backlog = this.messages.find(match);
        if (backlog) return Promise.resolve(backlog);
        return new Promise((resolve, reject) => {
            const w = { match, resolve: (m) => { clearTimeout(timer); resolve(m); } };
            const timer = setTimeout(() => {
                this._waiters.splice(this._waiters.indexOf(w), 1);
                reject(new Error(`${this.name}: timed out waiting for ${label}`));
            }, timeoutMs);
            this._waiters.push(w);
        });
    }

    // REST helpers
    call(path, method = 'GET', body) {
        return api(path, { method, token: this.token, deviceId: this.deviceId, body });
    }

    createGroup(groupName) { return this.call('/SyncPlay/New', 'POST', { GroupName: groupName }); }
    listGroups() { return this.call('/SyncPlay/List'); }
    joinGroup(groupId) { return this.call('/SyncPlay/Join', 'POST', { GroupId: groupId }); }
    leaveGroup() { return this.call('/SyncPlay/Leave', 'POST', {}); }
    setNewQueue(itemIds, positionTicks = 0) {
        return this.call('/SyncPlay/SetNewQueue', 'POST', {
            PlayingQueue: itemIds, PlayingItemPosition: 0, StartPositionTicks: positionTicks
        });
    }
    ready(playlistItemId, positionTicks = 0, isPlaying = false) {
        return this.call('/SyncPlay/Ready', 'POST', {
            When: new Date().toISOString(), PositionTicks: positionTicks,
            IsPlaying: isPlaying, PlaylistItemId: playlistItemId
        });
    }
    buffer(playlistItemId, positionTicks = 0, isPlaying = false) {
        return this.call('/SyncPlay/Buffering', 'POST', {
            When: new Date().toISOString(), PositionTicks: positionTicks,
            IsPlaying: isPlaying, PlaylistItemId: playlistItemId
        });
    }
    pause() { return this.call('/SyncPlay/Pause', 'POST', {}); }
    unpause() { return this.call('/SyncPlay/Unpause', 'POST', {}); }
    seek(ticks) { return this.call('/SyncPlay/Seek', 'POST', { PositionTicks: ticks }); }
    ping(ms) { return this.call('/SyncPlay/Ping', 'POST', { Ping: ms }); }
    setIgnoreWait(syncWait) { return this.call('/SyncPlay/SetIgnoreWait', 'POST', { SyncWait: syncWait }); }

    currentSessions() { return this.call('/Sessions'); }
}
