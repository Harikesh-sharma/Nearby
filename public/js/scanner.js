/* Nearby — QR helpers: render (qrcode-generator) + camera scan (BarcodeDetector / jsQR) */
(function () {
  'use strict';

  const JSQR_CDNS = [
    'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js',
    'https://unpkg.com/jsqr@1.4.0/dist/jsQR.js',
  ];

  /* ---------------------------------------------------------------- */
  /* QR rendering (uses the bundled qrcode-generator library)          */
  /* ---------------------------------------------------------------- */

  function drawQr(canvas, text) {
    if (!canvas || typeof qrcode !== 'function') return false;
    try {
      const qr = qrcode(0, 'M');
      qr.addData(String(text));
      qr.make();

      const count = qr.getModuleCount();
      const size = canvas.width; // square canvas
      const quiet = 2; // modules of white border
      const cell = size / (count + quiet * 2);

      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#0b0f1a';

      for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
          if (!qr.isDark(r, c)) continue;
          const x = Math.floor((c + quiet) * cell);
          const y = Math.floor((r + quiet) * cell);
          const x2 = Math.ceil((c + quiet + 1) * cell);
          const y2 = Math.ceil((r + quiet + 1) * cell);
          ctx.fillRect(x, y, x2 - x, y2 - y);
        }
      }
      return true;
    } catch (err) {
      console.warn('[Nearby] QR render failed', err);
      return false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* jsQR lazy loader (fallback when BarcodeDetector is unavailable)   */
  /* ---------------------------------------------------------------- */

  let jsqrPromise = null;
  function loadJsQr() {
    if (window.jsQR) return Promise.resolve(window.jsQR);
    if (jsqrPromise) return jsqrPromise;
    jsqrPromise = new Promise((resolve, reject) => {
      let index = 0;
      const tryNext = () => {
        if (index >= JSQR_CDNS.length) {
          jsqrPromise = null;
          return reject(new Error('Could not load the QR decoder (offline?).'));
        }
        const script = document.createElement('script');
        script.src = JSQR_CDNS[index++];
        script.async = true;
        script.onload = () => (window.jsQR ? resolve(window.jsQR) : tryNext());
        script.onerror = tryNext;
        document.head.appendChild(script);
      };
      tryNext();
    });
    return jsqrPromise;
  }

  /* ---------------------------------------------------------------- */
  /* Scanner                                                           */
  /* ---------------------------------------------------------------- */

  class QrScanner {
    constructor(videoEl, onResult, onStatus) {
      this.video = videoEl;
      this.onResult = onResult || (() => { });
      this.onStatus = onStatus || (() => { });
      this.stream = null;
      this.running = false;
      this.facingMode = 'environment';
      this.detector = null;
      this.raf = 0;
      this.lastResult = '';
      this.lastResultAt = 0;
      this.frameCanvas = document.createElement('canvas');
      this.frameCtx = this.frameCanvas.getContext('2d', { willReadFrequently: true });
    }

    static isSupported() {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    async start(facingMode = 'environment') {
      if (!QrScanner.isSupported()) {
        throw new Error('This browser does not support camera access for scanning.');
      }
      this.facingMode = facingMode;
      this.running = true;
      this.status('Starting camera…', '');

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        });
      } catch (err) {
        if (err && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
          // Retry with any available camera.
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
        } else {
          throw err;
        }
      }
      this.stream = stream;
      this.video.srcObject = stream;
      try { await this.video.play(); } catch (_) { /* autoplay */ }

      this.prepareDetector();
      if (!this.detector) {
        try {
          await loadJsQr();
        } catch (err) {
          // Still show the camera preview; the user can type the code instead.
          this.status('Camera preview on, but QR decoding is unavailable — type the code.', 'err');
          return;
        }
      }

      this.status('Point the camera at the host’s QR code', '');
      this.loop();
    }

    prepareDetector() {
      const BD = window.BarcodeDetector;
      if (!BD) return;
      try {
        if (typeof BD.getSupportedFormats === 'function') {
          BD.getSupportedFormats()
            .then((formats) => {
              if (Array.isArray(formats) && formats.includes('qr_code')) {
                this.detector = this.detector || new BD({ formats: ['qr_code'] });
              }
            })
            .catch(() => { });
        } else {
          this.detector = new BD({ formats: ['qr_code'] });
        }
      } catch (_) {
        this.detector = null;
      }
    }

    async detect(source) {
      if (this.detector) {
        try {
          const codes = await this.detector.detect(source);
          if (codes && codes.length) {
            const value = codes[0].rawValue || codes[0].rawValue;
            if (value) return value;
          }
          return null;
        } catch (_) {
          this.detector = null; // fall through to jsQR
        }
      }
      const fn = window.jsQR;
      if (!fn) return null;
      const v = this.video;
      if (!v.videoWidth || !v.videoHeight) return null;
      // Downscale for speed.
      const w = Math.min(v.videoWidth, 720);
      const h = Math.round((v.videoHeight / v.videoWidth) * w);
      this.frameCanvas.width = w;
      this.frameCanvas.height = h;
      this.frameCtx.drawImage(v, 0, 0, w, h);
      const image = this.frameCtx.getImageData(0, 0, w, h);
      const result = fn(image.data, w, h, { inversionAttempts: 'dontInvert' });
      return result && result.data ? result.data : null;
    }

    loop() {
      if (!this.running) return;
      const tick = async () => {
        if (!this.running) return;
        try {
          const text = await this.detect(this.video);
          if (text) {
            const now = Date.now();
            if (text !== this.lastResult || now - this.lastResultAt > 2500) {
              this.lastResult = text;
              this.lastResultAt = now;
              this.onResult(text);
            }
          }
        } catch (_) {
          /* keep scanning */
        }
        if (this.running) this.raf = requestAnimationFrame(() => { tick(); });
      };
      tick();
    }

    status(message, kind) {
      this.onStatus(message, kind);
    }

    stop() {
      this.running = false;
      cancelAnimationFrame(this.raf);
      if (this.stream) {
        this.stream.getTracks().forEach((t) => t.stop());
        this.stream = null;
      }
      try {
        this.video.srcObject = null;
      } catch (_) { /* ignore */ }
    }
  }

  /**
   * Extract a room code from arbitrary QR text or a plain code.
   * Understands:
   *   ABC123
   *   nearby://join/ABC123
   *   https://host:3000/room/ABC123
   *   https://host:3000/?room=ABC123
   */
  function parseRoomCode(text) {
    if (!text) return null;
    const raw = String(text).trim();
    const clean = (s) => {
      const code = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return code.length >= 4 && code.length <= 8 ? code : null;
    };

    // Direct code
    if (/^[A-Za-z0-9]{4,8}$/.test(raw)) return clean(raw);

    // nearby://join/CODE
    let m = raw.match(/^nearby:\/\/join\/([A-Za-z0-9]{4,8})/i);
    if (m) return clean(m[1]);

    try {
      const url = new URL(raw);
      const segs = url.pathname.split('/').filter(Boolean);
      if (segs.length >= 2 && /^room$/i.test(segs[segs.length - 2])) return clean(segs[segs.length - 1]);
      if (segs.length === 1) m = segs[0].match(/^([A-Za-z0-9]{4,8})$/);
      if (m) return clean(m[1]);
      const q = url.searchParams.get('room') || url.searchParams.get('code');
      if (q) return clean(q);
    } catch (_) { /* not a URL */ }

    return null;
  }

  window.NearbyQR = {
    render: drawQr,
    Scanner: QrScanner,
    parseRoomCode,
    isSupported: () => QrScanner.isSupported(),
  };
})();
