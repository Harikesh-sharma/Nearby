/* Nearby — browser-level WebRTC integration test.
 *
 * Loads the app's real public/js/webrtc.js (PeerMesh) into two headless
 * Chromium pages and drives it against the live signaling server:
 *   1. both pages join a room (host first, guest second)
 *   2. the newcomer offers; both reach connectionState "connected"
 *   3. host attaches a video track and refreshes → guest receives a live
 *      remote video track that renders frames
 *   4. host stops sharing and refreshes → the guest's remote track ends
 *   5. guest leaves → host is notified
 *
 * Prerequisites: server running on :3000, a Chrome/Edge binary (CHROME_PATH overrides).
 * Run:  node scripts/rtc-test.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = process.env.PORT || 3000;
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = 9400 + Math.floor(Math.random() * 400);

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cands = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return cands.find((p) => existsSync(p));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url) {
  for (let i = 0; i < 60; i++) {
    try {
      return await (await fetch(url)).json();
    } catch (_) {
      await sleep(150);
    }
  }
  throw new Error('CDP endpoint not reachable: ' + url);
}

class Cdp {
  constructor(wsUrl) {
    this.id = 0;
    this.pending = new Map();
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((resolve, reject) => {
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value;
  }
  close() {
    try { this.ws.close(); } catch (_) { /* ignore */ }
  }
}

/**
 * In-page agent: a minimal signaling client wired to the app's real PeerMesh,
 * mirroring the wiring in public/js/app.js.
 */
const AGENT_LIB = `
window.__agent = (() => {
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  const listeners = [];
  const st = { id: null, room: null };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello') st.id = msg.id;
    if (msg.type === 'joined') { st.id = msg.id; st.room = msg.room; }
    if (msg.type === 'room-state') st.room = msg.room;
    for (const fn of listeners.slice()) fn(msg);
  };
  const opened = new Promise((res) => { ws.onopen = () => res(true); });
  function once(pred, ms = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listeners.splice(listeners.indexOf(fn), 1); reject(new Error('once timeout')); }, ms);
      const fn = (msg) => {
        let ok = false;
        try { ok = pred(msg); } catch (_) { ok = false; }
        if (ok) { clearTimeout(timer); listeners.splice(listeners.indexOf(fn), 1); resolve(msg); }
      };
      listeners.push(fn);
    });
  }
  function send(msg) { ws.send(JSON.stringify(msg)); }
  function others() { return (st.room ? st.room.peers : []).filter((p) => p.id !== st.id).map((p) => p.id); }

  window.__remoteStreams = new Map();
  const mesh = new NearbyMesh((event, detail) => {
    if (event === 'signal') send({ type: 'signal', to: detail.to, data: detail.data });
    if (event === 'remote-stream') window.__remoteStreams.set(detail.peerId, detail.stream);
  });
  window.__mesh = mesh;

  listeners.push((m) => {
    if (m.type === 'signal') mesh.handleSignal(m.from, m.data);
    if (m.type === 'peer-joined') mesh.acceptPeer(m.peer.id);
    if (m.type === 'peer-left') mesh.closePeer(m.id);
  });

  async function join(code, name) {
    await opened;
    send({ type: 'join', code, name });
    await once((m) => m.type === 'joined' && m.id === st.id);
    return st.id;
  }
  // Newcomer role: offer to everyone already in the room.
  async function connectToOthers() { await mesh.connectTo(others()); return true; }
  // Share / unshare: set the outgoing stream and rebuild connections (like app.js).
  async function setShare(stream) {
    mesh.setLocalStream(stream || null, 2000000);
    await mesh.refresh(others(), 2000000);
    return true;
  }
  return { st, once, send, join, others, connectToOthers, setShare };
})();
true;
`;

async function main() {
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('No Chrome/Edge binary found. Set CHROME_PATH.');
    process.exit(2);
  }
  console.log('Browser:', chromePath);

  const created = await fetch(`${BASE}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const { code } = await created.json();
  console.log('Room:', code);

  const userDir = mkdtempSync(path.join(os.tmpdir(), 'nearby-rtc-'));
  const chrome = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userDir}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let host, guest;
  const cleanup = () => {
    try { host && host.close(); } catch (_) { /* ignore */ }
    try { guest && guest.close(); } catch (_) { /* ignore */ }
    try { chrome.kill(); } catch (_) { /* ignore */ }
  };
  const ok = (cond, label) => {
    if (!cond) throw new Error('FAILED: ' + label);
    console.log('  ✓ ' + label);
  };

  try {
    const version = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const browser = new Cdp(version.webSocketDebuggerUrl);
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { targetId: targetId2 } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const list = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
    host = new Cdp(list.find((t) => t.id === targetId).webSocketDebuggerUrl);
    guest = new Cdp(list.find((t) => t.id === targetId2).webSocketDebuggerUrl);

    for (const cdp of [host, guest]) {
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Page.navigate', { url: `${BASE}/` });
      await sleep(1500);
      await cdp.evaluate(AGENT_LIB);
    }

    // 1. Join: host first (elder/polite), guest second (newcomer/impolite).
    const hostId = await host.evaluate(`__agent.join('${code}', 'Host')`);
    ok(!!hostId, 'host joined room ' + code);
    const guestId = await guest.evaluate(`__agent.join('${code}', 'Guest')`);
    ok(!!guestId && guestId !== hostId, 'guest joined the same room');
    const roster = await host.evaluate(`__agent.st.room.peers.map((p) => p.name)`);
    ok(roster.length === 2 && roster.includes('Host') && roster.includes('Guest'), 'roster shows 2 peers');

    // 2. Newcomer offers to the host; host answers.
    await host.evaluate(`__agent.connectToOthers()`);
    await guest.evaluate(`__agent.connectToOthers()`);

    const waitState = (cdp, peerId, want, ms = 12000) => cdp.evaluate(`(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < ${ms}) {
        const e = window.__mesh.peers.get(${JSON.stringify(peerId)});
        const s = e && e.pc.connectionState;
        if (s === ${JSON.stringify(want)}) return s;
        await new Promise((r) => setTimeout(r, 100));
      }
      const e = window.__mesh.peers.get(${JSON.stringify(peerId)});
      return e ? e.pc.connectionState : 'missing';
    })()`);
    const [gState, hState] = await Promise.all([
      waitState(guest, hostId, 'connected'),
      waitState(host, guestId, 'connected'),
    ]);
    ok(gState === 'connected' && hState === 'connected', `PeerMesh connected: guest=${gState}, host=${hState}`);

    // 3. Host captures video and refreshes with it.
    const tracks = await host.evaluate(`(async () => {
      window.__share = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360 }, audio: false });
      return window.__share.getVideoTracks().length;
    })()`);
    ok(tracks === 1, 'host captured a local video track');

    await host.evaluate(`__agent.setShare(window.__share)`);

    const gotVideo = await guest.evaluate(`(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        const rs = window.__remoteStreams.get(${JSON.stringify(hostId)});
        const vt = rs ? rs.getVideoTracks()[0] : null;
        if (vt && vt.readyState === 'live') return { ok: true };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { ok: false };
    })()`);
    ok(gotVideo.ok, 'guest received a live remote video track');

    // Confirm frames actually render on the guest.
    const frames = await guest.evaluate(`(async () => {
      const rs = window.__remoteStreams.get(${JSON.stringify(hostId)});
      const v = document.createElement('video');
      v.autoplay = true; v.playsInline = true; v.muted = true;
      v.srcObject = rs;
      document.body.appendChild(v);
      await v.play().catch(() => {});
      await new Promise((r) => setTimeout(r, 2000));
      const out = { w: v.videoWidth, h: v.videoHeight, t: v.currentTime };
      v.remove();
      return out;
    })()`);
    ok(frames.w > 0 && frames.h > 0 && frames.t > 0, `remote video renders frames (${frames.w}x${frames.h}, t=${frames.t.toFixed(2)}s)`);

    // 4. Host stops sharing → guest's remote track ends.
    await host.evaluate(`(async () => { window.__share.getTracks().forEach((t) => t.stop()); await __agent.setShare(null); return true; })()`);
    const ended = await guest.evaluate(`(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        const rs = window.__remoteStreams.get(${JSON.stringify(hostId)});
        const vt = rs ? rs.getVideoTracks()[0] : null;
        if (!vt || vt.readyState === 'ended') return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    ok(ended, 'guest remote track ends after host stops sharing');

    // 5. Guest leaves → host is notified.
    await guest.evaluate(`__agent.send({ type: 'leave' }); true`);
    const left = await host.evaluate(`(async () => { const m = await __agent.once((x) => x.type === 'peer-left' || (x.type === 'room-state' && x.room.peers.length === 1)); return m.type; })()`);
    ok(left === 'peer-left' || left === 'room-state', 'host notified when guest leaves (' + left + ')');

    console.log('\nAll WebRTC checks passed.\n');
  } finally {
    cleanup();
    await sleep(300);
  }
}

main().catch((err) => {
  console.error('\n✗ ' + err.message);
  process.exit(1);
});
