// A QR code read with the device's camera, for an address field: the browser's own BarcodeDetector where it has one, otherwise
// jsQR (already in site/vendor for recovery codes) on the video's frames, loaded only when a scan starts. Needs a camera and a
// secure page (https, or localhost), so the button shows only where both can be.

export const canScan = () => !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;

// The address in what a QR code holds: a plain address, or a payment link reduced to its address. `liquidnetwork:…?amount=…`,
// EIP-681's `ethereum:pay-0x…@137` or, for a token, `ethereum:<token>@137/transfer?address=<recipient>`, and `ton://transfer/…`.
// Nothing else is taken from a link: the amount and asset are the form's.
export function addressIn(text) {
  const raw = String(text).trim();
  // A token transfer names its recipient as `address`: the start of the link is the token's contract, not the payee.
  const named = new URLSearchParams(raw.split('?')[1] ?? '').get('address');
  if (named) return named.trim();
  const body = raw.replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, '').replace(/^pay-/i, '').split(/[?#]/)[0].split('@')[0];
  return body.split('/').filter(Boolean).pop()?.trim() ?? '';
}

// Opens the camera in a dialog and resolves with the first QR code's text, or null if closed first. `h` is the page's DOM helper.
export function scanQr(h, title = 'Scan a QR code') {
  return new Promise((resolve) => {
    const video = h('video', { class: 'scan-video', autoplay: true, muted: true, playsInline: true });
    const status = h('p', { class: 'note', id: 'scan-status' }, 'Starting the camera…');
    let stream = null;
    let timer = null;
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
      dialog.close();
      dialog.remove();
      resolve(text);
    };
    const dialog = h('dialog', { class: 'scan', id: 'scan' }, h('h3', {}, title), video, status,
      h('button', { class: 'btn quiet', type: 'button', onclick: () => finish(null) }, 'Cancel'));
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    document.body.append(dialog);
    dialog.showModal();

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      } catch (e) {
        status.textContent = e?.name === 'NotAllowedError' ? 'The camera was not allowed. Allow it in the browser, or paste the address.' : `No camera: ${e?.message ?? e}`;
        return;
      }
      if (done) return finish(null);
      video.srcObject = stream;
      status.textContent = 'Point the camera at the QR code.';
      const native = 'BarcodeDetector' in window && (await window.BarcodeDetector.getSupportedFormats?.().catch(() => []))?.includes('qr_code')
        ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
      // jsQR always: the browser's own reader, where there is one, goes first, and jsQR tries what it couldn't read.
      const { jsQR } = await import('../vendor/jsqr.js');
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      let round = 0;
      const look = async () => {
        if (done) return;
        if (video.readyState >= 2 && video.videoWidth) {
          try {
            if (native) {
              const [found] = await native.detect(video);
              if (found?.rawValue) return finish(found.rawValue);
            }
            // 1280 on its longer side, enlarged if the camera gives less: fine enough steps for growing a dotted code's dots.
            const scale = Math.min(2, 1280 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
            // One look a frame, in turn: the picture as it is, then with its light or dark dots grown into squares.
            const variant = VARIANTS[round++ % VARIANTS.length];
            const found = jsQR(variant ? grown(data, width, height, variant) : data, width, height, { inversionAttempts: 'attemptBoth' });
            if (found?.data) return finish(found.data);
          } catch {
            // A frame that can't be read: the next one may.
          }
        }
        timer = setTimeout(look, 150);
      };
      look();
    })();
  });
}

// Wallets often draw a code's modules as separate dots, light on dark or dark on light, which neither jsQR nor ZXing-C++ reads.
// Turned black and white and grown by a few pixels, light or dark, the dots meet as square modules and the code reads: a wallet's
// dotted code (2026-12-02) read at a growth of 3 in a 1280 frame, and at none in a 640 one, whose steps are too coarse. Each is a
// radius in pixels and which to grow.
const VARIANTS = [null, ...[1, 2, 3, 4, 5, 6].flatMap((r) => [{ r, light: true }, { r, light: false }])];

// The frame in grey, its light (or dark) areas grown by `r` pixels each way, as RGBA again for jsQR: a maximum (or minimum) over
// a square, done as two passes of a line.
function grown(data, width, height, { r, light }) {
  const n = width * height;
  const grey = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) grey[i] = (data[i * 4] * 77 + data[i * 4 + 1] * 150 + data[i * 4 + 2] * 29) >> 8;
  // Black or white first, at Otsu's threshold, so a dot's soft edge doesn't grow into a grey that fills the gaps between them.
  const cut = otsu(grey);
  for (let i = 0; i < n; i++) grey[i] = grey[i] > cut ? 255 : 0;
  const pick = light ? Math.max : Math.min;
  const pass = (from, to, along, across, step, stride) => {
    for (let a = 0; a < across; a++) {
      for (let b = 0; b < along; b++) {
        let v = from[a * stride + b * step];
        for (let d = -r; d <= r; d++) {
          const c = b + d;
          if (c >= 0 && c < along) v = pick(v, from[a * stride + c * step]);
        }
        to[a * stride + b * step] = v;
      }
    }
  };
  const rows = new Uint8ClampedArray(n);
  pass(grey, rows, width, height, 1, width);
  const both = new Uint8ClampedArray(n);
  pass(rows, both, height, width, width, 1);
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = both[i];
    out[i * 4 + 3] = 255;
  }
  return out;
}

// The grey level that best splits a picture into two: Otsu's method, from its histogram.
function otsu(grey) {
  const hist = new Array(256).fill(0);
  for (const v of grey) hist[v]++;
  const total = grey.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, cut = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; cut = t; }
  }
  return cut;
}
