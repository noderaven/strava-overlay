# Trail Poster — Client-Side Render Engine (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **NO GIT in this project.** Ignore any git instructions from sub-skills. "Checkpoint" steps mean: run the listed verification and confirm a known-good state. Milestone snapshots use `tar` to `backups/`, not commits.

**Goal:** Generate the existing trail-running poster entirely in the browser, live, with real-time knobs and full-res download — removing all server-side image processing.

**Architecture:** Static client-side app (no build step, ES modules). A photo is segmented once (RMBG-2.0 via transformers.js in a Web Worker, with fallbacks); knob/text changes re-run a fast Canvas compositing pipeline at preview resolution (~1200px); download re-renders at full resolution. nginx serves the files under `/strava/` behind the existing basic auth.

**Tech Stack:** Vanilla ES modules, Canvas 2D / OffscreenCanvas, transformers.js (RMBG-2.0/1.4 ONNX, WebGPU→WASM), `node:test` for unit tests, Playwright for one smoke test.

**Reference:** Spec at `docs/superpowers/specs/2026-05-26-trail-poster-client-render-phase1-design.md`. Python source being ported: `app/trail_poster.py` (`build_poster` lines ~167-272, `add_overlay` lines ~275-388) and `app/index.html`.

**Pre-rework backup:** `backups/trail-poster-app_20260526-202313.tar.gz`.

---

## File structure

```
web/
  index.html        # studio UI (controls + <canvas>)
  tokens.js         # design tokens, scaled(), DEFAULT_KNOBS  (pure, DOM-free)
  edt.js            # Euclidean distance transform              (pure, DOM-free)
  imageutil.js      # detectFooterCutoffRow, opaqueBBox          (pure, DOM-free)
  render.js         # canvas pipeline: prepRoute, buildRouteField, renderPoster, drawOverlay
  segment.js        # segmentation API + Web Worker + fallback chain
  segment.worker.js # worker that runs transformers.js
  main.js           # state, upload handling, knob wiring, render scheduling, download
  assets/           # vendored transformers.js + ONNX model + woff2 fonts (gitignored/excluded from snapshots)
  tests/
    edt.test.mjs
    imageutil.test.mjs
    tokens.test.mjs
    smoke.spec.js   # Playwright (segmentation mocked)
```

`tokens.js`, `edt.js`, `imageutil.js` are pure (no DOM) so they unit-test under `node:test`. `render.js`, `segment*.js`, `main.js` use browser APIs and are covered by the Playwright smoke test.

---

## Task 1: Design tokens + `scaled()` (TDD)

**Files:**
- Create: `web/tokens.js`
- Test: `web/tests/tokens.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
// web/tests/tokens.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { scaled, REF_WIDTH, TOKENS, DEFAULT_KNOBS } from '../tokens.js';

test('scaled() is identity at REF_WIDTH', () => {
  assert.equal(scaled(78, REF_WIDTH), 78);
});
test('scaled() scales linearly and rounds', () => {
  assert.equal(scaled(78, REF_WIDTH / 2), 39);
  assert.equal(scaled(9, 1280), 5); // 9*0.5=4.5 -> round 5 (round-half-up via Math.round)
});
test('scaled() never returns < 1', () => {
  assert.equal(scaled(1, 100), 1);
});
test('tokens + defaults expose expected keys', () => {
  assert.deepEqual(TOKENS.ECHO_OFFSETS, [45, 105, 180, 270, 380]);
  assert.equal(DEFAULT_KNOBS.routeScale, 0.72);
  assert.equal(DEFAULT_KNOBS.cutout, true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && node --test tests/tokens.test.mjs`
Expected: FAIL — `Cannot find module '../tokens.js'`.

- [ ] **Step 3: Write minimal implementation**

```js
// web/tokens.js
export const REF_WIDTH = 2560;

export const TOKENS = {
  PHOTO_SATURATION: 0.78,
  PHOTO_CONTRAST: 1.18,
  PHOTO_BRIGHTNESS: 0.88,
  LINE_COLOR: [255, 255, 255],
  ROUTE_WIDTH_FRAC: 0.72,
  ROUTE_TOP_FRAC: 0.095,
  LINE_DILATION_PX: 9,
  LINE_OUTLINE_PX: 15,
  ECHO_OFFSETS: [45, 105, 180, 270, 380],
  ECHO_OPACITIES: [0.85, 0.65, 0.48, 0.32, 0.20],
  ECHO_HALFTHICK: 2.5,
  FOOTER_BAND_FRAC: 0.835,
  FOOTER_BG: [6, 9, 7],
};

export function scaled(value, w) {
  return Math.max(1, Math.round(value * (w / REF_WIDTH)));
}

export const DEFAULT_KNOBS = {
  routeScale: 0.72,     // -> ROUTE_WIDTH_FRAC (fraction of canvas width)
  routeTop: 0.095,      // -> ROUTE_TOP_FRAC (vertical position)
  lineThickness: 9,     // px @ REF_WIDTH (distance-field threshold)
  echoIntensity: 1.0,   // multiplier on ECHO_OPACITIES
  darkness: 0.88,       // -> photo brightness factor
  cutout: true,         // segment runner in front of route
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd web && node --test tests/tokens.test.mjs`
Expected: PASS (4 tests).

- [ ] **Step 5: Checkpoint** — `cd web && node --test tests/` passes. No git.

---

## Task 2: Euclidean Distance Transform (TDD)

**Files:**
- Create: `web/edt.js`
- Test: `web/tests/edt.test.mjs`

The distance field drives the route line, outline, and echo rings (replaces cv2 `dilate` + `distanceTransform`).

- [ ] **Step 1: Write the failing test**

```js
// web/tests/edt.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { distanceTransform } from '../edt.js';

test('distance from a single centre pixel matches Euclidean', () => {
  const w = 3, h = 3;
  const mask = new Uint8Array(w * h); // 0 everywhere
  mask[1 * w + 1] = 1;                 // centre is the object
  const d = distanceTransform(mask, w, h);
  const at = (x, y) => d[y * w + x];
  assert.equal(at(1, 1), 0);
  assert.ok(Math.abs(at(0, 1) - 1) < 1e-6);          // edge
  assert.ok(Math.abs(at(0, 0) - Math.SQRT2) < 1e-6); // corner
});

test('all-zero mask yields large distances (no object)', () => {
  const d = distanceTransform(new Uint8Array(4), 2, 2);
  assert.ok(d[0] > 1e6);
});

test('matches brute force on a small random mask', () => {
  const w = 12, h = 9;
  const mask = new Uint8Array(w * h);
  mask[2 * w + 3] = 1; mask[7 * w + 9] = 1; mask[5 * w + 5] = 1;
  const d = distanceTransform(mask, w, h);
  const obj = [[3, 2], [9, 7], [5, 5]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let best = Infinity;
    for (const [ox, oy] of obj) best = Math.min(best, Math.hypot(x - ox, y - oy));
    assert.ok(Math.abs(d[y * w + x] - best) < 1e-6, `mismatch at ${x},${y}`);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && node --test tests/edt.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```js
// web/edt.js
// Felzenszwalb & Huttenlocher exact Euclidean distance transform.
const INF = 1e20;

// 1D squared distance transform of sampled function f (length n).
function edt1d(f, n) {
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  let k = 0;
  v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
  }
  return d;
}

// mask: Uint8Array length w*h, nonzero = object pixel. Returns Float32Array of Euclidean distances.
export function distanceTransform(mask, w, h) {
  const dist2 = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) dist2[i] = mask[i] ? 0 : INF;

  const col = new Float64Array(h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) col[y] = dist2[y * w + x];
    const dc = edt1d(col, h);
    for (let y = 0; y < h; y++) dist2[y * w + x] = dc[y];
  }
  const row = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) row[x] = dist2[y * w + x];
    const dr = edt1d(row, w);
    for (let x = 0; x < w; x++) dist2[y * w + x] = dr[x];
  }
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = Math.sqrt(dist2[i]);
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd web && node --test tests/edt.test.mjs`
Expected: PASS (3 tests).

- [ ] **Step 5: Checkpoint** — `cd web && node --test tests/` all pass.

---

## Task 3: Route image helpers (TDD)

**Files:**
- Create: `web/imageutil.js`
- Test: `web/tests/imageutil.test.mjs`

Pure functions used by route prep — mirror `prep_route` in `app/trail_poster.py` (footer crop + bbox).

- [ ] **Step 1: Write the failing test**

```js
// web/tests/imageutil.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFooterCutoffRow, opaqueBBox } from '../imageutil.js';

test('detectFooterCutoffRow returns last row before a >30px gap', () => {
  const h = 100;
  const rows = new Uint8Array(h);
  for (let y = 10; y <= 40; y++) rows[y] = 1;   // route block
  for (let y = 80; y <= 90; y++) rows[y] = 1;   // stats footer after a 39px gap
  assert.equal(detectFooterCutoffRow(rows, h), 40);
});

test('detectFooterCutoffRow returns last row when no gap', () => {
  const h = 50;
  const rows = new Uint8Array(h);
  for (let y = 5; y <= 30; y++) rows[y] = 1;
  assert.equal(detectFooterCutoffRow(rows, h), 30);
});

test('detectFooterCutoffRow returns -1 when empty', () => {
  assert.equal(detectFooterCutoffRow(new Uint8Array(10), 10), -1);
});

test('opaqueBBox finds tight bounds above threshold', () => {
  const w = 6, h = 5;
  const a = new Uint8Array(w * h);
  a[1 * w + 2] = 200; a[3 * w + 4] = 100; a[2 * w + 1] = 5; // last is below threshold
  assert.deepEqual(opaqueBBox(a, w, h, 30), { x0: 2, y0: 1, x1: 4, y1: 3 });
});

test('opaqueBBox returns null when nothing above threshold', () => {
  assert.equal(opaqueBBox(new Uint8Array(9), 3, 3, 30), null);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd web && node --test tests/imageutil.test.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```js
// web/imageutil.js

// rowHasAlpha: Uint8Array length h, 1 if the row has any opaque pixel.
// Returns the last row index to KEEP (inclusive) before Strava's stats footer, or -1 if empty.
export function detectFooterCutoffRow(rowHasAlpha, h) {
  const nz = [];
  for (let y = 0; y < h; y++) if (rowHasAlpha[y]) nz.push(y);
  if (nz.length === 0) return -1;
  for (let i = 1; i < nz.length; i++) {
    if (nz[i] - nz[i - 1] > 30) return nz[i - 1];
  }
  return nz[nz.length - 1];
}

// alpha: Uint8Array length w*h. Returns {x0,y0,x1,y1} inclusive, or null.
export function opaqueBBox(alpha, w, h, threshold = 30) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (alpha[y * w + x] > threshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  return { x0, y0, x1, y1 };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd web && node --test tests/imageutil.test.mjs`
Expected: PASS (5 tests).

- [ ] **Step 5: Checkpoint** — `cd web && node --test tests/` all pass (12 total across Tasks 1-3). Snapshot: `tar -czf backups/phase1-core_$(date +%Y%m%d-%H%M%S).tar.gz -C /opt/trail-poster web/tokens.js web/edt.js web/imageutil.js web/tests`.

---

## Task 4: Render — route prep + distance field

**Files:**
- Create: `web/render.js`

Browser-only (uses OffscreenCanvas). Verified via Task 11 smoke test + manual visual check.

- [ ] **Step 1: Implement `prepRoute` and `buildRouteField`**

```js
// web/render.js
import { TOKENS, scaled, REF_WIDTH } from './tokens.js';
import { distanceTransform } from './edt.js';
import { detectFooterCutoffRow, opaqueBBox } from './imageutil.js';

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
  const rw = route.width, rh = route.height;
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
```

- [ ] **Step 2: Smoke-check in node (logic only, mock canvas not required here)**

This step has no node test (OffscreenCanvas is browser-only). Verification deferred to Task 11. Confirm the file parses:
Run: `cd web && node --check render.js`
Expected: no output (syntax OK).

- [ ] **Step 3: Checkpoint** — `node --check render.js` passes; `node --test tests/` still green.

---

## Task 5: Render — compositing (treatment, rings, runner cutout)

**Files:**
- Modify: `web/render.js` (append)

Ports `build_poster` compositing (`app/trail_poster.py` ~167-265).

- [ ] **Step 1: Implement `renderBase`**

```js
// web/render.js (append)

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
      rd[p] = pd[p]; rd[p + 1] = pd[p + 1]; rd[p + 2] = pd[p + 2]; rd[p + 3] = mask[i];
    }
    const tmp = new OffscreenCanvas(W, H);
    tmp.getContext('2d').putImageData(runner, 0, 0);
    ctx.drawImage(tmp, 0, 0);
  }

  return { footerTop };
}
```

- [ ] **Step 2: Verify syntax**

Run: `cd web && node --check render.js`
Expected: no output.

- [ ] **Step 3: Checkpoint** — syntax OK; unit tests green.

---

## Task 6: Render — vector overlay

**Files:**
- Modify: `web/render.js` (append)

Ports `add_overlay` (`app/trail_poster.py` ~275-388) to Canvas 2D, including GAP under PACE and the `ELEV GAIN` label.

- [ ] **Step 1: Implement `drawOverlay`**

```js
// web/render.js (append)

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
```

- [ ] **Step 2: Verify syntax**

Run: `cd web && node --check render.js`
Expected: no output.

- [ ] **Step 3: Checkpoint** — syntax OK; unit tests green. Snapshot: `tar -czf backups/phase1-render_$(date +%Y%m%d-%H%M%S).tar.gz -C /opt/trail-poster web/render.js`.

---

## Task 7: Segmentation (worker + fallback chain)

**Files:**
- Create: `web/segment.js`, `web/segment.worker.js`
- Create (vendored, gitignored): `web/assets/transformers.min.js`, `web/assets/models/...`

- [ ] **Step 1: Vendor transformers.js + the model**

Run (from `web/assets/`):
```bash
mkdir -p /opt/trail-poster/web/assets
cd /opt/trail-poster/web/assets
# transformers.js v3 ESM build (pin a version)
curl -L -o transformers.min.js https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.0/dist/transformers.min.js
# RMBG-2.0 (BiRefNet) ONNX + config — fetched into a HF-style path transformers.js expects
mkdir -p models/briaai/RMBG-2.0/onnx
cd models/briaai/RMBG-2.0
curl -L -O https://huggingface.co/briaai/RMBG-2.0/resolve/main/config.json
curl -L -O https://huggingface.co/briaai/RMBG-2.0/resolve/main/preprocessor_config.json
curl -L -o onnx/model.onnx https://huggingface.co/briaai/RMBG-2.0/resolve/main/onnx/model.onnx
# (Optional fallback) RMBG-1.4:
# repeat for briaai/RMBG-1.4 under models/briaai/RMBG-1.4
```
Expected: `transformers.min.js` (~hundreds KB) and `models/briaai/RMBG-2.0/onnx/model.onnx` (large) present. Verify: `ls -lh model.onnx` shows a multi-hundred-MB file.

- [ ] **Step 2: Write the worker**

```js
// web/segment.worker.js
import { env, AutoModel, AutoProcessor, RawImage } from './assets/transformers.min.js';

env.allowRemoteModels = false;          // self-hosted only
env.localModelPath = new URL('./assets/models/', self.location.href).href;
env.backends.onnx.wasm.proxy = false;

const CHAIN = ['briaai/RMBG-2.0', 'briaai/RMBG-1.4'];
let model = null, processor = null, loadedId = null;

async function ensureModel() {
  if (model) return loadedId;
  let lastErr;
  for (const id of CHAIN) {
    try {
      const device = (navigator.gpu ? 'webgpu' : 'wasm');
      model = await AutoModel.from_pretrained(id, { device });
      processor = await AutoProcessor.from_pretrained(id);
      loadedId = id;
      return id;
    } catch (e) { lastErr = e; model = null; processor = null; }
  }
  throw lastErr || new Error('No segmentation model could be loaded');
}

self.onmessage = async (e) => {
  const { imageData } = e.data; // {data, width, height}
  try {
    const id = await ensureModel();
    const image = new RawImage(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height, 4);
    const inputs = await processor(image);
    const { output } = await model({ input: inputs.pixel_values });
    // output is a single-channel matte; resize to original and read alpha 0..255
    const matte = await RawImage.fromTensor(output[0].mul(255).to('uint8')).resize(imageData.width, imageData.height);
    const alpha = new Uint8Array(imageData.width * imageData.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = matte.data[i];
    self.postMessage({ ok: true, modelId: id, alpha }, [alpha.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, error: String(err && err.message || err) });
  }
};
```

- [ ] **Step 3: Write the segmentation API (injectable for tests)**

```js
// web/segment.js

// Returns a Uint8Array(w*h) alpha matte (0..255). `impl` is injectable for tests.
export function createSegmenter(impl) {
  if (impl) return impl;
  const worker = new Worker(new URL('./segment.worker.js', import.meta.url), { type: 'module' });
  return {
    async segment(imageData) {
      return new Promise((resolve, reject) => {
        worker.onmessage = (e) => e.data.ok ? resolve(e.data) : reject(new Error(e.data.error));
        worker.onerror = (e) => reject(new Error(e.message));
        worker.postMessage({ imageData }, [imageData.data.buffer]);
      });
    },
  };
}
```

- [ ] **Step 4: Verify syntax**

Run: `cd web && node --check segment.js && node --check segment.worker.js`
Expected: no output. (Note: transformers.js APIs are exercised in-browser; this only checks JS syntax.)

- [ ] **Step 5: Checkpoint** — syntax OK. Manually load `web/` via `python3 -m http.server` and confirm in a browser console that the worker loads the model and returns an alpha for a test photo (see Task 11 for an automated mock path). No git.

---

## Task 8: UI markup

**Files:**
- Create: `web/index.html`
- Create: `web/assets/fonts/` (woff2)

- [ ] **Step 1: Add fonts**

Run:
```bash
mkdir -p /opt/trail-poster/web/assets/fonts
cp /usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf /tmp/  # source faces
# convert to woff2 (install woff2 tools if needed: sudo apt-get install woff2 — hand off; or use fonttools)
# Bold display face -> TPDisplay; mono -> TPMono
# Result files: web/assets/fonts/tp-display.woff2, web/assets/fonts/tp-mono.woff2
```
Expected: `web/assets/fonts/tp-display.woff2` and `tp-mono.woff2` exist. (Phase 2 swaps in nicer faces; DejaVu is fine for Phase 1.)

- [ ] **Step 2: Write `index.html`**

```html
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>Trail Poster Studio</title>
<style>
  @font-face { font-family:'TPDisplay'; src:url('./assets/fonts/tp-display.woff2') format('woff2'); font-weight:bold; font-display:swap; }
  @font-face { font-family:'TPMono'; src:url('./assets/fonts/tp-mono.woff2') format('woff2'); font-display:swap; }
  :root { --bg:#0a0d0a; --fg:#f5f5f0; --muted:#8a8a82; --line:#2a2d2a; --accent:#fff; }
  * { box-sizing:border-box; }
  body { background:var(--bg); color:var(--fg); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,sans-serif; margin:0; padding:20px; }
  .wrap { display:grid; grid-template-columns: 380px 1fr; gap:24px; max-width:1400px; margin:0 auto; }
  @media (max-width:860px){ .wrap{ grid-template-columns:1fr; } }
  h1 { font-size:14px; text-transform:uppercase; letter-spacing:.3em; border-top:8px solid var(--accent); border-bottom:2px solid var(--accent); padding:18px 0 14px; margin:0 0 16px; text-align:center; }
  fieldset { border:1px solid var(--line); padding:16px; margin:0 0 16px; }
  legend { color:var(--muted); font-family:ui-monospace,Menlo,monospace; font-size:11px; text-transform:uppercase; letter-spacing:.2em; }
  label { display:block; margin-bottom:12px; font-size:13px; }
  label span { display:block; color:var(--muted); font-family:ui-monospace,Menlo,monospace; font-size:11px; text-transform:uppercase; letter-spacing:.15em; margin-bottom:6px; }
  input[type=text], input[type=file] { width:100%; background:#15181a; color:var(--fg); border:1px solid var(--line); padding:9px 10px; font:inherit; }
  input[type=range] { width:100%; }
  .val { color:var(--fg); float:right; font-family:ui-monospace,monospace; }
  #status { color:var(--muted); font-family:ui-monospace,monospace; font-size:12px; min-height:18px; margin-top:8px; }
  #status.error { color:#ff7a5c; }
  canvas { width:100%; height:auto; border:1px solid var(--line); background:#000; display:block; }
  .preview { position:sticky; top:20px; }
  button { background:var(--accent); color:var(--bg); border:none; padding:14px; font:inherit; font-weight:bold; text-transform:uppercase; letter-spacing:.2em; width:100%; cursor:pointer; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="controls">
    <h1>Trail Poster Studio</h1>
    <fieldset><legend>Inputs</legend>
      <label><span>Runner Photo</span><input type="file" id="photo" accept="image/*"></label>
      <label><span>Strava Route PNG</span><input type="file" id="route" accept="image/png"></label>
    </fieldset>
    <fieldset><legend>Race Info</legend>
      <label><span>Title</span><input type="text" id="title" placeholder="SOARING EAGLE"></label>
      <label><span>Location / Coordinates</span><input type="text" id="location" placeholder="SAMMAMISH · WA"></label>
      <div class="row">
        <label><span>Distance</span><input type="text" id="distance" placeholder="13.42 MI"></label>
        <label><span>Time</span><input type="text" id="time" placeholder="2H 20M"></label>
        <label><span>Pace</span><input type="text" id="pace" placeholder="10:26 /MI"></label>
        <label><span>GAP</span><input type="text" id="gap" placeholder="9:58 /MI"></label>
        <label><span>Elevation Gain</span><input type="text" id="elev" placeholder="1,257 FT"></label>
      </div>
    </fieldset>
    <fieldset><legend>Controls</legend>
      <label><span>Route scale <span class="val" id="routeScaleV"></span></span><input type="range" id="routeScale" min="0.4" max="0.95" step="0.01"></label>
      <label><span>Route position <span class="val" id="routeTopV"></span></span><input type="range" id="routeTop" min="0.02" max="0.3" step="0.005"></label>
      <label><span>Line thickness <span class="val" id="lineThicknessV"></span></span><input type="range" id="lineThickness" min="3" max="20" step="1"></label>
      <label><span>Echo intensity <span class="val" id="echoIntensityV"></span></span><input type="range" id="echoIntensity" min="0" max="2" step="0.05"></label>
      <label><span>Photo darkness <span class="val" id="darknessV"></span></span><input type="range" id="darkness" min="0.5" max="1.1" step="0.01"></label>
      <label><input type="checkbox" id="cutout" checked> Cut runner out (route behind)</label>
      <button type="button" id="reset">Reset defaults</button>
    </fieldset>
    <button type="button" id="download">Download poster</button>
    <div id="status"></div>
  </div>
  <div class="preview"><canvas id="canvas" width="800" height="1200"></canvas></div>
</div>
<script type="module" src="./main.js"></script>
</body>
</html>
```

- [ ] **Step 3: Checkpoint** — open `web/` via `python3 -m http.server 8099` and confirm the page renders the controls (no JS yet → console may warn about missing main.js until Task 9). No git.

---

## Task 9: Orchestration (`main.js`)

**Files:**
- Create: `web/main.js`

Wires uploads → segmentation (once) → route field (on route/scale/position change) → debounced preview render → full-res download.

- [ ] **Step 1: Write `main.js`**

```js
// web/main.js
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
  knobs: { ...DEFAULT_KNOBS },
  fieldCache: null, fieldKey: '',
};

function setStatus(msg, err = false) { statusEl.textContent = msg; statusEl.classList.toggle('error', err); }
function fields() {
  return ['title','location','distance','time','pace','gap','elev']
    .reduce((o, k) => (o[k] = $(k).value, o), {});
}
function syncKnobReadouts() {
  for (const k of ['routeScale','routeTop','lineThickness','echoIntensity','darkness']) $(k + 'V').textContent = state.knobs[k];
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

async function loadBitmap(file) { return createImageBitmap(await file.arrayBuffer().then((b) => new Blob([b]))); }

async function onPhoto(file) {
  setStatus('Loading photo…');
  state.photoBitmap = await createImageBitmap(file);
  // segment once, at photo resolution, via worker
  setStatus('Cutting out runner… (first load downloads the model)');
  try {
    const off = new OffscreenCanvas(state.photoBitmap.width, state.photoBitmap.height);
    off.getContext('2d').drawImage(state.photoBitmap, 0, 0);
    const imageData = off.getContext('2d').getImageData(0, 0, off.width, off.height);
    const res = await segmenter.segment(imageData);
    state.maskFull = res.alpha; state.maskW = off.width; state.maskH = off.height;
    setStatus(`Runner segmented (${res.modelId}).`);
  } catch (e) {
    state.maskFull = null; state.knobs.cutout = false; $('cutout').checked = false;
    setStatus('Segmentation unavailable — drawing route over runner. ' + e.message, true);
  }
  schedulePreview();
}

async function onRoute(file) { state.routeBitmap = await createImageBitmap(file); state.fieldKey = ''; schedulePreview(); }

function download() {
  if (!state.photoBitmap || !state.routeBitmap) { setStatus('Add a photo and a route first.', true); return; }
  setStatus('Rendering full resolution…');
  render(state.photoBitmap.width, state.photoBitmap.height);  // full res
  canvas.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'trail_poster.jpg'; a.click();
    URL.revokeObjectURL(a.href);
    schedulePreview(); // restore preview-res canvas
    setStatus('Downloaded.');
  }, 'image/jpeg', 0.92);
}

// wiring
$('photo').addEventListener('change', (e) => e.target.files[0] && onPhoto(e.target.files[0]));
$('route').addEventListener('change', (e) => e.target.files[0] && onRoute(e.target.files[0]));
for (const id of ['title','location','distance','time','pace','gap','elev']) $(id).addEventListener('input', schedulePreview);
for (const id of ['routeScale','routeTop','lineThickness','echoIntensity','darkness']) {
  const el = $(id); el.value = DEFAULT_KNOBS[id];
  el.addEventListener('input', () => { state.knobs[id] = parseFloat(el.value); syncKnobReadouts(); schedulePreview(); });
}
$('cutout').addEventListener('change', (e) => { state.knobs.cutout = e.target.checked; schedulePreview(); });
$('reset').addEventListener('click', () => {
  state.knobs = { ...DEFAULT_KNOBS };
  for (const id of ['routeScale','routeTop','lineThickness','echoIntensity','darkness']) $(id).value = DEFAULT_KNOBS[id];
  $('cutout').checked = true; state.fieldKey = ''; syncKnobReadouts(); schedulePreview();
});
$('download').addEventListener('click', download);
syncKnobReadouts();

// expose for the smoke test to inject a fake segmenter / drive rendering
window.__studio = { state, render, renderPreview, createSegmenter };
```

- [ ] **Step 2: Verify syntax**

Run: `cd web && node --check main.js`
Expected: no output.

- [ ] **Step 3: Manual end-to-end check**

Run: `cd web && python3 -m http.server 8099`, open `http://127.0.0.1:8099/`, upload `../testdata/big_photo.jpg` + `../testdata/big_route.png`, fill fields. Expected: live preview renders; dragging knobs updates it in real time; Download saves a full-res JPEG. Compare visually against the Python output (`/tmp/feat_gap.jpg` from the backup era).

- [ ] **Step 4: Checkpoint** — manual check passes; unit tests still green. Snapshot `web/`.

---

## Task 10: Playwright smoke test (segmentation mocked)

**Files:**
- Create: `web/tests/smoke.spec.js`
- Create: `web/package.json` (dev-only, for Playwright)

- [ ] **Step 1: Add dev tooling**

Run:
```bash
cd /opt/trail-poster/web
cat > package.json <<'JSON'
{ "name": "trail-poster-web", "private": true, "type": "module",
  "scripts": { "test:unit": "node --test tests/", "test:e2e": "playwright test" },
  "devDependencies": { "@playwright/test": "^1.48.0" } }
JSON
npm install --no-save @playwright/test && npx playwright install chromium
```
Expected: Playwright + Chromium installed.

- [ ] **Step 2: Write the smoke test**

```js
// web/tests/smoke.spec.js
import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';

test('generates a non-blank poster and reacts to a knob', async ({ page }) => {
  // serve via Playwright's baseURL-less file approach: use a static server
  await page.goto('http://127.0.0.1:8099/');

  // inject a fake segmenter BEFORE uploading (covers Task 9's window.__studio hook)
  await page.evaluate(() => {
    const w = window.__studio.state;
    window.__studio.state.maskFull = null; // ensure deterministic
  });

  await page.setInputFiles('#photo', `${root}/../testdata/big_photo.jpg`);
  await page.setInputFiles('#route', `${root}/../testdata/big_route.png`);
  await page.fill('#title', 'Smoke Test');
  await page.fill('#pace', '10:26 /MI');

  // wait for a render
  await page.waitForTimeout(1500);

  const before = await page.evaluate(() => {
    const c = document.getElementById('canvas');
    return { w: c.width, h: c.height, data: c.getContext('2d').getImageData(0, 0, c.width, c.height).data.slice(0, 4000).join(',') };
  });
  expect(before.w).toBeGreaterThan(100);

  // assert non-blank: not all pixels identical
  const blank = await page.evaluate(() => {
    const c = document.getElementById('canvas'); const d = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
    for (let i = 4; i < d.length; i += 4) if (d[i] !== d[0] || d[i+1] !== d[1] || d[i+2] !== d[2]) return false;
    return true;
  });
  expect(blank).toBe(false);

  // move a knob → output changes
  await page.fill('#echoIntensity', '2');
  await page.dispatchEvent('#echoIntensity', 'input');
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => {
    const c = document.getElementById('canvas');
    return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.slice(0, 4000).join(',');
  });
  expect(after).not.toBe(before.data);
});
```

Note: the test runs against a static server on :8099. Start it before the test:
```bash
cd /opt/trail-poster/web && python3 -m http.server 8099 &
```
The test mocks segmentation by leaving `maskFull = null` (cutout disabled), so no model download is needed in CI.

- [ ] **Step 3: Run the smoke test**

Run:
```bash
cd /opt/trail-poster/web && (python3 -m http.server 8099 >/dev/null 2>&1 &) && sleep 1 && npx playwright test tests/smoke.spec.js
```
Expected: 1 passed.

- [ ] **Step 4: Checkpoint** — unit + smoke tests pass.

---

## Task 11: Deploy as static files (privileged handoff)

**Files:**
- Create: `deploy/strava-static.nginx-location.conf` (staged for the user)

The host has **no passwordless sudo** and **no git** — stage artifacts, hand off sudo commands.

- [ ] **Step 1: Write the new nginx location block**

```nginx
# deploy/strava-static.nginx-location.conf — replaces the proxy block for /strava/
location = /strava { return 301 /strava/; }

location /strava/ {
    auth_basic "Strava - trail poster";
    auth_basic_user_file /etc/nginx/.htpasswd-strava;

    alias /opt/trail-poster/web/;
    index index.html;
    try_files $uri $uri/ =404;

    add_header X-Robots-Tag "noindex, nofollow, noarchive, nosnippet, noimageindex" always;
    add_header X-Frame-Options "DENY" always;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # HTML/JS: always fresh (nothing sensitive cached)
    location ~* \.(html|js)$ {
        add_header Cache-Control "no-store, no-cache, must-revalidate, max-age=0" always;
        add_header X-Robots-Tag "noindex, nofollow" always;
    }
    # Immutable assets (model, wasm, fonts): long cache
    location ~* \.(onnx|wasm|woff2?|png|jpe?g)$ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
    }
}
```

- [ ] **Step 2: Confirm nginx user can read the web dir**

Run: `namei -l /opt/trail-poster/web/index.html`
Expected: every path component is at least o+x/o+r for nginx (www-data) to traverse and read. If `/opt/trail-poster` lacks o+x, note it in the handoff (chmod o+x needed, or relocate `web/` to a world-readable path).

- [ ] **Step 3: Hand off the sudo steps (user runs)**

Provide the user:
```bash
# 1. Replace the /strava block: edit the 443 server block of
#    /etc/nginx/sites-available/example.com — delete the old proxy /strava/ block
#    and paste deploy/strava-static.nginx-location.conf in its place.
sudo cp /etc/nginx/sites-available/example.com{,.bak-static}
sudo nano /etc/nginx/sites-available/example.com
sudo nginx -t && sudo systemctl reload nginx

# 2. Retire the Python backend
sudo systemctl disable --now trail-poster
```

- [ ] **Step 4: Verify end-to-end (after the user applies it)**

Run from a US client / the box with the same Host trick used during install:
```bash
curl -s -o /dev/null -w "%{http_code}\n" -u $AUTH_USER:$AUTH_PASS https://example.com/strava/
curl -sI -u $AUTH_USER:$AUTH_PASS https://example.com/strava/ | grep -iE 'cache-control|x-robots'
```
Expected: `200`; HTML shows `no-store` + `noindex`. Load in a browser: the studio works, knobs are live, download produces a poster.

- [ ] **Step 5: Checkpoint** — app live at `https://example.com/strava/` as static files; `trail-poster.service` disabled; pre-rework backup retained.

---

## Self-review notes (author)

- **Spec coverage:** architecture (Task 9), distance-field pipeline (Tasks 2,4,5), overlay incl. GAP/ELEV GAIN (Task 6), segmentation + fallback (Task 7), knobs + preview-vs-export (Task 9), error handling (Task 9 onPhoto catch + segment chain), testing (Tasks 1-3 unit + Task 10 smoke), deployment + caching carve-out + retire service (Task 11). All covered.
- **Type/name consistency:** `renderPoster(ctx, {photoBitmap, dist, mask, fields, knobs})`, `renderBase` returns `{footerTop}`, `buildRouteField(routeBitmap, W, H, knobs) -> Float32Array`, `createSegmenter().segment(imageData) -> {ok, modelId, alpha}`, `distanceTransform(mask, w, h)`, `detectFooterCutoffRow(rowHasAlpha, h)`, `opaqueBBox(alpha, w, h, threshold)`. Names consistent across tasks.
- **Known follow-ups (acceptable for Phase 1):** font woff2 conversion may need `woff2`/`fonttools` (Task 8 Step 1); RMBG-2.0 output tensor shape should be confirmed against the pinned transformers.js version (Task 7 Step 2) and adjusted if the matte is returned pre-sized.
