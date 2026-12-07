// Subtitle feature helpers shared by the api specs: a websocket collector
// (for the push-notification inventory) and a guarded library-options flip
// (subtitle upload/download targets are unwritable on this server unless
// SaveSubtitlesWithMedia is false, so specs flip it, run, and restore).
//
// The websocket collector mirrors the web client's socket auth (ApiKey query
// param + MediaBrowser Authorization header) and records every server->client
// message, ForceKeepAlive included (answered with KeepAlive like the web).

import WebSocket from 'ws';
import { api, getBase } from '../../../lib/api.mjs';

export function openSubtitleSocket(token, deviceId) {
    const messages = [];
    const ws = new WebSocket(`${getBase()}/socket?ApiKey=${token}`.replace('http', 'ws'), {
        headers: {
            'Authorization': `MediaBrowser Token="${token}", Client="QASubtitles", Device="test-device", DeviceId="${deviceId}", Version="1.0.0"`
        }
    });
    const opened = new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
    });
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        messages.push({ t: Date.now(), type: msg.MessageType, data: msg.Data });
        if (msg.MessageType === 'ForceKeepAlive') {
            ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        }
    });
    return opened.then(() => ({ ws, messages }));
}

// Messages that legitimately arrive on any session socket without the server
// making any subtitle-specific statement (keepalive, unrelated broadcasts).
// Anything outside this set in a subtitle-op window is worth seeing in a run
// log; the specs assert on the subtitle-relevant subset themselves.
export const AMBIENT_MESSAGE_TYPES = [
    'ForceKeepAlive',
    'KeepAlive',
    'Sessions',
    'ActivityLogEntry',
    'ScheduledTasksInfo',
    'ScheduledTaskEnded',
    'RefreshProgress',
    'UserDataChanged',
    'Playstate',
    'Play',
    'GeneralCommand',
    'LibraryChanged' // batched ~30 min (LibraryUpdateDuration) - never timely
];

// The Movies library on this server keeps SaveSubtitlesWithMedia=true (the
// v12.4 default, LibraryOptions.cs:30), so subtitle save goes to the media
// folder - which is a read-only mount in the QA container. Flipping the flag
// sends saves to the writable internal metadata path instead. ALWAYS restore.
export async function flipSubtitleSaveFlag(H) {
    const vf = await api('/Library/VirtualFolders', H);
    const movies = vf.data.find(v => v.Name === 'Movies');
    const orig = movies.LibraryOptions;
    const res = await api('/Library/VirtualFolders/LibraryOptions', {
        method: 'POST', ...H,
        body: { Id: movies.ItemId, LibraryOptions: { ...orig, SaveSubtitlesWithMedia: false } }
    });
    if (res.status !== 204) throw new Error(`save-flag flip returned ${res.status}`);
    return { id: movies.ItemId, orig };
}

export async function restoreSubtitleSaveFlag(H, capture) {
    const res = await api('/Library/VirtualFolders/LibraryOptions', {
        method: 'POST', ...H,
        body: { Id: capture.id, LibraryOptions: capture.orig }
    });
    if (res.status !== 204) throw new Error(`save-flag restore returned ${res.status}`);
}

// The item-level subtitle "list" surface: there is no dedicated list endpoint,
// clients read MediaStreams off the item detail.
export async function subtitleStreams(H, userId, itemId) {
    const det = await api(`/Users/${userId}/Items/${itemId}`, H);
    return (det.data.MediaStreams || []).filter(s => s.Type === 'Subtitle');
}

// Poll until the predicate over the subtitle stream list passes (or timeout).
export async function pollStreams(H, userId, itemId, predicate, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const streams = await subtitleStreams(H, userId, itemId);
        if (predicate(streams)) return streams;
        if (Date.now() > deadline) return streams;
        await new Promise(r => setTimeout(r, 500));
    }
}
