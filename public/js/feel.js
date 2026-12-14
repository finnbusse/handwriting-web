// What makes the sheet feel like paper, around the copied capture view (which already
// records at the full pen rate, draws inside the event handler, ignores the palm and
// asks for a low-latency canvas):
//
//  1. Nothing but ink happens on the sheet: no scrolling, zooming, selecting, call-outs.
//  2. Where the browser cannot draw past the compositor (Safari on the iPad), the stroke
//     is extended by the points the system predicts for the next frame. They are drawn
//     on a layer of their own and replaced with every real point, so they are never
//     recorded and never stay.
import { schemeColors, fuellerWidth } from '../hw/js/capture/ink.js';

const STALE_MS = 60;      // a predicted tail without a following real point disappears

export function installFeel({ sheet, canvas, root, display, settings }) {
  // ---- 1. gestures ----
  const stop = (e) => { if (e.cancelable) e.preventDefault(); };
  for (const type of ['touchstart', 'touchmove', 'touchend']) sheet.addEventListener(type, stop, { passive: false });
  for (const type of ['contextmenu', 'selectstart', 'dragstart']) sheet.addEventListener(type, stop);
  // Safari: pinch and rotate anywhere while the sheet is open would zoom the page under the pen.
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, (e) => { if (document.body.dataset.route === 'erfassen') stop(e); }, { passive: false });
  }
  // A resting palm must not drag the page (rubber band) while the pen writes.
  root.addEventListener('touchmove', stop, { passive: false });

  // ---- 2. predicted tail ----
  const canPredict = typeof PointerEvent !== 'undefined' && 'getPredictedEvents' in PointerEvent.prototype;
  const state = { mode: 'unknown', layer: null, g: null, pointer: null, rect: null, dirty: null, timer: null, drawn: 0 };

  /**
   * 'on' only where predicted points help: the API exists and the browser does not grant a
   * low-latency canvas anyway. Asked on a canvas of its own, never on the writing canvas
   * (whose context the capture view creates with its own attributes).
   */
  function decide() {
    if (state.mode !== 'unknown') return state.mode;
    let lowLatency = false;
    try {
      const probe = document.createElement('canvas');
      probe.width = probe.height = 1;
      lowLatency = !!probe.getContext('2d', { desynchronized: true }).getContextAttributes().desynchronized;
    } catch (_) { /* no attributes: an ordinary canvas */ }
    state.mode = canPredict && !lowLatency ? 'on' : 'off';
    state.lowLatency = lowLatency;
    return state.mode;
  }
  const wanted = () => (settings().predict === 'on' ? canPredict : settings().predict === 'off' ? false : decide() === 'on');

  function layer() {
    if (!state.layer) {
      state.layer = document.createElement('canvas');
      state.layer.className = 'predict-layer';
      state.layer.setAttribute('aria-hidden', 'true');
      canvas.after(state.layer);
      state.g = state.layer.getContext('2d');
    }
    const w = canvas.clientWidth; const h = canvas.clientHeight;
    const dpr = canvas.width && w ? canvas.width / w : (window.devicePixelRatio || 1);
    if (state.layer.width !== canvas.width || state.layer.height !== canvas.height) {
      state.layer.width = canvas.width; state.layer.height = canvas.height;
      state.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    return state.g;
  }

  function clearTail() {
    clearTimeout(state.timer); state.timer = null;
    if (!state.dirty || !state.g) return;
    const d = state.dirty;
    state.g.clearRect(d[0], d[1], d[2] - d[0], d[3] - d[1]);
    state.dirty = null;
  }

  function drawTail(e) {
    const pts = e.getPredictedEvents();
    clearTail();
    if (!pts.length) return;
    const g = layer();
    const d = display();
    const cols = schemeColors(d.scheme);
    const w = d.pen === 'fueller' ? fuellerWidth(d.width, e.pressure || 0.5) : d.width;
    const r = state.rect;
    let x = e.clientX - r.left; let y = e.clientY - r.top;
    let x0 = x; let x1 = x; let y0 = y; let y1 = y;
    g.strokeStyle = d.pen === 'bleistift' ? cols.graphite : cols.ink;
    g.globalAlpha = d.pen === 'bleistift' ? 0.75 : 1;
    g.lineWidth = w; g.lineCap = 'round'; g.lineJoin = 'round';
    g.beginPath(); g.moveTo(x, y);
    for (const p of pts) {
      x = p.clientX - r.left; y = p.clientY - r.top;
      g.lineTo(x, y);
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    g.stroke();
    const m = w + 2;
    state.dirty = [x0 - m, y0 - m, x1 + m, y1 + m];
    state.drawn++;
    state.timer = setTimeout(clearTail, STALE_MS);
  }

  const writing = () => root.dataset.state === 'write' && !root.dataset.mode;
  const accepts = (e) => e.pointerType === 'pen' || (settings().allowFinger && (e.pointerType === 'touch' || e.pointerType === 'mouse'));

  canvas.addEventListener('pointerdown', (e) => {
    if (state.pointer !== null || e.button !== 0 || !accepts(e) || !writing() || !wanted()) return;
    state.pointer = e.pointerId;
    state.rect = canvas.getBoundingClientRect();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId !== state.pointer) return;
    if (e.buttons !== 1 || !writing()) { clearTail(); return; }
    drawTail(e);
  });
  const end = (e) => { if (e.pointerId === state.pointer) { state.pointer = null; clearTail(); } };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(type, end);

  return {
    /** For the pen test and the diagnosis. */
    info: () => ({ canPredict, mode: decide(), lowLatency: !!state.lowLatency, tails: state.drawn }),
  };
}
