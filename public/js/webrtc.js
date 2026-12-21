/* Nearby — WebRTC peer mesh over the room signaling channel */
(function () {
  'use strict';

  /**
   * Full-mesh WebRTC: every pair of peers in a room shares one RTCPeerConnection.
   *
   * Negotiation rules (avoiding offer/answer glare):
   *   - The peer who joins the room LATER creates the offer   (polite = false)
   *   - The peer who was already in the room answers           (polite = true)
   *
   * Reconnection, not re-offering, is used to replace a stream: whenever a
   * peer switches what it is sharing, it simply tears down its connections
   * and the newer peer re-offers. That is reliable across all browsers and
   * avoids tricky multi-track renegotiation.
   */
  class PeerMesh {
    constructor(emit) {
      this.emit = emit || (function () { });
      this.peers = new Map(); // peerId -> entry
      this.localStream = null;
      this.iceServers = [];
      this._bitrate = 2000000;
    }

    setIceConfig(servers) {
      this.iceServers = (servers || []).slice();
    }

    getPeers() {
      return Array.from(this.peers.keys());
    }

    hasPeer(peerId) {
      return this.peers.has(peerId);
    }

    /**
     * Connect to the peers that were already in the room when we joined.
     * We are the newcomer, so we offer; the earlier peer answers (polite).
     */
    async connectTo(peerIds) {
      const list = Array.from(peerIds || []);
      await Promise.all(list.map(async (peerId) => {
        if (!peerId || this.peers.has(peerId)) return;
        const entry = this._create(peerId, /* polite */ false);
        try {
          await this._negotiate(peerId, entry);
        } catch (err) {
          console.warn('[Nearby] connectTo failed', err);
        }
      }));
      this._applyBitrate();
    }

    /** A newer peer joined: remember it; it will send us an offer. */
    acceptPeer(peerId) {
      if (!peerId || this.peers.has(peerId)) return;
      this._create(peerId, /* polite */ true);
    }

    _create(peerId, polite) {
      const pc = new RTCPeerConnection({
        iceServers: this.iceServers,
        iceCandidatePoolSize: 2,
      });
      const entry = {
        pc,
        polite,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        pendingCandidates: [],
        remoteStream: null,
        closed: false,
        streamId: null,
        hasLocalDescription: false,
      };
      this.peers.set(peerId, entry);

      pc.onicecandidate = (ev) => {
        // Ignore events from a closed/replaced PC: its candidates carry the old
        // ufrag and would fail on the remote side's fresh connection.
        if (entry.closed || !ev.candidate) return;
        this.sendSignal(peerId, { candidate: ev.candidate });
      };

      pc.ontrack = (ev) => {
        if (entry.closed) return;
        let stream = entry.remoteStream;
        const incoming = ev.streams && ev.streams[0];
        if (!stream || (incoming && entry.streamId !== incoming.id)) {
          stream = incoming || new MediaStream();
          entry.remoteStream = stream;
          entry.streamId = incoming ? incoming.id : null;
        }
        if (!stream.getTracks().includes(ev.track)) stream.addTrack(ev.track);
        this.emit('remote-stream', { peerId, stream });
      };

      pc.onconnectionstatechange = () => {
        if (entry.closed) return;
        const state = pc.connectionState;
        this.emit('connection-state', { peerId, state });
        if (state === 'failed' && !polite && !entry.closed) {
          try { pc.restartIce(); } catch (_) { /* ignore */ }
        }
      };

      pc.onnegotiationneeded = async () => {
        // Only the offering side negotiates; the polite side waits for offers.
        if (entry.closed || polite) return;
        try { await this._negotiate(peerId, entry); } catch (_) { /* ignore */ }
      };

      if (this.localStream) {
        for (const track of this.localStream.getTracks()) {
          try { pc.addTrack(track, this.localStream); } catch (_) { /* ignore */ }
        }
      }
      // Always negotiate at least one m-line, even before anyone shares: an
      // offer with zero media sections gathers no ICE candidates in Chrome, so
      // the peers would never reach "connected" until the first share. A tiny
      // control data channel keeps the connection live and ready for instant
      // video when a share starts.
      if (!polite) {
        try {
          entry.control = pc.createDataChannel('nearby-control', { ordered: true });
        } catch (_) { /* not supported */ }
      } else {
        pc.ondatachannel = (ev) => {
          if (!entry.closed) entry.control = ev.channel;
        };
      }
      return entry;
    }

    async _negotiate(peerId, entry) {
      if (!entry || entry.closed) return;
      const pc = entry.pc;
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        if (entry.closed || !pc.localDescription) return;
        entry.hasLocalDescription = true;
        this.sendSignal(peerId, { description: pc.localDescription });
      } finally {
        entry.makingOffer = false;
      }
    }

    /** Handle a signal payload relayed by the server. */
    async handleSignal(from, data) {
      if (!from || !data) return;
      let entry = this.peers.get(from);
      const incomingOffer = !!(data.description && data.description.type === 'offer');
      if (!entry) {
        // Unknown: a newcomer is offering to us (we were here first) -> polite.
        entry = this._create(from, true);
      } else if (incomingOffer && !entry.makingOffer) {
        // The remote side called refresh(): its offer starts a brand-new
        // negotiation (fresh PC, new stream). An existing PC cannot adopt it
        // when the m-line layout changed (e.g. data channel first, then video),
        // so drop our old PC here, rebuild as the polite side, and answer.
        this._drop(from);
        entry = this._create(from, true);
      }
      const pc = entry.pc;
      try {
        if (data.description) {
          const desc = data.description;
          if (desc.type === 'answer' && (pc.signalingState !== 'have-local-offer' || !entry.hasLocalDescription)) {
            return; // stale or duplicate answer
          }
          if (desc.type === 'offer' && entry.polite && pc.signalingState !== 'stable') {
            // Glare on the same PC: the polite side rolls back to accept.
            try { await pc.setLocalDescription({ type: 'rollback' }); } catch (_) { /* ignore */ }
          }
          entry.isSettingRemoteAnswerPending = desc.type === 'answer';
          await pc.setRemoteDescription(desc);
          entry.isSettingRemoteAnswerPending = false;

          if (desc.type === 'offer') {
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (!entry.closed && pc.localDescription) {
              entry.hasLocalDescription = true;
              this.sendSignal(from, { description: pc.localDescription });
            }
          }
          // Flush candidates that arrived before the remote description.
          for (const c of entry.pendingCandidates.splice(0)) {
            try { await pc.addIceCandidate(c); } catch (_) { /* ignore */ }
          }
        } else if (data.candidate) {
          if (pc.remoteDescription && pc.remoteDescription.type) {
            try { await pc.addIceCandidate(data.candidate); } catch (_) { /* ignore */ }
          } else {
            entry.pendingCandidates.push(data.candidate);
          }
        }
      } catch (err) {
        console.warn('[Nearby] signal handling error', err);
      }
    }

    /** Set (or clear) the outgoing stream for every current and future peer. */
    setLocalStream(stream, bitrate) {
      this.localStream = stream || null;
      // Keep the bitrate on the mesh, not on the MediaStream: a MediaStream is a
      // host object, so custom props like `stream.__bitrate` don't stick (and
      // throw in strict mode), which silently fell back to the default bitrate.
      if (bitrate) this._bitrate = bitrate;
      this._applyBitrate();
    }

    _applyBitrate() {
      const maxBitrate = this._bitrate || 2000000;
      for (const entry of this.peers.values()) {
        if (entry.closed) continue;
        for (const sender of entry.pc.getSenders()) {
          if (!sender.track || sender.track.kind !== 'video') continue;
          try {
            const params = sender.getParameters();
            if (!params.encodings || !params.encodings.length) params.encodings = [{}];
            params.encodings[0].maxBitrate = maxBitrate;
            sender.setParameters(params).catch(function () { });
          } catch (_) { /* not supported */ }
        }
      }
    }

    /**
     * Give every peer a fresh connection after the local stream changed.
     *
     * `peerIds` is the current roster (everyone else in the room). We drop our
     * old connections and send a brand-new offer to each live peer; the remote
     * side accepts the fresh offer on its existing connection in the stable
     * state (or rolls back/ignores during glare). Works no matter which side
     * switched streams (host or guest) and avoids multi-track renegotiation.
     */
    async refresh(peerIds, bitrate) {
      if (bitrate) this._bitrate = bitrate;
      const live = new Set(peerIds || []);
      for (const id of Array.from(this.peers.keys())) {
        if (!live.has(id)) this.closePeer(id);
      }
      for (const id of live) this._drop(id);
      await this.connectTo(Array.from(live));
      this._applyBitrate();
    }

    _drop(peerId) {
      const entry = this.peers.get(peerId);
      if (!entry) return;
      entry.closed = true;
      try { entry.pc.close(); } catch (_) { /* ignore */ }
      this.peers.delete(peerId);
    }

    closePeer(peerId) {
      if (!this.peers.has(peerId)) return;
      this._drop(peerId);
      this.emit('peer-closed', { peerId });
    }

    closeAll() {
      for (const id of Array.from(this.peers.keys())) this.closePeer(id);
      this.localStream = null;
    }

    sendSignal(peerId, data) {
      this.emit('signal', { to: peerId, data });
    }
  }

  window.NearbyMesh = PeerMesh;
})();
