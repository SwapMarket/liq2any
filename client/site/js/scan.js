// A QR code read with the device's camera, for an address field: the browser's own BarcodeDetector where it has one, otherwise
// jsQR (already in site/vendor for recovery codes) on the video's frames, loaded only when a scan starts. Needs a camera and a
// secure page (https, or localhost), so the button shows only where both can be.

export const canScan = () => !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;

// The address in what a QR code holds: a plain address, or a payment link such as `liquidnetwork:…?amount=…`, reduced to its
// address. Nothing else is taken from the link: the amount and asset are the form's.
export const addressIn = (text) => String(text).trim().replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, '').split(/[?#]/)[0].trim();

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
      const jsQR = native ? null : (await import('../vendor/jsqr.js')).jsQR;
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const look = async () => {
        if (done) return;
        if (video.readyState >= 2 && video.videoWidth) {
          try {
            if (native) {
              const [found] = await native.detect(video);
              if (found?.rawValue) return finish(found.rawValue);
            } else {
              // Scaled down: enough for a QR code at arm's length, and quick on a phone.
              const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
              canvas.width = Math.round(video.videoWidth * scale);
              canvas.height = Math.round(video.videoHeight * scale);
              context.drawImage(video, 0, 0, canvas.width, canvas.height);
              const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
              const found = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
              if (found?.data) return finish(found.data);
            }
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
