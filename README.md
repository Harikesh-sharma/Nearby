# Nearby — Wi-Fi video sharing

**Nearby** is a complete, self-hosted video sharing website for people on the **same Wi-Fi
network**. One person creates a room, others join in one tap by **scanning a QR code** (or typing
the 6-letter room code), and everyone shares video **browser-to-browser with WebRTC**.

- **Connection mode:** Wi-Fi (LAN) — the server only relays tiny signaling messages.
- **Stack:** plain HTML/CSS/JS frontend, Node.js backend, WebSocket signaling, WebRTC, QR pairing.
- **Media path:** peer-to-peer (full mesh). Video never passes through the server.

---

## Quick start (3 steps)

> Requires **Node.js 18 or newer** (developed on Node 22).

```bash
# 1. Install the single dependency (ws)
npm install

# 2. Start the server
npm start
```

Open **http://localhost:3000** on the computer that runs the server.

3. Connect your phone(s) and other laptops to the **same Wi-Fi**, then open the
   **Network** address printed by the server (also shown on the home page), e.g.
   `http://192.168.1.24:3000`.

You can also start on another port:

```powershell
$env:PORT = 8080; npm start        # PowerShell
PORT=8080 npm start                # bash / zsh
set PORT=8080 && npm start         # cmd.exe
```

---

## How to use

### Host a room
1. Press **Create room** on the home page.
2. The room view shows a **QR code**, a **6-letter room code** (e.g. `K7QM2X`) and an
   **invite link** (`http://<lan-ip>:3000/room/K7QM2X`).
3. Press **Share** and choose what to stream:
   - **Share screen** — a browser tab, a window or the whole desktop (audio when allowed).
   - **Camera** — live webcam + microphone.
   - **Video file** — an MP4 / WebM from the device, played and captured frame-by-frame.
   - **Direct video link** — a URL the host can reach (needs CORS for capture).

### Join a room
- **Scan the QR code**: press **Scan QR code** (or open `http://<lan-ip>:3000` on a phone),
  allow the camera, and point it at the host's QR.
- **Room code**: type the 6-letter code on the home page.
- **Invite link**: open `http://<lan-ip>:3000/room/K7QM2X` — it joins automatically.

Everyone in the room sees each streamer's video tiles, a people list and a small chat.

---

## What's included

| Area | Details |
|------|---------|
| **Frontend** | `public/index.html`, `public/css/styles.css` — responsive dark UI, lobby + room + modals |
| **Backend** | `server.js` — static file server, `/api/info`, `/api/rooms`, WebSocket signaling at `/ws` |
| **WebRTC** | `public/js/webrtc.js` — full-mesh peer connections, offer/answer glare handling, ICE restart, bitrate control |
| **QR pairing** | `public/vendor/qrcode.js` (offline QR **generator**) + `public/js/scanner.js` (**scanner** using `BarcodeDetector` with a jsQR fallback loaded on demand) |
| **Sharing** | Screen / camera / local file / direct link (`captureStream`) |
| **Chat + presence** | Room roster, host promotion, chat, live media state |
| **Settings** | `public/js/settings.js` — display name, stream quality, camera/mic toggles, custom TURN |

### Project layout

```
nearby/
├─ server.js               # HTTP + API + WebSocket signaling
├─ package.json
├─ public/
│  ├─ index.html
│  ├─ css/styles.css
│  ├─ js/
│  │  ├─ app.js            # UI controller: lobby, room, sharing, chat, QR flow
│  │  ├─ webrtc.js         # PeerMesh (RTCPeerConnection mesh)
│  │  ├─ scanner.js        # QR render + camera scan + invite parsing
│  │  ├─ settings.js       # localStorage settings + ICE config + quality presets
│  │  └─ toast.js
│  └─ vendor/qrcode.js     # qrcode-generator v2.0.4 (MIT) — bundled for offline use
├─ scripts/
│  ├─ smoke.js             # HTTP + signaling end-to-end test (no browser)
│  └─ rtc-test.mjs         # real RTCPeerConnection test in headless Chromium
└─ README.md
```

---

## How it works

```
   Host browser ──┐   ┌───────────────────────┐   ┌── Guest browser
                  ├──►│  server.js             │◄──┤
   (WebRTC media) │   │  · static files        │   │
                  │   │  · POST /api/rooms     │   │
                  │   │  · WS /ws signaling    │   │
                  │   └───────────┬───────────┘   │
                  │               │ tiny SDP/ICE  │
                  ▼               ▼               ▼
             RTCPeerConnection ◄──── P2P ────► RTCPeerConnection
                        (video/audio/data over Wi-Fi, no server relay)
```

1. `POST /api/rooms` creates a room and returns a 6-character code.
2. Every client opens a WebSocket to `/ws` and sends `{type:"join", code, name}`.
3. The server replies with the room roster and broadcasts `peer-joined` / `room-state`.
4. For each pair, the **newer peer creates the offer**, the **older peer answers**
   (`polite` peer). SDP + ICE candidates are relayed by `{type:"signal", to, data}`.
5. Media flows directly over the LAN using `RTCPeerConnection`.
6. When a sharer changes what they stream, the server relays `media-state`; the sharer rebuilds
   connections (`refresh`) and the others accept the fresh offers on their existing connection.

### Signaling protocol (JSON over `/ws`)

| Direction | Message |
|-----------|---------|
| client → server | `join {code, name}`, `leave`, `signal {to, data}`, `media-state {sharing, streamInfo}`, `chat {text}`, `ping` |
| server → client | `hello {id}`, `joined {id, room}`, `room-state {room}`, `peer-joined {peer}`, `peer-left {id, name}`, `host-changed {hostId, name}`, `signal {from, fromName, data}`, `media-state {id, sharing, streamInfo}`, `chat {from, fromName, text, at}`, `join-error {code, message}`, `pong` |

### Tests

With the server running (`npm start`), in a second terminal:

```bash
node scripts/smoke.js       # 28 checks: HTTP, rooms API, signaling relay, chat, host promotion
node scripts/rtc-test.mjs   # real WebRTC in headless Chrome: connect → share video → receive frames → stop
```

`rtc-test.mjs` needs Chrome or Edge (set `CHROME_PATH` if it isn't found automatically).

---

## Requirements & tips

- **Same Wi-Fi:** phone and computer must be on the same network (not guest-isolated).
- **Camera / screen sharing on phones** requires a secure context (HTTPS) or `http://localhost`.
  On plain `http://<lan-ip>` phones can still **join, watch, chat and share a video file**; camera
  might be restricted by the browser. For HTTPS on the LAN see below.
- **Windows Firewall:** allow Node.js on *Private networks* the first time, or other devices
  won't reach `http://<lan-ip>:3000`.
- **Camera QR scanning:** Chrome/Edge/Android use the built-in `BarcodeDetector`. Other browsers
  load `jsQR` from a CDN on demand; without internet you can always type the room code.
- **Multiple simultaneous streamers** use a mesh: with *N* people there are *N·(N−1)/2* peer
  connections. Rooms are capped at **8 peers**.
- **Peers can't connect?** Some Wi-Fi routers use client isolation or symmetric NAT. Add a
  **TURN** server in **Settings → TURN server URL**, or start the server with:
  ```bash
  TURN_URL=turn:turn.example.com:3478 TURN_SECRET=secret npm start
  ```
  (`/api/info` will then return time-limited credentials the client picks up automatically.)

### Optional: HTTPS on the LAN

Camera/mic/screen capture on phones needs `https://`. Use any reverse proxy with a locally trusted
certificate, e.g. [Caddy](https://caddyserver.com/):

```
# Caddyfile
https://192.168.1.24:8443 {
    reverse_proxy localhost:3000
}
```

The app automatically switches to `wss://` when served over HTTPS.

---

## API reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/` | GET | Home page (lobby) |
| `/room/:code` | GET | Invite link — opens the home page and joins `:code` automatically |
| `/api/info` | GET | `{ app, port, addresses: [{name, address, private}], turn, rooms }` |
| `/api/rooms` | POST | Create a room → `{ code, room }` |
| `/api/rooms` | GET | List active rooms `{ rooms: [{code, peers, hasHost, createdAt}] }` |
| `/ws` | WebSocket | Signaling channel (see protocol above) |

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| Page doesn't load on the phone | Use the **Network** URL (not `localhost`), same Wi-Fi, allow Node through the firewall |
| QR code won't scan | Increase screen brightness, hold steady, or type the 6-letter code |
| "Connecting…" never finishes | Router client isolation or NAT — enable a TURN server (Settings) or try a different Wi-Fi/hotspot |
| No audio from a shared tab | During screen pick, tick **Share tab audio** (Chrome/Edge); some systems can't capture system audio |
| Black tile after switching shares | Wait a second for the reconnect, or stop and share again |
| Video file won't play | Use MP4 (H.264/AAC) or WebM |

---

## License

The bundled `public/vendor/qrcode.js` is **qrcode-generator** by Kazuhiko Arase (MIT).
Everything else in this project is provided as-is for you to use and modify.
