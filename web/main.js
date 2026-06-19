// web/main.js — studio orchestration: uploads, segment-once, live preview, export.
import { DEFAULT_KNOBS } from './tokens.js';
import { buildRouteField, renderPoster } from './render.js';
import { createSegmenter } from './segment.js';

const PREVIEW_MAX = 1200;
const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const segmenter = createSegmenter();

const state = {
  photoBitmap: null, routeBitmap: null,
  maskFull: null, maskW: 0, maskH: 0,    // segmentation alpha at photo resolution
  segFailed: false,                      // last segmentation failed → cutout auto-disabled
  knobs: { ...DEFAULT_KNOBS },
  fieldCache: null, fieldKey: '',
};

function setStatus(msg, err = false) { statusEl.textContent = msg; statusEl.classList.toggle('error', err); }
function fields() {
  return ['title', 'location', 'distance', 'time', 'pace', 'gap', 'elev']
    .reduce((o, k) => (o[k] = $(k).value, o), {});
}
function syncKnobReadouts() {
  for (const k of ['routeScale', 'routeTop', 'lineThickness', 'echoIntensity', 'darkness']) $(k + 'V').textContent = state.knobs[k];
}

function previewDims(W, H) {
  const s = Math.min(1, PREVIEW_MAX / Math.max(W, H));
  return { w: Math.max(1, Math.round(W * s)), h: Math.max(1, Math.round(H * s)) };
}

// Resize the full-res segmentation mask to a target W×H (nearest is fine for alpha).
function resizeMask(W, H) {
  if (!state.maskFull) return null;
  if (W === state.maskW && H === state.maskH) return state.maskFull;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = Math.min(state.maskH - 1, (y * state.maskH / H) | 0);
    for (let x = 0; x < W; x++) {
      const sx = Math.min(state.maskW - 1, (x * state.maskW / W) | 0);
      out[y * W + x] = state.maskFull[sy * state.maskW + sx];
    }
  }
  return out;
}

function fieldKey(W, H) { return `${W}x${H}:${state.knobs.routeScale}:${state.knobs.routeTop}`; }

function render(W, H) {
  if (!state.photoBitmap || !state.routeBitmap) return;
  canvas.width = W; canvas.height = H;
  const key = fieldKey(W, H);
  if (key !== state.fieldKey) { state.fieldCache = buildRouteField(state.routeBitmap, W, H, state.knobs); state.fieldKey = key; }
  renderPoster(ctx, {
    photoBitmap: state.photoBitmap, dist: state.fieldCache,
    mask: resizeMask(W, H), fields: fields(), knobs: state.knobs,
  });
}

function renderPreview() {
  if (!state.photoBitmap) return;
  const { w, h } = previewDims(state.photoBitmap.width, state.photoBitmap.height);
  try { render(w, h); setStatus('Ready.'); }
  catch (e) { setStatus(e.message, true); }
}

let raf = 0;
function schedulePreview() { cancelAnimationFrame(raf); raf = requestAnimationFrame(renderPreview); }

async function onPhoto(file) {
  setStatus('Loading photo…');
  state.photoBitmap = await createImageBitmap(file);
  setStatus('Cutting out runner… (first load downloads the model)');
  try {
    const off = new OffscreenCanvas(state.photoBitmap.width, state.photoBitmap.height);
    const octx = off.getContext('2d');
    octx.drawImage(state.photoBitmap, 0, 0);
    const imageData = octx.getImageData(0, 0, off.width, off.height);
    const res = await segmenter.segment(imageData);
    state.maskFull = res.alpha; state.maskW = off.width; state.maskH = off.height;
    // Re-enable the cutout if it had been auto-disabled by a previous failure.
    if (state.segFailed) { state.segFailed = false; state.knobs.cutout = true; $('cutout').checked = true; }
    const s = res.stats;
    setStatus(s
      ? `Runner segmented (${res.modelId}). mask ${s.amin}–${s.amax}, mean ${s.amean}${s.needSigmoid ? ' [sigmoid]' : ''}${s.autoInverted ? ' [auto-inverted]' : ''}`
      : `Runner segmented (${res.modelId}).`);
    console.log('[segment]', res.modelId, res.stats);
  } catch (e) {
    state.maskFull = null; state.segFailed = true; state.knobs.cutout = false; $('cutout').checked = false;
    setStatus('Segmentation unavailable — drawing route over runner. ' + e.message, true);
  }
  schedulePreview();
}

async function onRoute(file) { state.routeBitmap = await createImageBitmap(file); state.fieldKey = ''; schedulePreview(); }

async function download() {
  if (!state.photoBitmap || !state.routeBitmap) { setStatus('Add a photo and a route first.', true); return; }
  setStatus('Rendering full resolution…');
  await document.fonts.ready;                   // guarantee correct fonts in the exported file
  await new Promise((r) => setTimeout(r, 0));    // let "Rendering…" paint before the blocking render
  render(state.photoBitmap.width, state.photoBitmap.height);  // full res
  canvas.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'trail_poster.jpg'; a.click();
    URL.revokeObjectURL(a.href);
    schedulePreview(); // restore preview-res canvas
    setStatus('Downloaded.');
  }, 'image/jpeg', 0.92);
}

// Preload the custom fonts before the first render — font-display:swap would
// otherwise draw the masthead/labels in a fallback face with wrong metrics.
Promise.all([
  document.fonts.load('bold 48px TPDisplay'),
  document.fonts.load('16px TPMono'),
]).catch(() => {}).finally(() => { if (state.photoBitmap) schedulePreview(); });

// wiring
$('photo').addEventListener('change', (e) => e.target.files[0] && onPhoto(e.target.files[0]));
$('route').addEventListener('change', (e) => e.target.files[0] && onRoute(e.target.files[0]));
for (const id of ['title', 'location', 'distance', 'time', 'pace', 'gap', 'elev']) $(id).addEventListener('input', schedulePreview);
for (const id of ['routeScale', 'routeTop', 'lineThickness', 'echoIntensity', 'darkness']) {
  const el = $(id); el.value = DEFAULT_KNOBS[id];
  el.addEventListener('input', () => { state.knobs[id] = parseFloat(el.value); syncKnobReadouts(); schedulePreview(); });
}
$('cutout').addEventListener('change', (e) => { state.knobs.cutout = e.target.checked; schedulePreview(); });
$('invert').addEventListener('change', (e) => { state.knobs.invert = e.target.checked; schedulePreview(); });
$('reset').addEventListener('click', () => {
  state.knobs = { ...DEFAULT_KNOBS };
  for (const id of ['routeScale', 'routeTop', 'lineThickness', 'echoIntensity', 'darkness']) $(id).value = DEFAULT_KNOBS[id];
  $('cutout').checked = true; $('invert').checked = false; state.fieldKey = ''; syncKnobReadouts(); schedulePreview();
});
$('download').addEventListener('click', download);
syncKnobReadouts();

// expose for the smoke test to inject a fake segmenter / drive rendering
window.__studio = { state, render, renderPreview, createSegmenter };
