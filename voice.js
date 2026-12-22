/**
 * Live announcements: one scorer talks, any number of score viewers listen.
 *   /voice?match=657555&role=talk&key=<32 hex>
 *   /voice?match=657555&role=listen
 * Audio frames (about 1.2 KB, ten a second) are passed on untouched, so this costs
 * bandwidth and almost no CPU.
 */

const WebSocket = require('ws');

const MAX_LISTENERS = Number(process.env.MAX_LISTENERS || 1000);
const rooms = new Map();
const wss = new WebSocket.Server({ noServer: true, maxPayload: 2048 });

const send = (ws, obj) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

function roomFor(id) {
    if (!rooms.has(id)) rooms.set(id, { talker: null, key: null, listeners: new Set(), timer: null });
    return rooms.get(id);
}
function tidy(id, room) {
    if (!room.talker && !room.listeners.size) rooms.delete(id);
}
// Grouped, so a crowd joining at once is one message to the scorer.
function reportCount(room) {
    if (room.timer) return;
    room.timer = setTimeout(() => {
        room.timer = null;
        if (room.talker) send(room.talker, { type: 'count', n: room.listeners.size });
    }, 500);
}

function talk(ws, id, room, key) {
    if (room.talker && room.key !== key) {
        send(ws, { type: 'busy' });
        return ws.close(4009, 'busy');
    }
    if (room.talker) room.talker.terminate();
    room.talker = ws;
    room.key = key;
    send(ws, { type: 'ready' });
    reportCount(room);
    room.listeners.forEach(l => send(l, { type: 'on' }));

    let allowance = 30, last = Date.now();
    ws.on('message', (data, isBinary) => {
        if (!isBinary || room.talker !== ws) return;
        const now = Date.now();
        allowance = Math.min(30, allowance + (now - last) * 0.015);
        last = now;
        if (allowance < 1) return;
        allowance--;
        room.listeners.forEach(l => {
            // A listener more than a few seconds behind skips ahead instead of piling up here.
            if (l.readyState === WebSocket.OPEN && l.bufferedAmount < 48 * 1024) l.send(data, { binary: true });
        });
    });
    ws.on('close', () => {
        if (room.talker !== ws) return;
        room.talker = null;
        room.listeners.forEach(l => send(l, { type: 'off' }));
        tidy(id, room);
    });
}

function listen(ws, id, room) {
    if (room.listeners.size >= MAX_LISTENERS) {
        send(ws, { type: 'full' });
        return ws.close(4013, 'full');
    }
    room.listeners.add(ws);
    send(ws, { type: room.talker ? 'on' : 'off' });
    reportCount(room);
    ws.on('close', () => {
        room.listeners.delete(ws);
        reportCount(room);
        tidy(id, room);
    });
}

wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});

    const q = new URL(req.url, 'http://x').searchParams;
    const id = q.get('match') || '', key = q.get('key') || '';
    if (!/^[\w-]{4,80}$/.test(id)) return ws.close(4000, 'bad match');
    if (q.get('role') === 'talk') {
        if (!/^[a-f0-9]{32}$/.test(key)) return ws.close(4000, 'bad key');
        return talk(ws, id, roomFor(id), key);
    }
    listen(ws, id, roomFor(id));
});

setInterval(() => {
    wss.clients.forEach(ws => {
        if (!ws.isAlive) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 15000).unref();

module.exports = { wss, isOn: id => !!(rooms.get(id) && rooms.get(id).talker) };
