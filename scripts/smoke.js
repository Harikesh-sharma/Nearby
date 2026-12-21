/* Nearby — end-to-end smoke test (HTTP + WebSocket signaling + room lifecycle) */
'use strict';

const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws`;

function get(path) {
  return new Promise((resolve, reject) => {
    http.get(BASE + path, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

function post(path, data) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(data || {});
    const req = http.request(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS);
    const client = { ws, name, inbox: [], waiters: [] };
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const idx = client.waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) {
        const w = client.waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        client.inbox.push(msg);
      }
    });
    client.wait = (pred, label, ms = 3000) => new Promise((res, rej) => {
      const idx = client.inbox.findIndex(pred);
      if (idx >= 0) return res(client.inbox.splice(idx, 1)[0]);
      const timer = setTimeout(() => rej(new Error(`${name}: timeout waiting for ${label}`)), ms);
      client.waiters.push({ pred, resolve: res, timer });
    });
    client.send = (msg) => ws.send(JSON.stringify(msg));
    ws.on('open', () => resolve(client));
    ws.on('error', reject);
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let passed = 0;
  const check = (cond, label) => {
    assert.ok(cond, label);
    passed++;
    console.log('  ✓ ' + label);
  };

  console.log('\nHTTP');
  const home = await get('/');
  check(home.status === 200 && /Nearby/.test(home.body), 'GET / serves the app');
  const css = await get('/css/styles.css');
  check(css.status === 200 && css.headers['content-type'].includes('text/css'), 'GET /css/styles.css');
  const js = await get('/js/app.js');
  check(js.status === 200 && js.headers['content-type'].includes('javascript'), 'GET /js/app.js');
  const qrlib = await get('/vendor/qrcode.js');
  check(qrlib.status === 200 && /qrcode/.test(qrlib.body), 'GET /vendor/qrcode.js (QR generator)');
  const invite = await get('/room/ABC123');
  check(invite.status === 200 && /Nearby/.test(invite.body), 'GET /room/ABC123 (invite deep link)');
  const info = await get('/api/info');
  check(info.status === 200 && JSON.parse(info.body).app === 'Nearby', 'GET /api/info');
  const notFound = await get('/nope');
  check(notFound.status === 404, 'GET /nope → 404');
  const traversal = await get('/..%2f..%2fpackage.json');
  check(traversal.status === 403 || traversal.status === 404, 'path traversal blocked');
  const api404 = await get('/api/unknown');
  check(api404.status === 404, 'unknown API → 404');

  console.log('\nRooms API');
  const created = await post('/api/rooms');
  check(created.status === 201, 'POST /api/rooms → 201');
  const room = JSON.parse(created.body);
  check(/^[A-Z0-9]{6}$/.test(room.code), `room code format (${room.code})`);
  const list = JSON.parse((await get('/api/rooms')).body);
  check(list.rooms.some((r) => r.code === room.code), 'GET /api/rooms lists the new room');

  console.log('\nSignaling');
  const host = await connect('Host');
  const hello = await host.wait((m) => m.type === 'hello', 'hello');
  check(typeof hello.id === 'string' && hello.id.length > 0, 'server sends hello with id');
  host.send({ type: 'join', code: room.code, name: 'Host' });
  const joinedHost = await host.wait((m) => m.type === 'joined', 'host joined');
  check(joinedHost.room.hostId === hello.id, 'first joiner becomes host');

  const badJoin = await connect('Bad');
  badJoin.send({ type: 'join', code: 'ZZZZZZ', name: 'Bad' });
  const badErr = await badJoin.wait((m) => m.type === 'join-error', 'join-error');
  check(badErr.code === 'ROOM_NOT_FOUND', 'unknown room → ROOM_NOT_FOUND');
  badJoin.ws.close();

  const guest = await connect('Guest');
  const guestHello = await guest.wait((m) => m.type === 'hello', 'guest hello');
  guest.send({ type: 'join', code: room.code.toLowerCase(), name: '  <b>Guest</b>  ' });
  const joinedGuest = await guest.wait((m) => m.type === 'joined', 'guest joined');
  check(joinedGuest.room.peers.length === 2, 'guest joins (code is case-insensitive)');
  check(joinedGuest.room.hostId === hello.id, 'guest is not host');
  const guestPeer = joinedGuest.room.peers.find((p) => p.id === guestHello.id);
  check(guestPeer && guestPeer.name === 'bGuest/b', 'names are sanitized');

  const peerJoined = await host.wait((m) => m.type === 'peer-joined' && m.peer.id === guestHello.id, 'peer-joined');
  check(peerJoined.peer.name === 'bGuest/b', 'host receives peer-joined');

  // WebRTC signal relay (offer → answer → candidates)
  const offer = { description: { type: 'offer', sdp: 'v=0 fake offer' } };
  guest.send({ type: 'signal', to: hello.id, data: offer });
  const relayedOffer = await host.wait((m) => m.type === 'signal' && m.from === guestHello.id, 'offer relayed');
  check(relayedOffer.data.description.type === 'offer', 'SDP offer relayed to host');

  const answer = { description: { type: 'answer', sdp: 'v=0 fake answer' } };
  host.send({ type: 'signal', to: guestHello.id, data: answer });
  const relayedAnswer = await guest.wait((m) => m.type === 'signal' && m.from === hello.id, 'answer relayed');
  check(relayedAnswer.data.description.type === 'answer', 'SDP answer relayed to guest');

  guest.send({ type: 'signal', to: hello.id, data: { candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host' } } });
  const relayedIce = await host.wait((m) => m.type === 'signal' && m.data.candidate, 'ice relayed');
  check(/candidate:/.test(relayedIce.data.candidate.candidate), 'ICE candidate relayed');

  // Signals to unknown peers are dropped silently (no crash)
  guest.send({ type: 'signal', to: 'does-not-exist', data: offer });

  // Media state + chat broadcast
  guest.send({ type: 'media-state', sharing: true, streamInfo: { kind: 'screen', title: 'Tab' } });
  const media = await host.wait((m) => m.type === 'media-state' && m.id === guestHello.id, 'media-state');
  check(media.sharing === true && media.streamInfo.kind === 'screen', 'media-state broadcast');

  guest.send({ type: 'chat', text: '  hello room  ' });
  const chatHost = await host.wait((m) => m.type === 'chat' && m.from === guestHello.id, 'chat to host');
  const chatSelf = await guest.wait((m) => m.type === 'chat' && m.from === guestHello.id, 'chat echoed to sender');
  check(chatHost.text === 'hello room' && chatSelf.text === 'hello room', 'chat broadcast + echo');
  guest.send({ type: 'chat', text: '   ' }); // empty chat ignored

  // Host leaves → host promotion
  host.ws.close();
  const peerLeft = await guest.wait((m) => m.type === 'peer-left' && m.id === hello.id, 'peer-left');
  check(peerLeft.id === hello.id, 'peer-left broadcast on disconnect');
  const promoted = await guest.wait((m) => m.type === 'host-changed', 'host-changed');
  check(promoted.hostId === guestHello.id, 'remaining peer is promoted to host');

  // Guest leaves → room is cleaned up
  guest.ws.close();
  await wait(250);
  const listAfter = JSON.parse((await get('/api/rooms')).body);
  check(!listAfter.rooms.some((r) => r.code === room.code), 'empty room is deleted');

  // Chat-only isolation check: two separate rooms don't leak
  const r1 = JSON.parse((await post('/api/rooms')).body).code;
  const r2 = JSON.parse((await post('/api/rooms')).body).code;
  const a = await connect('A');
  const b = await connect('B');
  a.send({ type: 'join', code: r1, name: 'A' });
  b.send({ type: 'join', code: r2, name: 'B' });
  await a.wait((m) => m.type === 'joined', 'a joined');
  await b.wait((m) => m.type === 'joined', 'b joined');
  a.send({ type: 'chat', text: 'secret' });
  await a.wait((m) => m.type === 'chat', 'a chat echo');
  await wait(150);
  check(!b.inbox.some((m) => m.type === 'chat'), 'chat does not leak across rooms');
  a.ws.close();
  b.ws.close();

  await wait(200);
  console.log(`\nAll ${passed} checks passed.\n`);
  process.exit(0);
})().catch((err) => {
  console.error('\n✗ FAILED:', err.message);
  process.exit(1);
});
