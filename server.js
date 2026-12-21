#!/usr/bin/env node
'use strict';

/**
 * Nearby - Wi-Fi video sharing server
 * -----------------------------------
 * - Serves the static frontend from ./public
 * - Exposes /api/* (LAN info, rooms, TURN credentials)
 * - Runs the WebSocket signaling relay used for WebRTC pairing
 *
 * Everything runs on the local Wi-Fi network: media never touches this server,
 * it only relays the small signaling messages (SDP offers/answers + ICE candidates).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_ROOM_PEERS = 8;

/* ------------------------------------------------------------------ */
/* Room registry                                                       */
/* ------------------------------------------------------------------ */

/** @type {Map<string, {code:string, hostId:string|null, createdAt:number, peers:Map<string, any>}>} */
const rooms = new Map();

function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I ambiguity
  for (let attempt = 0; attempt < 50; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) code += alphabet[bytes[i] % alphabet.length];
    if (!rooms.has(code)) return code;
  }
  return 'R' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

function createRoom() {
  const code = generateRoomCode();
  const room = { code, hostId: null, createdAt: Date.now(), peers: new Map() };
  rooms.set(code, room);
  return room;
}

function publicPeer(peer) {
  return {
    id: peer.id,
    name: peer.name,
    joinedAt: peer.joinedAt,
    isHost: peer.isHost,
    sharing: peer.sharing,
  };
}

function roomState(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    peers: Array.from(room.peers.values()).map(publicPeer),
  };
}

function send(ws, message) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(message));
    } catch (_) {
      /* ignore */
    }
  }
}

function broadcast(room, message, exceptId) {
  for (const peer of room.peers.values()) {
    if (exceptId && peer.id === exceptId) continue;
    send(peer.ws, message);
  }
}

function broadcastRoomState(room) {
  broadcast(room, { type: 'room-state', room: roomState(room) });
}

function removePeer(room, peerId) {
  const peer = room.peers.get(peerId);
  if (!peer) return;
  room.peers.delete(peerId);
  if (peer.ws) peer.ws.roomCode = null;

  broadcast(room, { type: 'peer-left', id: peerId, name: peer.name });

  // Promote a new host when the host leaves and people are still around.
  if (room.hostId === peerId) {
    const next = room.peers.values().next().value;
    if (next) {
      room.hostId = next.id;
      next.isHost = true;
      broadcast(room, { type: 'host-changed', hostId: next.id, name: next.name });
    } else {
      room.hostId = null;
    }
  }

  if (room.peers.size === 0) {
    rooms.delete(room.code);
  } else {
    broadcastRoomState(room);
  }
}

/* ------------------------------------------------------------------ */
/* Optional TURN credentials (for strict networks / NAT traversal)     */
/* ------------------------------------------------------------------ */

async function turnCredentials() {
  const url = process.env.TURN_URL;
  if (!url) return null;
  const secret = process.env.TURN_SECRET;
  const ttl = parseInt(process.env.TURN_TTL, 10) || 86400;
  if (!secret) return { urls: url };

  // RFC 5766 / coturn "static-auth-secret" style time-limited credentials.
  const username = `${Math.floor(Date.now() / 1000) + ttl}:nearby`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { urls: url, username, credential };
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function getLanAddresses() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const isPrivate =
        /^10\./.test(info.address) ||
        /^192\.168\./.test(info.address) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(info.address) ||
        /^169\.254\./.test(info.address);
      result.push({ name, address: info.address, private: isPrivate });
    }
  }
  // Private LAN addresses first, and prefer Wi-Fi-ish interface names.
  const score = (a) => {
    let s = a.private ? 0 : 10;
    if (/wi-?fi|wlan|wireless/i.test(a.name)) s -= 2;
    if (/vEthernet|VirtualBox|VMware|Loopback|Docker|veth|br-|utun|tailscale/i.test(a.name)) s += 5;
    return s;
  };
  return result.sort((a, b) => score(a) - score(b));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    let done = false;
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 10000) {
        done = true;
        resolve({});
        req.destroy();
      }
    });
    req.on('end', () => {
      if (done) return;
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    res.writeHead(400);
    return res.end('Bad request');
  }
  const { pathname } = url;

  if (pathname === '/api/info' && req.method === 'GET') {
    const addresses = getLanAddresses();
    return sendJson(res, 200, {
      app: 'Nearby',
      port: PORT,
      addresses,
      turn: await turnCredentials(),
      rooms: rooms.size,
    });
  }

  if (pathname === '/api/rooms' && req.method === 'POST') {
    await readJsonBody(req); // drain body
    const room = createRoom();
    return sendJson(res, 201, { code: room.code, room: roomState(room) });
  }

  if (pathname === '/api/rooms' && req.method === 'GET') {
    return sendJson(res, 200, {
      rooms: Array.from(rooms.values()).map((r) => ({
        code: r.code,
        peers: r.peers.size,
        hasHost: !!r.hostId,
        createdAt: r.createdAt,
      })),
    });
  }

  if (pathname.startsWith('/api/')) {
    return sendJson(res, 404, { error: 'Unknown API endpoint' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    return res.end('Method not allowed');
  }

  // Invite deep links: /room/ABC123 (and /r/ABC123) are SPA routes -> serve the app.
  if (/^\/r(?:oom)?\/[A-Za-z0-9]{4,10}\/?$/.test(pathname)) {
    return serveStatic(req, res, '/index.html');
  }

  return serveStatic(req, res, pathname);
});

/* ------------------------------------------------------------------ */
/* WebSocket signaling                                                 */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.id = crypto.randomBytes(8).toString('hex');
  ws.roomCode = null;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (_) {
      return send(ws, { type: 'error', message: 'Invalid JSON' });
    }
    if (!msg || typeof msg.type !== 'string') return;
    handleSignal(ws, msg);
  });

  ws.on('close', () => {
    if (ws.roomCode && rooms.has(ws.roomCode)) {
      removePeer(rooms.get(ws.roomCode), ws.id);
    }
  });

  ws.on('error', () => {
    /* close handler cleans up */
  });

  send(ws, { type: 'hello', id: ws.id, port: PORT });
});

function sanitizeName(name) {
  const clean = String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 32);
  return clean || 'Guest';
}

function normalizeCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function handleSignal(ws, msg) {
  switch (msg.type) {
    case 'join': {
      const code = normalizeCode(msg.code);
      const name = sanitizeName(msg.name);
      const room = rooms.get(code);
      if (!room) {
        return send(ws, { type: 'join-error', code: 'ROOM_NOT_FOUND', message: 'That room code does not exist.' });
      }
      if (room.peers.size >= MAX_ROOM_PEERS) {
        return send(ws, { type: 'join-error', code: 'ROOM_FULL', message: 'That room is full.' });
      }
      // Leave a previous room if the socket was already in one.
      if (ws.roomCode && rooms.has(ws.roomCode)) removePeer(rooms.get(ws.roomCode), ws.id);

      const isHost = !room.hostId;
      const peer = {
        id: ws.id,
        ws,
        name,
        joinedAt: Date.now(),
        isHost,
        sharing: false,
      };
      room.peers.set(ws.id, peer);
      if (isHost) room.hostId = ws.id;
      ws.roomCode = code;

      send(ws, {
        type: 'joined',
        id: ws.id,
        room: roomState(room),
      });
      // Tell everyone (including the newcomer) about the updated roster.
      broadcastRoomState(room);
      // Let existing peers know a newcomer arrived so they can prepare a connection.
      broadcast(room, { type: 'peer-joined', peer: publicPeer(peer) }, ws.id);
      break;
    }

    case 'leave': {
      if (ws.roomCode && rooms.has(ws.roomCode)) removePeer(rooms.get(ws.roomCode), ws.id);
      ws.roomCode = null;
      break;
    }

    case 'signal': {
      // Relay WebRTC SDP / ICE messages to a specific peer in the same room.
      const room = ws.roomCode && rooms.get(ws.roomCode);
      if (!room) return;
      const target = room.peers.get(msg.to);
      if (!target) return;
      send(target.ws, {
        type: 'signal',
        from: ws.id,
        fromName: room.peers.get(ws.id)?.name || 'Guest',
        data: msg.data,
      });
      break;
    }

    case 'media-state': {
      const room = ws.roomCode && rooms.get(ws.roomCode);
      if (!room) return;
      const peer = room.peers.get(ws.id);
      if (!peer) return;
      peer.sharing = !!msg.sharing;
      peer.streamInfo = msg.streamInfo || null;
      broadcast(room, { type: 'media-state', id: ws.id, sharing: peer.sharing, streamInfo: peer.streamInfo });
      break;
    }

    case 'chat': {
      const room = ws.roomCode && rooms.get(ws.roomCode);
      if (!room) return;
      const peer = room.peers.get(ws.id);
      if (!peer) return;
      const text = String(msg.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 500);
      if (!text) return;
      broadcast(room, {
        type: 'chat',
        from: ws.id,
        fromName: peer.name,
        text,
        at: Date.now(),
      });
      break;
    }

    case 'ping':
      send(ws, { type: 'pong', t: msg.t || Date.now() });
      break;

    default:
      break;
  }
}

// Heartbeat: drop dead sockets so room rosters stay accurate.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {
      /* ignore */
    }
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */

let listening = false;

function listen(port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      listening = true;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function start(port = PORT) {
  try {
    await listen(port, HOST);
  } catch (err) {
    // Port already taken? Fall back to the next free port so `npm start`
    // always gives a working URL instead of crashing with a stack trace.
    if (!err || err.code !== 'EADDRINUSE') throw err;
    if (process.env.STRICT_PORT === '1') throw err;
    console.warn(`  Port ${port} is already in use — trying the next free port...`);
    await listen(0, HOST);
  }

  const actualPort = server.address().port;
  const addrs = getLanAddresses();
  console.log('');
  console.log('  Nearby  -  share video over Wi-Fi');
  console.log('  ----------------------------------');
  console.log(`  Local:    http://localhost:${actualPort}`);
  if (addrs.length) {
    addrs.forEach((a) => console.log(`  Network:  http://${a.address}:${actualPort}   (${a.name})`));
    console.log('');
    console.log('  Open the Network address on your phone (same Wi-Fi) and scan the QR code.');
  } else {
    console.log('  No LAN address found - connect this computer to Wi-Fi or Ethernet.');
  }
  console.log('');
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('\n  Failed to start Nearby: ' + (err && err.message ? err.message : err));
    if (err && err.code === 'EADDRINUSE') {
      console.error('  Another process is using this port. Start with a different one, e.g.:');
      console.error('    Windows:  $env:PORT=3001; npm start');
      console.error('    macOS/Linux:  PORT=3001 npm start');
    }
    process.exit(1);
  });
}

module.exports = { server, start, wss, rooms, get listening() { return listening; } };
