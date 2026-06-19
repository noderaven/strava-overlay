// web/render.js — Canvas port of trail_poster.py (build_poster + add_overlay).
import { TOKENS, scaled, REF_WIDTH } from './tokens.js';
import { distanceTransform } from './edt.js';
import { detectFooterCutoffRow, opaqueBBox } from './imageutil.js';

// ---------------------------------------------------------------------------
// Route prep + distance field (Task 4)
// ---------------------------------------------------------------------------

// Load the Strava route bitmap, crop its baked-in stats footer, crop to the
// opaque bbox, and scale to targetW. Returns an OffscreenCanvas of just the trace.
export function prepRoute(routeBitmap, targetW) {
  const src = new OffscreenCanvas(routeBitmap.width, routeBitmap.height);
  const sctx = src.getContext('2d');
  sctx.drawImage(routeBitmap, 0, 0);
  const { data, width: w, height: h } = sctx.getImageData(0, 0, src.width, src.height);

  const rowHasAlpha = new Uint8Array(h);
  const alpha = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let any = 0;
    for (let x = 0; x < w; x++) {
      const a = data[(y * w + x) * 4 + 3];
      alpha[y * w + x] = a;
      if (a > 0) any = 1;
    }
    rowHasAlpha[y] = any;
  }
  const cutoff = detectFooterCutoffRow(rowHasAlpha, h);
  if (cutoff < 0) throw new Error('Route PNG has no opaque pixels.');
  for (let y = cutoff + 1; y < h; y++) for (let x = 0; x < w; x++) alpha[y * w + x] = 0;

  const bb = opaqueBBox(alpha, w, h, 30);
  if (!bb) throw new Error('Route PNG has no opaque pixels.');
  const cw = bb.x1 - bb.x0 + 1, ch = bb.y1 - bb.y0 + 1;
  const scale = targetW / cw;
  const outW = Math.max(1, Math.round(cw * scale));
  const outH = Math.max(1, Math.round(ch * scale));

  const out = new OffscreenCanvas(outW, outH);
  const octx = out.getContext('2d');
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(src, bb.x0, bb.y0, cw, ch, 0, 0, outW, outH); // footer rows excluded (bb.y1 <= cutoff)
  return out;
}

// Place the prepared route on a W×H field at the knob position and compute the
// Euclidean distance from every pixel to the route trace. Returns Float32Array(W*H).
export function buildRouteField(routeBitmap, W, H, knobs) {
  const targetW = Math.round(W * knobs.routeScale);
  const route = prepRoute(routeBitmap, targetW);
  const rw = route.width;
  const rx = Math.floor((W - rw) / 2);
  const ry = Math.floor(H * knobs.routeTop);

  const field = new OffscreenCanvas(W, H);
  const fctx = field.getContext('2d');
  fctx.drawImage(route, rx, ry);
  const fdata = fctx.getImageData(0, 0, W, H).data;

  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) mask[i] = fdata[i * 4 + 3] > 0 ? 1 : 0;
  return distanceTransform(mask, W, H);
}

// ---------------------------------------------------------------------------
// Compositing (Task 5) — ports build_poster's treatment + rings + cutout
// ---------------------------------------------------------------------------

// Draws the full poster MINUS the vector overlay. ctx canvas is W×H.
// photoBitmap: ImageBitmap; dist: Float32Array(W*H) from buildRouteField;
// mask: Uint8Array(W*H) segmentation alpha (0..255) or null; knobs: see DEFAULT_KNOBS.
export function renderBase(ctx, { photoBitmap, dist, mask, knobs }) {
  const W = ctx.canvas.width, H = ctx.canvas.height;

  // 1. cinematic treatment (saturation/contrast fixed; brightness = darkness knob)
  ctx.save();
  ctx.filter = `saturate(${TOKENS.PHOTO_SATURATION * 100}%) contrast(${TOKENS.PHOTO_CONTRAST * 100}%) brightness(${knobs.darkness * 100}%)`;
  ctx.drawImage(photoBitmap, 0, 0, W, H);
  ctx.restore();

  // 2. top fade
  const fadeEnd = Math.floor(H * 0.16);
  const grad = ctx.createLinearGradient(0, 0, 0, fadeEnd);
  grad.addColorStop(0, 'rgba(2,5,4,0.47)');
  grad.addColorStop(1, 'rgba(2,5,4,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, fadeEnd);

  // 3. footer band
  const footerTop = Math.floor(H * TOKENS.FOOTER_BAND_FRAC);
  ctx.fillStyle = `rgb(${TOKENS.FOOTER_BG.join(',')})`;
  ctx.fillRect(0, footerTop, W, H - footerTop);

  // snapshot the treated photo for the runner cutout (route passes behind runner)
  const preRoute = ctx.getImageData(0, 0, W, H);

  // 4. rings + outline + line from the distance field
  const img = ctx.getImageData(0, 0, W, H);
  const px = img.data;
  const lc = TOKENS.LINE_COLOR;
  const lineThick = scaled(knobs.lineThickness, W);
  const outline = scaled(TOKENS.LINE_OUTLINE_PX, W);
  const halfThick = Math.max(1, TOKENS.ECHO_HALFTHICK * (W / REF_WIDTH));
  const offs = TOKENS.ECHO_OFFSETS.map((o) => scaled(o, W));

  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const d = dist[i];
    let r = px[p], g = px[p + 1], b = px[p + 2];
    // echo rings: shadow band then bright ring, per offset (matches Python order)
    for (let k = 0; k < offs.length; k++) {
      const op = TOKENS.ECHO_OPACITIES[k] * knobs.echoIntensity;
      if (op <= 0) continue;
      const dt = offs[k];
      if (d > dt - halfThick - 2 && d < dt + halfThick + 2) {
        const sa = op * 0.55; r *= 1 - sa; g *= 1 - sa; b *= 1 - sa;
      }
      if (d > dt - halfThick && d < dt + halfThick) {
        r = lc[0] * op + r * (1 - op); g = lc[1] * op + g * (1 - op); b = lc[2] * op + b * (1 - op);
      }
    }
    // dark outline
    if (d > lineThick && d <= lineThick + outline) { r *= 0.4; g *= 0.4; b *= 0.4; }
    // white route line
    if (d <= lineThick) { r = lc[0]; g = lc[1]; b = lc[2]; }
    px[p] = r; px[p + 1] = g; px[p + 2] = b;
  }
  ctx.putImageData(img, 0, 0);

  // 5. cut the runner back in front of the route
  if (knobs.cutout && mask) {
    const runner = new ImageData(W, H);
    const rd = runner.data, pd = preRoute.data;
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      rd[p] = pd[p]; rd[p + 1] = pd[p + 1]; rd[p + 2] = pd[p + 2]; rd[p + 3] = knobs.invert ? 255 - mask[i] : mask[i];
    }
    const tmp = new OffscreenCanvas(W, H);
    tmp.getContext('2d').putImageData(runner, 0, 0);
    ctx.drawImage(tmp, 0, 0);
  }

  return { footerTop };
}

// ---------------------------------------------------------------------------
// Vector overlay (Task 6) — ports add_overlay
// ---------------------------------------------------------------------------

function font(px, family) { return `${px}px '${family}'`; }

// Draw one line of text with per-character tracking; returns total width.
function drawSpaced(ctx, x, y, text, tracking) {
  let cx = x;
  for (const ch of text) {
    ctx.fillText(ch, cx, y);
    cx += ctx.measureText(ch).width + tracking;
  }
  return cx - x - (text ? tracking : 0);
}
function widthSpaced(ctx, text, tracking) {
  let total = 0;
  for (const ch of text) total += ctx.measureText(ch).width + tracking;
  return text ? total - tracking : 0;
}

const BOLD = 'TPDisplay';  // bold display face (mapped in index.html @font-face)
const MONO = 'TPMono';     // mono label face

// fields: {title, location, distance, time, pace, gap, elev}
export function drawOverlay(ctx, fields, footerTop) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const margin = scaled(80, W);
  const white = '#ffffff';
  ctx.textBaseline = 'top';
  ctx.fillStyle = white;

  // ---- masthead ----
  const mastTop = H < W ? scaled(108, W) : Math.floor(H * 0.028);
  const hair = scaled(2, W);
  const thick = scaled(10, W);
  ctx.fillRect(margin, mastTop, W - 2 * margin, hair);
  const thick1 = mastTop + scaled(16, W);
  ctx.fillRect(margin, thick1, W - 2 * margin, thick);

  const title = (fields.title || 'YOUR RACE').toUpperCase();
  const titleTrack = scaled(24, W);
  ctx.font = font(scaled(135, W), BOLD);
  const tw = widthSpaced(ctx, title, titleTrack);
  const ty = thick1 + scaled(38, W);
  drawSpaced(ctx, (W - tw) / 2, ty, title, titleTrack);
  const titleH = scaled(135, W); // approx cap height for spacing

  const thick2 = ty + titleH + scaled(35, W);
  ctx.fillRect(margin, thick2, W - 2 * margin, thick);
  ctx.fillRect(margin, thick2 + scaled(24, W), W - 2 * margin, hair);

  ctx.font = font(scaled(36, W), MONO);
  ctx.fillStyle = '#e6e6e6';
  const sub = fields.location || 'LOCATION  ·  COORDINATES';
  const subTrack = scaled(4, W);
  const sw = widthSpaced(ctx, sub, subTrack);
  drawSpaced(ctx, (W - sw) / 2, thick2 + scaled(48, W), sub, subTrack);
  ctx.fillStyle = white;

  // ---- corner crosshairs + grid labels ----
  const inset = scaled(90, W);
  const corners = [
    ['A1', inset, Math.floor(H * 0.18)],
    ['A2', W - inset, Math.floor(H * 0.18)],
    ['B1', inset, Math.floor(H * 0.82)],
    ['B2', W - inset, Math.floor(H * 0.82)],
  ];
  const cs = scaled(42, W), ct = Math.max(1, scaled(3, W)), cg = scaled(10, W);
  for (const [, cx, cy] of corners) {
    ctx.fillRect(cx - cs, cy - Math.floor(ct / 2), cs - cg, ct + 1);
    ctx.fillRect(cx + cg, cy - Math.floor(ct / 2), cs - cg, ct + 1);
    ctx.fillRect(cx - Math.floor(ct / 2), cy - cs, ct + 1, cs - cg);
    ctx.fillRect(cx - Math.floor(ct / 2), cy + cg, ct + 1, cs - cg);
    const r = Math.max(1, scaled(3, W));
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
  }
  ctx.font = font(scaled(26, W), MONO);
  for (const [label, cx, cy] of corners) {
    ctx.fillText(label, cx + scaled(50, W), cy - scaled(14, W));
  }

  // ---- north arrow ----
  const nx = Math.floor(W * 0.84), ny = Math.floor(H * 0.30);
  const ah = scaled(80, W), ab = scaled(22, W), aw = Math.max(1, scaled(4, W));
  ctx.lineWidth = aw; ctx.strokeStyle = white;
  ctx.beginPath();
  ctx.moveTo(nx, ny - ah / 2);
  ctx.lineTo(nx - ab, ny + ah / 2);
  ctx.lineTo(nx + ab, ny + ah / 2);
  ctx.closePath(); ctx.stroke();
  ctx.font = font(scaled(40, W), BOLD);
  const nW = ctx.measureText('N').width;
  ctx.fillText('N', nx - nW / 2, ny + ah / 2 + scaled(12, W));

  // ---- footer stats grid ----
  const ruleY = footerTop + scaled(30, W);
  ctx.fillRect(margin, ruleY, W - 2 * margin, thick);
  ctx.fillRect(margin, ruleY + scaled(22, W), W - 2 * margin, hair);

  const keys = [
    ['DISTANCE', fields.distance || '—'],
    ['TIME', fields.time || '—'],
    ['PACE', fields.pace || '—'],
    ['ELEV GAIN', fields.elev || '—'],
  ];
  const gridTop = ruleY + scaled(65, W);
  const colW = Math.floor((W - 2 * margin) / 4);
  const divW = Math.max(1, scaled(3, W));
  for (let i = 1; i < 4; i++) {
    const x = margin + i * colW;
    ctx.fillRect(x - divW, gridTop, 2 * divW, H - scaled(80, W) - gridTop);
  }

  const lblTrack = scaled(6, W);
  for (let i = 0; i < keys.length; i++) {
    const [label, val] = keys[i];
    const cx = margin + i * colW + Math.floor(colW / 2);
    ctx.font = font(scaled(34, W), MONO);
    const lw = widthSpaced(ctx, label, lblTrack);
    drawSpaced(ctx, cx - lw / 2, gridTop + scaled(10, W), label, lblTrack);
    ctx.font = font(scaled(78, W), BOLD);
    const vw = ctx.measureText(val).width;
    ctx.fillText(val, cx - vw / 2, gridTop + scaled(65, W));
    // GAP tucked under PACE
    if (label === 'PACE') {
      const gap = (fields.gap || '').trim();
      if (gap && gap !== '—') {
        ctx.font = font(scaled(40, W), MONO);
        ctx.fillStyle = '#c8c8c8';
        const gt = 'GAP ' + gap;
        const gw = ctx.measureText(gt).width;
        ctx.fillText(gt, cx - gw / 2, gridTop + scaled(160, W));
        ctx.fillStyle = white;
      }
    }
  }
}

// Full render entry point used by main.js and tests.
export function renderPoster(ctx, opts) {
  const { footerTop } = renderBase(ctx, opts);
  drawOverlay(ctx, opts.fields, footerTop);
}
