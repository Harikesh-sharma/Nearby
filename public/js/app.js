/* Nearby — main application controller (lobby, room, QR pairing, sharing, chat) */
(function () {
  'use strict';

  const Settings = window.NearbySettings;
  const QR = window.NearbyQR;

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $('app'),
    connPill: $('connPill'),
    connText: $('connText'),
    btnSettings: $('btnSettings'),
    btnCreate: $('btnCreate'),
    btnScan: $('btnScan'),
    joinForm: $('joinForm'),
    joinCodeInput: $('joinCodeInput'),
    lanUrls: $('lanUrls'),
    lanBannerText: $('lanBannerText'),
    viewHome: $('view-home'),
    viewRoom: $('view-room'),
    roomCodeBtn: $('roomCodeBtn'),
    roomCodeText: $('roomCodeText'),
    copyHint: $('copyHint'),
    btnLeave: $('btnLeave'),
    btnShareBar: $('btnShareBar'),
    stage: $('stage'),
    stageEmpty: $('stageEmpty'),
    selfPreview: $('selfPreview'),
    selfVideo: $('selfVideo'),
    selfInfo: $('selfInfo'),
    btnStopShare: $('btnStopShare'),
    peopleCount: $('peopleCount'),
    chatCount: $('chatCount'),
    peopleList: $('peopleList'),
    chatFeed: $('chatFeed'),
    chatForm: $('chatForm'),
    chatInput: $('chatInput'),
    qrCanvas: $('qrCanvas'),
    qrUrl: $('qrUrl'),
    btnCopyLink: $('btnCopyLink'),
    btnRefreshQr: $('btnRefreshQr'),
    netPill: $('netPill'),
    transportPill: $('transportPill'),
    joinOverlay: $('joinOverlay'),
    joinOverlaySub: $('joinOverlaySub'),
    scannerBox: $('scannerBox'),
    scannerVideo: $('scannerVideo'),
    scannerMsg: $('scannerMsg'),
    joinOverlayForm: $('joinOverlayForm'),
    joinOverlayCode: $('joinOverlayCode'),
    joinName: $('joinName'),
    btnCamSwitch: $('btnCamSwitch'),
    joinError: $('joinError'),
    shareOverlay: $('shareOverlay'),
    optScreen: $('optScreen'),
    optCamera: $('optCamera'),
    optFile: $('optFile'),
    optLink: $('optLink'),
    fileInput: $('fileInput'),
    linkForm: $('linkForm'),
    linkInput: $('linkInput'),
    shareError: $('shareError'),
    settingsOverlay: $('settingsOverlay'),
    settingName: $('settingName'),
    settingQuality: $('settingQuality'),
    settingCamera: $('settingCamera'),
    settingMic: $('settingMic'),
    settingTurnUrl: $('settingTurnUrl'),
    settingTurnUser: $('settingTurnUser'),
    settingTurnPass: $('settingTurnPass'),
    btnResetSettings: $('btnResetSettings'),
    viewerOverlay: $('viewerOverlay'),
    viewerVideo: $('viewerVideo'),
    viewerTitle: $('viewerTitle'),
    viewerMeta: $('viewerMeta'),
    toasts: $('toasts'),
    brandLink: $('brandLink'),
  };

  /* ====================================================================== */
  /* State                                                                  */
  /* ====================================================================== */

  const state = {
    ws: null,
    wsReady: false,
    wsRetry: 0,
    wsClosedByUs: false,
    myId: null,
    roomCode: null,
    room: null,               // { code, hostId, peers: [] }
    inRoom: false,
    joinedAt: 0,
    joining: false,
  };

  let mesh = null;            // PeerMesh
  const remoteStreams = new Map(); // peerId -> { stream, kind, info, key }
  const lastMediaState = new Map(); // peerId -> { sharing, kind, info }
  const chatMessages = [];
  let unreadChat = 0;
  let share = { mode: null, stream: null, info: null, label: '', stop: null };
  let scanner = null;
  let viewerPeerId = null;
  let netInfo = { addresses: [], turn: null };
  let inviteUrl = '';
  let qrShown = true;
  let reconnectTimer = null;

  /* ====================================================================== */
  /* Small helpers                                                          */
  /* ====================================================================== */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  function avatarColor(name) {
    let hash = 0;
    for (let i = 0; i < String(name).length; i++) hash = (hash * 31 + String(name).charCodeAt(i)) | 0;
    const hue = Math.abs(hash) % 360;
    return `linear-gradient(135deg, hsl(${hue} 70% 55%), hsl(${(hue + 50) % 360} 75% 50%))`;
  }

  function sanitizeCode(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function showError(node, message) {
    if (!node) return;
    if (!message) {
      node.hidden = true;
      node.textContent = '';
      return;
    }
    node.hidden = false;
    node.textContent = message;
  }

  function openOverlay(id) {
    const node = $(id);
    if (node) node.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeOverlay(id) {
    const node = $(id);
    if (node) node.hidden = true;
    if (!document.querySelector('.overlay:not([hidden])')) document.body.style.overflow = '';
  }

  function isOverlayOpen(id) {
    const node = $(id);
    return node && !node.hidden;
  }

  /* ====================================================================== */
  /* WebSocket signaling client                                             */
  /* ====================================================================== */

  function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws`;
  }

  function connectWs() {
    clearTimeout(reconnectTimer);
    // Never stack sockets: drop any previous/closing one first.
    if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.close(); } catch (_) { /* ignore */ }
    }
    state.wsClosedByUs = false;
    let ws;
    try {
      ws = new WebSocket(wsUrl());
    } catch (err) {
      setConn('bad', 'Offline');
      reconnectTimer = setTimeout(connectWs, 2000);
      return;
    }
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return; // superseded by a newer socket
      state.wsReady = true;
      state.wsRetry = 0;
      setConn('ok', 'Wi-Fi ready');
      // Rejoin the room transparently after a reconnect.
      if (state.inRoom && state.roomCode && state.myId) {
        send({
          type: 'join',
          code: state.roomCode,
          name: Settings.displayName(),
          reconnect: true,
        });
      }
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (state.ws === ws) handleServerMessage(msg);
    };

    ws.onclose = () => {
      if (state.ws !== ws) return; // a newer socket has taken over
      state.wsReady = false;
      if (state.wsClosedByUs) return;
      setConn('bad', 'Reconnecting…');
      const delay = Math.min(8000, 800 * Math.pow(1.6, state.wsRetry++));
      reconnectTimer = setTimeout(connectWs, delay);
    };

    ws.onerror = () => {
      /* onclose handles retry */
    };
  }

  function send(msg) {
    if (state.ws && state.ws.readyState === 1) {
      try {
        state.ws.send(JSON.stringify(msg));
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  function setConn(kind, text) {
    if (!el.connPill) return;
    el.connPill.classList.remove('pill-ok', 'pill-warn', 'pill-bad');
    el.connPill.classList.add(kind === 'ok' ? 'pill-ok' : kind === 'warn' ? 'pill-warn' : 'pill-bad');
    el.connText.textContent = text;
  }

  /* ====================================================================== */
  /* Server messages                                                        */
  /* ====================================================================== */

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'hello':
        if (!state.myId) state.myId = msg.id;
        break;

      case 'joined': {
        state.myId = msg.id || state.myId;
        state.room = msg.room;
        state.joinedAt = Date.now();
        state.inRoom = true;
        if (state.room && state.room.code) state.roomCode = state.room.code;
        enterRoomUI();
        break;
      }

      case 'room-state': {
        if (!state.inRoom) break;
        state.room = msg.room;
        onRosterChanged();
        break;
      }

      case 'peer-joined': {
        if (!state.inRoom) break;
        // The newcomer will send us an offer; just make room for it.
        if (mesh) mesh.acceptPeer(msg.peer.id);
        break;
      }

      case 'peer-left': {
        if (!state.inRoom) break;
        if (mesh) mesh.closePeer(msg.id);
        remoteStreams.delete(msg.id);
        lastMediaState.delete(msg.id);
        if (viewerPeerId === msg.id) closeOverlay('viewerOverlay');
        break;
      }

      case 'host-changed':
        if (state.room) state.room.hostId = msg.hostId;
        toast(`${msg.name} is now the host.`, 'info');
        render();
        break;

      case 'join-error':
        state.joining = false;
        state.isNewcomer = false;
        toast(msg.message || 'Could not join the room.', 'error');
        showError(el.joinError, msg.message || 'Could not join the room.');
        if (!state.inRoom) showView('home');
        break;

      case 'signal': {
        if (!mesh) break;
        mesh.handleSignal(msg.from, msg.data);
        break;
      }

      case 'media-state': {
        lastMediaState.set(msg.id, { sharing: !!msg.sharing, info: msg.streamInfo || null });
        render();
        break;
      }

      case 'chat': {
        chatMessages.push({ from: msg.from, fromName: msg.fromName, text: msg.text, at: msg.at || Date.now() });
        const chatPanel = $('tab-chat');
        const onChat = chatPanel && !chatPanel.hidden;
        if (!onChat) unreadChat++;
        updateTabCounts();
        renderChat();
        break;
      }

      default:
        break;
    }
  }

  /* ====================================================================== */
  /* Mesh (WebRTC)                                                          */
  /* ====================================================================== */

  function createMesh() {
    if (mesh) return mesh;
    mesh = new window.NearbyMesh((event, detail) => {
      if (event === 'signal') {
        send({ type: 'signal', to: detail.to, data: detail.data });
        return;
      }
      if (event === 'remote-stream') {
        onRemoteStream(detail.peerId, detail.stream);
        return;
      }
      if (event === 'connection-state') {
        onPeerConnectionState(detail.peerId, detail.state);
        return;
      }
      if (event === 'peer-closed') {
        render();
        return;
      }
    });
    mesh.setIceConfig(Settings.iceServers());
    return mesh;
  }

  function applyIce() {
    if (mesh) mesh.setIceConfig(Settings.iceServers());
  }

  function otherPeerIds() {
    if (!state.room || !state.room.peers) return [];
    return state.room.peers.filter((p) => p.id !== state.myId).map((p) => p.id);
  }

  function onRosterChanged() {
    if (!state.inRoom || !state.room) return;
    const me = state.room.peers.find((p) => p.id === state.myId);
    const others = otherPeerIds();
    const m = createMesh();

    if (!me) {
      // We are no longer in the roster (server-side cleanup) - leave.
      leaveRoom(false);
      return;
    }

    // Newcomers connect to everyone already here (they offer). People who were
    // here first just make room for the newcomer's offer.
    if (state.isNewcomer) {
      state.isNewcomer = false;
      const missing = others.filter((id) => !m.hasPeer(id));
      if (missing.length) m.connectTo(missing);
    } else {
      for (const id of others) m.acceptPeer(id);
    }

    // Make sure our current share is attached to any brand new connections
    // (addTrack in _create already uses mesh.localStream, so just make sure it is set).
    if (share.stream && m.localStream !== share.stream) {
      m.setLocalStream(share.stream, bitrate());
    }
    render();
  }

  function bitrate() {
    return (Settings.qualityPreset() && Settings.qualityPreset().bitrate) || 2000000;
  }

  function onPeerConnectionState(peerId, connState) {
    updateTransportPill(peerId, connState);
    if (connState === 'connected') {
      const peer = state.room && state.room.peers && state.room.peers.find((p) => p.id === peerId);
      if (peer) toast(`Connected to ${peer.name}`, 'ok', 1800);
    }
    if (connState === 'disconnected' || connState === 'failed' || connState === 'closed') {
      render();
    }
  }

  function onRemoteStream(peerId, stream) {
    const peer = state.room && state.room.peers && state.room.peers.find((p) => p.id === peerId);
    const media = lastMediaState.get(peerId) || {};
    const kind = (media.info && media.info.kind) || inferKind(stream);
    remoteStreams.set(peerId, { stream, kind, info: media.info || null, name: peer ? peer.name : 'Guest' });
    render();
  }

  function inferKind(stream) {
    const v = stream.getVideoTracks()[0];
    if (!v) return 'audio';
    const label = (v.label || '').toLowerCase();
    if (/screen|display|monitor|window|tab/.test(label)) return 'screen';
    if (/video_capture|webcam|facetime|camera/.test(label)) return 'camera';
    return 'video';
  }

  function updateTransportPill(peerId, connState) {
    if (!el.transportPill) return;
    if (!connState) {
      el.transportPill.textContent = 'Transport: —';
      return;
    }
    const label = connState === 'connected' ? 'P2P connected' : `P2P ${connState}`;
    el.transportPill.textContent = `Transport: ${label}`;
  }

  /* ====================================================================== */
  /* Views                                                                  */
  /* ====================================================================== */

  function showView(name) {
    el.viewHome.hidden = name !== 'home';
    el.viewRoom.hidden = name !== 'room';
    el.app.dataset.view = name;
  }

  function enterRoomUI() {
    showView('room');
    createMesh();
    // As the newcomer we connect to everyone already here (we offer).
    state.isNewcomer = true;
    onRosterChanged();
    setupInvite();
    render();
    closeOverlay('joinOverlay');
  }

  function leaveRoom(notify) {
    if (notify !== false) {
      if (share.stream) stopShare(false);
      if (state.inRoom) send({ type: 'leave' });
    }
    if (mesh) {
      mesh.closeAll();
    }
    remoteStreams.clear();
    lastMediaState.clear();
    chatMessages.length = 0;
    unreadChat = 0;
    state.inRoom = false;
    state.room = null;
    state.roomCode = null;
    state.isNewcomer = false;
    renderChat();
    showView('home');
    history.replaceState(null, '', location.pathname);
    renderHome();
  }

  /* ====================================================================== */
  /* LAN info / invite                                                      */
  /* ====================================================================== */

  async function loadInfo() {
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      if (!res.ok) throw new Error('bad status');
      netInfo = await res.json();
    } catch (_) {
      netInfo = { addresses: [], turn: null };
    }
    renderLan();
  }

  function renderLan() {
    if (!el.lanUrls) return;
    const addrs = (netInfo.addresses || []).filter((a) => a.private).concat(
      (netInfo.addresses || []).filter((a) => !a.private)
    );
    if (!addrs.length) {
      el.lanUrls.innerHTML = '<span class="muted">No LAN address found — connect to Wi-Fi.</span>';
      return;
    }
    const shown = addrs.slice(0, 2).map((a) => ({
      label: `${a.address}:${location.port || (location.protocol === 'https:' ? 443 : 80)}`,
      url: `${location.protocol}//${a.address}:${location.port || (location.protocol === 'https:' ? 443 : 80)}`,
      name: a.name,
    }));
    el.lanUrls.innerHTML = shown.map((s) =>
      `<button class="lan-url" type="button" data-copy="${esc(s.url)}" title="Copy — ${esc(s.name)}">📋 ${esc(s.label)}</button>`
    ).join('');
    el.lanUrls.querySelectorAll('.lan-url').forEach((btn) => {
      btn.addEventListener('click', () => {
        copyText(btn.dataset.copy).then((ok) => toast(ok ? 'Address copied' : 'Copy failed', ok ? 'ok' : 'warn'));
      });
    });
  }

  function renderHome() {
    renderLan();
  }

  function buildInviteUrl(code) {
    // Prefer the LAN address if the page is opened as localhost (the QR must be
    // reachable from phones on the Wi-Fi).
    let host = location.host;
    const isLocal = /^(localhost|127\.|\[::1\])/.test(location.hostname);
    if (isLocal) {
      const lan = (netInfo.addresses || []).find((a) => a.private);
      if (lan) host = `${lan.address}:${location.port || '80'}`;
    }
    const proto = location.protocol === 'https:' ? 'https' : 'http';
    return `${proto}://${host}/room/${code}`;
  }

  function setupInvite() {
    if (!state.roomCode) return;
    inviteUrl = buildInviteUrl(state.roomCode);
    qrShown = true;
    $('qrCanvas').style.display = '';
    el.btnRefreshQr.hidden = true;
    el.qrUrl.textContent = inviteUrl;
    if (QR && QR.render) {
      QR.render(el.qrCanvas, inviteUrl);
    } else {
      el.qrUrl.textContent = 'QR library not loaded — share the link below.';
    }
  }

  /* ====================================================================== */
  /* Room rendering                                                         */
  /* ====================================================================== */

  function render() {
    if (!state.inRoom || !state.room) return;
    el.roomCodeText.textContent = state.roomCode || '------';

    const peers = state.room.peers || [];
    el.peopleCount.textContent = String(peers.length);
    renderPeople(peers);
    renderStage(peers);
    renderSelf();
    updateTabCounts();
    updateNetPill(peers);
  }

  function renderSelf() {
    if (share.stream) {
      el.selfPreview.hidden = false;
      if (el.selfVideo.srcObject !== share.stream) {
        el.selfVideo.srcObject = share.stream;
        el.selfVideo.play().catch(() => { });
      }
      el.selfInfo.textContent = share.label || 'Sharing';
    } else {
      el.selfPreview.hidden = true;
      try { el.selfVideo.srcObject = null; } catch (_) { /* ignore */ }
    }
    el.btnShareBar.textContent = share.stream ? 'Change share' : 'Share';
  }

  function renderPeople(peers) {
    const others = peers.filter((p) => p.id !== state.myId).length;
    const html = peers.map((p) => {
      const isMe = p.id === state.myId;
      const isHost = p.id === state.room.hostId;
      const media = lastMediaState.get(p.id);
      const sharing = media ? media.sharing : p.sharing;
      const tags = [];
      if (isHost) tags.push('<span class="tag tag-host">Host</span>');
      if (sharing) tags.push('<span class="tag tag-live">● Live</span>');
      if (isMe) tags.push('<span class="tag tag-you">You</span>');
      return `
        <li class="person" data-id="${esc(p.id)}">
          <span class="avatar" style="background:${avatarColor(p.name)}">${esc(initials(p.name))}</span>
          <span class="person-info">
            <strong>${esc(p.name)}</strong>
            <small>${isMe ? 'This device' : 'Connected on Wi-Fi'}</small>
          </span>
          <span class="person-tags">${tags.join('')}</span>
        </li>`;
    }).join('');
    el.peopleList.innerHTML = html;
    const hint = $('lanBannerText');
    void hint;
    void others;
  }

  function mediaInfoFor(peer) {
    const media = lastMediaState.get(peer.id);
    const remote = remoteStreams.get(peer.id);
    const sharing = media ? media.sharing : peer.sharing;
    if (!sharing) return null;
    return media && media.info ? media.info : (remote ? remote.info : null);
  }

  function kindLabel(kind) {
    switch (kind) {
      case 'screen': return 'Screen';
      case 'camera': return 'Camera';
      case 'file': return 'Video';
      case 'link': return 'Video';
      case 'audio': return 'Audio';
      default: return 'Stream';
    }
  }

  function renderStage(peers) {
    const sharers = peers.filter((p) => p.id !== state.myId && mediaInfoFor(p));

    // Remove stale tiles.
    el.stage.querySelectorAll('.tile').forEach((tile) => {
      const pid = tile.dataset.peer;
      if (!sharers.some((p) => p.id === pid)) {
        const v = tile.querySelector('video');
        if (v) { try { v.srcObject = null; } catch (_) { /* ignore */ } }
        tile.remove();
      }
    });

    el.stageEmpty.hidden = sharers.length > 0 || !!share.stream;

    for (const peer of sharers) {
      const info = mediaInfoFor(peer);
      const kind = (info && info.kind) || 'video';
      const remote = remoteStreams.get(peer.id);
      let tile = el.stage.querySelector(`.tile[data-peer="${cssEsc(peer.id)}"]`);

      if (!tile) {
        tile = document.createElement('div');
        tile.className = 'tile';
        tile.dataset.peer = peer.id;
        tile.innerHTML = `
          <div class="tile-waiting"><span class="spinner"></span><span>Connecting to ${esc(peer.name)}…</span></div>
          <video autoplay playsinline></video>
          <div class="tile-foot">
            <span class="tile-who">
              <span class="avatar avatar-sm" style="background:${avatarColor(peer.name)}">${esc(initials(peer.name))}</span>
              <strong></strong>
              <span class="tile-kind muted small"></span>
            </span>
            <span class="tile-actions">
              <button class="icon-btn" data-act="mute" type="button" title="Mute / unmute">🔊</button>
              <button class="icon-btn" data-act="fullscreen" type="button" title="Fullscreen">⛶</button>
            </span>
          </div>`;
        el.stage.appendChild(tile);

        const muteBtn = tile.querySelector('[data-act="mute"]');
        muteBtn.addEventListener('click', () => {
          const v = tile.querySelector('video');
          v.muted = !v.muted;
          muteBtn.textContent = v.muted ? '🔇' : '🔊';
        });
        const fsBtn = tile.querySelector('[data-act="fullscreen"]');
        fsBtn.addEventListener('click', () => {
          const v = tile.querySelector('video');
          if (v.requestFullscreen) v.requestFullscreen().catch(() => { });
        });
      }

      // Update badge + meta.
      const oldBadge = tile.querySelector('.tile-badge');
      if (oldBadge) oldBadge.remove();
      const badge = document.createElement('div');
      badge.className = `tile-badge kind-${kind}`;
      badge.innerHTML = `<span class="dot"></span>${kind === 'screen' || kind === 'camera' ? 'LIVE' : 'STREAM'}`;
      tile.insertBefore(badge, tile.firstChild);

      tile.querySelector('.tile-who strong').textContent = peer.name;
      const kindEl = tile.querySelector('.tile-kind');
      kindEl.textContent = `· ${kindLabel(kind)}${info && info.title ? ' · ' + info.title : ''}`;

      const video = tile.querySelector('video');
      const waiting = tile.querySelector('.tile-waiting');

      const attach = (stream) => {
        if (!stream) return;
        if (stream.getVideoTracks().length === 0) {
          // Audio-only: replace video with avatar
          if (waiting) waiting.remove();
          if (!tile.querySelector('.tile-audio-only')) {
            video.style.display = 'none';
            const box = document.createElement('div');
            box.className = 'tile-audio-only';
            box.style.cssText = 'flex:1;';
            box.innerHTML = `<span class="avatar avatar-big" style="width:72px;height:72px;font-size:28px;border-radius:50%;display:grid;place-items:center;background:${avatarColor(peer.name)}">${esc(initials(peer.name))}</span><span>Audio from ${esc(peer.name)}</span>`;
            tile.insertBefore(box, tile.querySelector('.tile-foot'));
          }
          if (video.srcObject !== stream) { video.srcObject = stream; video.play().catch(() => { }); }
          tile.classList.add('tile-audio-only');
          return;
        }
        tile.classList.remove('tile-audio-only');
        if (video.srcObject !== stream) {
          video.srcObject = stream;
        }
        video.play().catch(() => { });
        const reveal = () => { if (waiting) waiting.remove(); };
        if (video.videoWidth > 0 || (stream.getVideoTracks()[0] && stream.getVideoTracks()[0].readyState === 'live')) {
          setTimeout(reveal, 150);
        }
        video.onloadedmetadata = reveal;
        setTimeout(reveal, 2500);
      };

      if (remote && remote.stream) attach(remote.stream);
    }

    // Make the first tile the "primary" size when several are present? Keep grid.
  }

  function cssEsc(s) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
    return String(s).replace(/["\\]/g, '\\$&');
  }

  function updateTabCounts() {
    el.peopleCount.textContent = String((state.room && state.room.peers ? state.room.peers.length : 0));
    // Chat badge: unread messages while the chat tab is closed, otherwise the
    // total number of messages in the room.
    const chatPanel = $('tab-chat');
    const onChat = chatPanel && !chatPanel.hidden;
    el.chatCount.textContent = String(onChat ? chatMessages.length : unreadChat);
  }

  function updateNetPill(peers) {
    const connected = [];
    if (mesh) {
      for (const id of mesh.getPeers()) {
        const entry = mesh.peers.get(id);
        if (entry && entry.pc.connectionState === 'connected') connected.push(id);
      }
    }
    const others = peers.filter((p) => p.id !== state.myId).length;
    if (!others) {
      el.netPill.className = 'pill pill-muted';
      el.netPill.textContent = 'Waiting for others…';
      el.transportPill.textContent = 'Transport: —';
    } else if (connected.length >= others) {
      el.netPill.className = 'pill pill-ok';
      el.netPill.innerHTML = '<span class="dot"></span>Wi-Fi · ' + others + ' peer' + (others === 1 ? '' : 's') + ' connected';
    } else {
      el.netPill.className = 'pill pill-warn';
      el.netPill.innerHTML = '<span class="dot"></span>Connecting… ' + connected.length + '/' + others;
    }
  }

  function renderChat() {
    if (!el.chatFeed) return;
    if (!chatMessages.length) {
      el.chatFeed.innerHTML = '<div class="chat-empty">No messages yet.<br>Say hi to everyone in the room 👋</div>';
      return;
    }
    el.chatFeed.innerHTML = chatMessages.map((m) => {
      const mine = m.from === state.myId;
      const time = new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return `
        <div class="chat-msg ${mine ? 'mine' : ''}">
          <span class="who">${esc(mine ? 'You' : m.fromName)} · ${esc(time)}</span>
          <span class="chat-bubble">${esc(m.text)}</span>
        </div>`;
    }).join('');
    el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
  }

  /* ====================================================================== */
  /* Creating / joining rooms                                               */
  /* ====================================================================== */

  async function createRoom() {
    if (el.btnCreate.disabled) return;
    el.btnCreate.disabled = true;
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Could not create room (HTTP ${res.status})`);
      }
      const data = await res.json();
      if (!data || !data.code) throw new Error('Server did not return a room code');
      // Don't require the socket to be open already: if it is still connecting
      // we wait for it briefly (and show the status), then join.
      const ws = await waitForSocket(6000);
      if (!ws) throw new Error('Not connected to the server — check that the server is running and reload.');
      state.joining = true;
      state.isNewcomer = true;
      const ok = send({ type: 'join', code: data.code, name: Settings.displayName() });
      if (!ok) throw new Error('Signaling disconnected — please try again.');
    } catch (err) {
      const msg = err && err.message ? err.message : 'Could not create room';
      toast(msg, 'error', 5000);
      console.error('[Nearby] createRoom failed:', err);
    } finally {
      el.btnCreate.disabled = false;
    }
  }

  /** Resolve true once the signaling socket is open (or false after `ms`). */
  function waitForSocket(ms) {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        if (state.wsReady && state.ws && state.ws.readyState === 1) return resolve(true);
        if (Date.now() - started >= ms) return resolve(false);
        if (!state.ws || state.ws.readyState === 3) connectWs(); // make sure a reconnect is in flight
        setTimeout(check, 120);
      };
      check();
    });
  }

  function joinRoom(rawCode) {
    const code = sanitizeCode(rawCode);
    if (code.length !== 6) {
      toast('Room codes are 6 characters long.', 'warn');
      showError(el.joinError, 'Room codes are 6 characters long.');
      return;
    }
    if (state.inRoom) {
      // Switching rooms: leave first.
      send({ type: 'leave' });
      if (share.stream) stopShare(false);
      if (mesh) mesh.closeAll();
      remoteStreams.clear();
      lastMediaState.clear();
      state.inRoom = false;
      state.room = null;
    }
    state.isNewcomer = true;
    state.joining = true;
    // If the socket is still connecting/reconnecting, wait for it instead of
    // failing the join — then send the join message.
    waitForSocket(6000).then((ready) => {
      if (!ready) {
        state.joining = false;
        const msg = 'Not connected to the server — check that the server is running and reload.';
        toast(msg, 'error', 5000);
        showError(el.joinError, msg);
        return;
      }
      const ok = send({ type: 'join', code, name: Settings.displayName() });
      if (!ok) {
        state.joining = false;
        toast('Signaling disconnected — please try again.', 'error', 5000);
      }
    });
  }

  /* ====================================================================== */
  /* Sharing                                                                */
  /* ====================================================================== */

  function setShareStream(stream, info, label) {
    // Stop the previous share's underlying capture (but not the new one).
    if (share.stop) {
      try { share.stop(); } catch (_) { /* ignore */ }
    }
    const previousStream = share.stream;
    share.stream = stream || null;
    share.info = info || null;
    share.label = label || '';
    share.mode = info ? info.kind : null;

    if (previousStream && previousStream !== stream) {
      previousStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) { /* ignore */ } });
    }

    const m = createMesh();
    m.setLocalStream(share.stream, bitrate());

    // Tell everyone what is being shared, then reconnect so every peer gets a
    // clean stream (multi-track renegotiation is avoided on purpose).
    send({
      type: 'media-state',
      sharing: !!share.stream,
      streamInfo: share.info,
    });

    const others = otherPeerIds();
    if (share.stream && others.length) {
      m.refresh(others, bitrate());
    } else if (!share.stream && others.length) {
      // Stopping the share: drop and recreate connections without media so
      // peers drop the tile and we're ready for the next share.
      m.refresh(others, bitrate());
    }

    render();
  }

  function stopShare(notify) {
    setShareStream(null, null, '');
    if (notify !== false) toast('Stopped sharing', 'info', 1800);
  }

  async function shareScreen() {
    showError(el.shareError, '');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showError(el.shareError, 'Screen sharing is not supported in this browser.');
      return;
    }
    try {
      const preset = Settings.qualityPreset();
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: preset.video,
        audio: true,
        preferCurrentTab: false,
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
      });
      const vt = stream.getVideoTracks()[0];
      if (vt) {
        vt.contentHint = 'motion';
        vt.onended = () => {
          if (share.stream === stream) stopShare(true);
        };
      }
      closeOverlay('shareOverlay');
      setShareStream(stream, { kind: 'screen', title: (vt && vt.label) || 'Screen' }, 'Screen share');
      toast('Sharing your screen', 'ok');
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return;
      showError(el.shareError, 'Could not start screen sharing: ' + (err.message || err.name));
    }
  }

  async function shareCamera() {
    showError(el.shareError, '');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError(el.shareError, 'Camera access is not supported in this browser.');
      return;
    }
    const s = Settings.get();
    if (!s.camera) {
      showError(el.shareError, 'Camera is disabled in Settings → enable "Camera enabled".');
      return;
    }
    try {
      const preset = Settings.qualityPreset();
      const constraints = {
        video: { ...preset.video, facingMode: 'user' },
        audio: s.mic ? { echoCancellation: true, noiseSuppression: true } : false,
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const vt = stream.getVideoTracks()[0];
      if (vt) {
        vt.contentHint = 'motion';
        vt.onended = () => {
          if (share.stream === stream) stopShare(true);
        };
      }
      closeOverlay('shareOverlay');
      setShareStream(stream, { kind: 'camera', title: (vt && vt.label) || 'Camera' }, 'Camera');
      toast('Camera is live', 'ok');
    } catch (err) {
      let msg = 'Could not access the camera: ' + (err.message || err.name);
      if (err.name === 'NotAllowedError') msg = 'Camera permission was denied. Allow camera access in your browser.';
      if (err.name === 'NotFoundError') msg = 'No camera was found on this device.';
      showError(el.shareError, msg);
    }
  }

  function shareFile(file) {
    if (!file) return;
    showError(el.shareError, '');
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.src = url;
    video.playsInline = true;
    video.loop = true;
    video.muted = false;

    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      try {
        const stream = video.captureStream ? video.captureStream() : video.mozCaptureStream();
        const vt = stream.getVideoTracks()[0];
        if (vt) vt.contentHint = 'motion';
        video.play().catch(() => { });
        closeOverlay('shareOverlay');
        setShareStream(stream, { kind: 'file', title: file.name }, `File · ${file.name}`);
        share.stop = () => {
          try { video.pause(); } catch (_) { /* ignore */ }
          try { video.src = ''; } catch (_) { /* ignore */ }
          URL.revokeObjectURL(url);
        };
        toast('Streaming file: ' + file.name, 'ok');
      } catch (err) {
        showError(el.shareError, 'Could not stream this file: ' + (err.message || err.name));
        URL.revokeObjectURL(url);
      }
    };
    video.onloadedmetadata = start;
    video.onerror = () => showError(el.shareError, 'This browser cannot decode that video file. Try MP4 (H.264) or WebM.');
    // Some browsers need a user gesture/play() call before captureStream works.
    const p = video.play();
    if (p && p.catch) p.catch(() => { });
    setTimeout(() => {
      if (!started && video.readyState >= 1) start();
    }, 1500);
  }

  function shareLink(url) {
    showError(el.shareError, '');
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      showError(el.shareError, 'Please enter a valid http(s) video URL.');
      return;
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      showError(el.shareError, 'Only http(s) video links are supported.');
      return;
    }
    const video = document.createElement('video');
    video.src = url;
    video.crossOrigin = 'anonymous'; // best effort; may fail CORS (see onerror)
    video.playsInline = true;
    video.loop = true;

    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      try {
        const stream = video.captureStream ? video.captureStream() : video.mozCaptureStream();
        video.play().catch(() => { });
        closeOverlay('shareOverlay');
        const title = decodeURIComponent(parsed.pathname.split('/').pop() || 'video');
        setShareStream(stream, { kind: 'link', title }, `Link · ${title}`);
        share.stop = () => {
          try { video.pause(); } catch (_) { /* ignore */ }
          try { video.src = ''; } catch (_) { /* ignore */ }
        };
        toast('Streaming link: ' + title, 'ok');
      } catch (err) {
        showError(el.shareError, 'Could not capture this video: ' + (err.message || err.name));
      }
    };
    video.onloadedmetadata = start;
    video.onerror = () => showError(el.shareError, 'The link could not be loaded. It must point to a video the host can directly access (CORS may block capture).');
    const p = video.play();
    if (p && p.catch) p.catch(() => { });
    setTimeout(() => {
      if (!started && video.readyState >= 1) start();
    }, 1500);
  }

  /* ====================================================================== */
  /* QR scanning                                                            */
  /* ====================================================================== */

  function openJoinOverlay() {
    showError(el.joinError, '');
    el.joinOverlayCode.value = '';
    el.joinName.value = Settings.get().name || '';
    el.joinOverlaySub.textContent = 'Scan the host’s QR code or type the room code.';
    openOverlay('joinOverlay');
    startScanner();
  }

  let scannerFacing = 'environment';

  async function startScanner() {
    if (!QR || !QR.Scanner) {
      setScannerMsg('QR scanning is unavailable — type the room code below.', 'err');
      return;
    }
    if (!QR.isSupported()) {
      setScannerMsg('This browser has no camera access here — use the code below or open the link.', 'err');
      return;
    }
    stopScanner();
    scanner = new QR.Scanner(el.scannerVideo, onQrDetected, setScannerMsg);
    try {
      await scanner.start(scannerFacing);
    } catch (err) {
      const msg = err && err.name === 'NotAllowedError'
        ? 'Camera permission denied. Allow it or type the room code below.'
        : err && err.name === 'NotFoundError'
          ? 'No camera found. Type the room code below.'
          : 'Camera unavailable (' + ((err && err.message) || 'error') + '). Type the room code below.';
      setScannerMsg(msg, 'err');
      scanner = null;
    }
  }

  function stopScanner() {
    if (scanner) {
      try { scanner.stop(); } catch (_) { /* ignore */ }
      scanner = null;
    }
  }

  function setScannerMsg(text, kind) {
    if (!el.scannerMsg) return;
    el.scannerMsg.textContent = text;
    el.scannerMsg.className = 'scanner-msg' + (kind ? ' ' + kind : '');
  }

  function onQrDetected(text) {
    const code = QR.parseRoomCode ? QR.parseRoomCode(text) : sanitizeCode(text);
    if (!code) {
      setScannerMsg('That QR code is not a Nearby invite.', 'err');
      return;
    }
    if (el.joinOverlayCode.value === code && state.joining) return;
    el.joinOverlayCode.value = code;
    setScannerMsg('Found room ' + code + ' — joining…', 'ok');
    stopScanner();
    if (el.joinName.value.trim()) Settings.set({ name: el.joinName.value.trim() });
    joinRoom(code);
    setTimeout(() => {
      if (state.inRoom) closeOverlay('joinOverlay');
    }, 400);
  }

  function switchCamera() {
    if (!scanner) {
      scannerFacing = scannerFacing === 'environment' ? 'user' : 'environment';
      startScanner();
      return;
    }
    scannerFacing = scannerFacing === 'environment' ? 'user' : 'environment';
    scanner.facingMode = scannerFacing;
    scanner.stop();
    scanner = null;
    startScanner();
  }

  /* ====================================================================== */
  /* Settings overlay                                                       */
  /* ====================================================================== */

  function fillSettingsForm() {
    const s = Settings.get();
    el.settingName.value = s.name || '';
    el.settingQuality.value = s.quality || 'high';
    el.settingCamera.checked = !!s.camera;
    el.settingMic.checked = !!s.mic;
    el.settingTurnUrl.value = s.turnUrl || '';
    el.settingTurnUser.value = s.turnUser || '';
    el.settingTurnPass.value = s.turnPass || '';
  }

  function wireSettingsForm() {
    const apply = () => {
      Settings.set({
        name: el.settingName.value.trim().slice(0, 24),
        quality: el.settingQuality.value,
        camera: el.settingCamera.checked,
        mic: el.settingMic.checked,
        turnUrl: el.settingTurnUrl.value.trim(),
        turnUser: el.settingTurnUser.value.trim(),
        turnPass: el.settingTurnPass.value.trim(),
      });
      applyIce();
      if (share.stream) {
        // Apply the new bitrate to live senders.
        const m = createMesh();
        m.setLocalStream(share.stream, bitrate());
      }
    };
    [el.settingName, el.settingQuality, el.settingCamera, el.settingMic,
    el.settingTurnUrl, el.settingTurnUser, el.settingTurnPass].forEach((node) => {
      if (node) node.addEventListener('change', apply);
    });
    if (el.settingName) el.settingName.addEventListener('input', apply);
    el.btnResetSettings.addEventListener('click', () => {
      Settings.reset();
      fillSettingsForm();
      applyIce();
    });
  }

  /* ====================================================================== */
  /* Event wiring                                                           */
  /* ====================================================================== */

  function wireEvents() {
    // Home
    el.btnCreate.addEventListener('click', createRoom);
    el.btnScan.addEventListener('click', openJoinOverlay);
    el.joinForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      joinRoom(el.joinCodeInput.value);
    });
    el.joinCodeInput.addEventListener('input', () => {
      const pos = el.joinCodeInput.selectionStart;
      el.joinCodeInput.value = sanitizeCode(el.joinCodeInput.value);
      el.joinCodeInput.setSelectionRange(pos, pos);
    });

    // Top bar
    el.btnSettings.addEventListener('click', () => {
      fillSettingsForm();
      openOverlay('settingsOverlay');
      if (scanner) { stopScanner(); }
    });
    el.brandLink.addEventListener('click', (ev) => {
      if (state.inRoom) {
        ev.preventDefault();
        if (confirm('Leave the room and go back home?')) leaveRoom(true);
      }
    });

    // Room header
    el.roomCodeBtn.addEventListener('click', () => {
      copyText(state.roomCode || '').then((ok) => {
        if (!ok) return;
        el.copyHint.textContent = 'Copied!';
        el.copyHint.classList.add('show');
        setTimeout(() => el.copyHint.classList.remove('show'), 1500);
      });
    });
    el.btnLeave.addEventListener('click', () => leaveRoom(true));
    el.btnShareBar.addEventListener('click', () => {
      showError(el.shareError, '');
      el.linkForm.hidden = true;
      openOverlay('shareOverlay');
    });

    el.btnStopShare.addEventListener('click', () => stopShare(true));

    // QR panel
    el.btnCopyLink.addEventListener('click', () => {
      if (!inviteUrl) return;
      copyText(inviteUrl).then((ok) => toast(ok ? 'Invite link copied' : 'Copy failed', ok ? 'ok' : 'warn'));
    });
    el.btnRefreshQr.addEventListener('click', () => {
      qrShown = true;
      $('qrCanvas').style.display = '';
      el.btnRefreshQr.hidden = true;
      QR.render(el.qrCanvas, inviteUrl);
    });

    // Tabs
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((t) => {
          t.classList.toggle('active', t === tab);
          t.setAttribute('aria-selected', tab === t ? 'true' : 'false');
        });
        const name = tab.dataset.tab;
        $('tab-people').hidden = name !== 'people';
        $('tab-chat').hidden = name !== 'chat';
        if (name === 'chat') {
          unreadChat = 0;
          updateTabCounts();
          renderChat();
          el.chatInput.focus();
        }
      });
    });

    // Chat
    el.chatForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const text = el.chatInput.value.trim();
      if (!text) return;
      send({ type: 'chat', text });
      el.chatInput.value = '';
    });

    // Join overlay
    el.joinOverlayForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (el.joinName.value.trim()) Settings.set({ name: el.joinName.value.trim() });
      joinRoom(el.joinOverlayCode.value);
    });
    el.joinOverlayCode.addEventListener('input', () => {
      el.joinOverlayCode.value = sanitizeCode(el.joinOverlayCode.value);
    });
    el.btnCamSwitch.addEventListener('click', switchCamera);

    // Share picker
    el.optScreen.addEventListener('click', shareScreen);
    el.optCamera.addEventListener('click', shareCamera);
    el.optFile.addEventListener('click', () => el.fileInput.click());
    el.fileInput.addEventListener('change', () => {
      const f = el.fileInput.files && el.fileInput.files[0];
      el.fileInput.value = '';
      shareFile(f);
    });
    el.optLink.addEventListener('click', () => {
      el.linkForm.hidden = false;
      el.linkInput.focus();
    });
    el.linkForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      shareLink(el.linkInput.value.trim());
    });

    // Close buttons / overlay backdrop / Escape
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.close;
        if (id === 'joinOverlay') stopScanner();
        closeOverlay(id);
      });
    });
    ['joinOverlay', 'shareOverlay', 'settingsOverlay', 'viewerOverlay'].forEach((id) => {
      const node = $(id);
      if (!node) return;
      node.addEventListener('mousedown', (ev) => {
        if (ev.target === node) {
          if (id === 'joinOverlay') stopScanner();
          closeOverlay(id);
        }
      });
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      const open = ['viewerOverlay', 'settingsOverlay', 'shareOverlay', 'joinOverlay'].find(isOverlayOpen);
      if (open) {
        if (open === 'joinOverlay') stopScanner();
        closeOverlay(open);
      }
    });

    // Settings form
    wireSettingsForm();

    // Cleanup on unload
    window.addEventListener('beforeunload', () => {
      state.wsClosedByUs = true;
      if (share.stream) {
        share.stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) { /* ignore */ } });
      }
      stopScanner();
      if (state.ws) { try { state.ws.close(); } catch (_) { /* ignore */ } }
    });

    // Page visibility: nothing special; connections persist.
    window.addEventListener('hashchange', handleHash);
  }

  /* ====================================================================== */
  /* Deep links: /room/ABC123  or  ?room=ABC123                             */
  /* ====================================================================== */

  function codeFromLocation() {
    const m = location.pathname.match(/\/room\/([A-Za-z0-9]{4,8})/i);
    if (m) return sanitizeCode(m[1]);
    const q = new URLSearchParams(location.search).get('room');
    return q ? sanitizeCode(q) : null;
  }

  function handleHash() {
    const code = codeFromLocation();
    if (code && !state.inRoom) {
      pendingInviteCode = code;
    }
  }

  let pendingInviteCode = null;

  /* ====================================================================== */
  /* Boot                                                                   */
  /* ====================================================================== */

  function init() {
    fillSettingsForm();
    wireEvents();

    // Apply server-provided TURN to defaults if the user hasn't configured one.
    if (netInfo.turn && !Settings.get().turnUrl) {
      Settings.set({
        turnUrl: Array.isArray(netInfo.turn.urls) ? netInfo.turn.urls[0] : netInfo.turn.urls,
        turnUser: netInfo.turn.username || '',
        turnPass: netInfo.turn.credential || '',
      });
    }

    // Join name field reflects the current display name.
    Settings.onChange((s) => {
      if (el.joinName && !isOverlayOpen('joinOverlay')) el.joinName.value = s.name || '';
    });

    loadInfo().then(() => {
      const code = codeFromLocation();
      if (code) pendingInviteCode = code;
      connectWs();
      if (pendingInviteCode) {
        const c = pendingInviteCode;
        pendingInviteCode = null;
        state.pendingJoinCode = c;
        toast(`Invite detected — joining room ${c}`, 'info');
        // Wait for the WS to be ready, then join automatically.
        const tryJoin = () => {
          if (state.wsReady) {
            joinRoom(c);
          } else {
            setTimeout(tryJoin, 200);
          }
        };
        tryJoin();
      }
    });

    // If the browser served the page from bfcache (back button), the socket may
    // be dead: make sure one is open.
    window.addEventListener('pageshow', (ev) => {
      if (ev.persisted) {
        state.wsReady = false;
        if (!state.ws || state.ws.readyState > 1) connectWs();
      }
    });
  }

  // Debug hook for testing in the console.
  window.__nearby = {
    state, getMesh: () => mesh, send, getShare: () => share,
  };

  document.addEventListener('DOMContentLoaded', init);
})();
