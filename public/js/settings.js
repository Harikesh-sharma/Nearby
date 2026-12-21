/* Nearby — persisted local settings (localStorage) */
(function () {
  'use strict';

  const KEY = 'nearby.settings.v1';

  const DEFAULTS = {
    name: '',
    quality: 'high',
    camera: true,
    mic: true,
    turnUrl: '',
    turnUser: '',
    turnPass: '',
  };

  // Quality presets: capture constraints + encoder bitrates.
  const QUALITY = {
    low: {
      label: '360p · 500 kbps',
      video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } },
      bitrate: 500_000,
    },
    medium: {
      label: '540p · 1 Mbps',
      video: { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 30, max: 30 } },
      bitrate: 1_000_000,
    },
    high: {
      label: '720p · 2 Mbps',
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
      bitrate: 2_000_000,
    },
    hd: {
      label: '1080p · 3.5 Mbps',
      video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } },
      bitrate: 3_500_000,
    },
  };

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return { ...DEFAULTS };
      const parsed = JSON.parse(raw);
      return { ...DEFAULTS, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    } catch (_) {
      return { ...DEFAULTS };
    }
  }

  const state = load();
  const listeners = new Set();

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch (_) {
      /* storage may be unavailable in private mode */
    }
    listeners.forEach((fn) => {
      try { fn({ ...state }); } catch (_) { /* ignore */ }
    });
  }

  function get() { return { ...state }; }
  function set(patch) { Object.assign(state, patch); save(); }
  function reset() { Object.assign(state, DEFAULTS); save(); }
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  function qualityPreset() { return QUALITY[state.quality] || QUALITY.high; }
  function displayName() {
    const n = String(state.name || '').trim().slice(0, 24);
    return n || 'Guest';
  }

  // Default ICE servers for a local Wi-Fi setup. Public STUN is used so that
  // peers on the same LAN can still find each other when one side is behind a
  // client-isolated / NAT'd Wi-Fi AP. A TURN server can be added in Settings.
  function iceServers() {
    const servers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    const url = String(state.turnUrl || '').trim();
    if (url) {
      const entry = { urls: url };
      if (state.turnUser) entry.username = state.turnUser;
      if (state.turnPass) entry.credential = state.turnPass;
      servers.push(entry);
    }
    return servers;
  }

  window.NearbySettings = {
    get, set, reset, onChange,
    qualityPreset, displayName, iceServers,
    QUALITY,
  };
})();
