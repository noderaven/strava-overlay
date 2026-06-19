# Trail Poster — Client-Side Render Engine (Phase 1)

- **Date:** 2026-05-26
- **Status:** Approved (design) — pending spec review → implementation plan
- **Scope:** Phase 1 of a 3-phase rework. Phases 2 (visual polish) and 3 (export/UX) are out of scope here.

## 1. Context

The current app (`/opt/trail-poster`, served at `https://example.com/strava`) is a Python
stdlib HTTP server that generates a topographic/survey-style trail-running poster from a runner
photo + a transparent Strava route PNG. Generation runs server-side with `rembg`/OpenCV/NumPy and
is memory-heavy — it OOM-killed on large photos on the 1.9 GB box until a 4 GB swapfile was added.

We are reworking it into a **client-side web app with a real-time preview**. The poster is
generated entirely in the visitor's browser; the server only serves static files.

## 2. Goals & Non-goals

**Goals (Phase 1):**
- Reproduce the *current* poster, generated live in the browser, from the same inputs.
- Real-time controls (knobs) that update the preview as you drag.
- Client-side runner segmentation (replaces `rembg`).
- Download the result as JPEG/PNG at full resolution.
- Eliminate server-side image processing (and therefore the OOM risk).

**Non-goals (deferred):**
- Color themes, grain/texture, typography upgrade, map graticule → **Phase 2**.
- Export presets (story/square/print), drag-drop polish, settings persistence → **Phase 3**.
- GPX-driven routes / Strava OAuth → separate directions, not scheduled.
- Pixel-identical parity with the Python output (see Decisions).

## 3. Key decisions

| Decision | Choice | Rationale |
|---|---|---|
| Where it runs | Fully client-side; server serves static files | Real-time UX, zero server CPU/RAM, photos never leave the device |
| Segmentation | RMBG-2.0 (BiRefNet) via transformers.js; WebGPU→WASM; fallback RMBG-2.0 → RMBG-1.4 (ISNet) → "no cutout" | User chose max cutout quality; fallbacks keep it working on weak devices |
| Fidelity | Faithful-but-retuned, not pixel-identical | Canvas ≠ OpenCV math; improving the look is the goal anyway |
| Build tooling | None — static files + ES modules | Matches the current zero-framework ethos; trivial to static-serve |
| Preview vs export | Preview at ~1200px; export at full res | Instant knob feedback even for 24MP photos; bounds memory |
| Segmentation cadence | Once per photo, cached; knobs never re-segment | Segmentation is the only slow step; keeps the knob loop fast |

## 4. Architecture & data flow

Static client-side app. nginx serves HTML/JS/WASM/model/fonts under `/strava/`. No backend
processing. Inputs (photo, route PNG, text fields) stay in the browser.

```
Photo upload ─► segment ONCE (RMBG-2.0 via transformers.js; WebGPU→WASM;
                 fallback to RMBG-1.4, then "no cutout") ─► cache alpha mask
                                                                  │
Knob / text change ─► compose + overlay  ◄── cached photo + mask + route
                        (PREVIEW res ~1200px) ─► live <canvas>
                                                                  
Download ─► re-render the same pipeline at FULL resolution ─► JPEG / PNG
```

Inputs are unchanged from today: runner photo, Strava route overlay PNG, and the text fields
`title, location, distance, time, pace, gap, elev`.

## 5. Render pipeline

The render is a direct port of `trail_poster.py`'s stages onto Canvas 2D.

**Distance-field core (replaces cv2 `dilate` + `distanceTransform`).** Rasterize the resized route
trace to a binary mask, compute one **Euclidean Distance Transform** (Felzenszwalb–Huttenlocher
two-pass, exact, O(n)). From the single distance field `d`:
- white route line = `d ≤ thickness`
- dark outline = `thickness < d ≤ thickness + outline`
- topographic echo rings = bands at `d ≈ offsetₖ ± halfthick`, each at its own opacity

This drives line, outline, and rings from one field, and makes **line thickness** and **echo
intensity** pure threshold/opacity ops (no recompute).

**Stage mapping (Python → Canvas):**
1. Photo treatment → `ctx.filter = 'saturate(78%) contrast(118%) brightness(88%)'` (maps to the
   current `ImageEnhance` factors).
2. Top fade → linear-gradient fill; footer band → `fillRect`.
3. Route prep → load PNG to offscreen canvas; scan alpha rows to detect & crop the Strava stats
   footer (same >30px row-gap rule); crop to opaque bbox; scale to route size.
4. Segment → RMBG alpha matte, cached.
5. Composite → draw treated photo → snapshot as `pre_route` → draw rings/outline/line from `d` →
   draw the runner cutout (treated photo masked by alpha via `destination-in`) back on top, so the
   route passes behind the runner.
6. Overlay → masthead (title drawn char-by-char for letter-spacing + location subtitle), corner
   crosshairs with `A1/A2/B1/B2`, north arrow, footer stats grid (with GAP under PACE). The
   `scaled()` token math (`value * W / REF_WIDTH`) ports verbatim into `tokens.js`.

**Fonts:** bundled woff2 loaded via the FontFace API; rendering awaits `document.fonts.ready` so
text never draws in a fallback face.

**Color/precision:** work in 8-bit sRGB canvas; visually equivalent to the Python float pipeline.

## 6. UI & controls

Dark survey aesthetic preserved. Two panes — controls left, live `<canvas>` right; stacks on mobile.

- **Inputs:** photo + route uploads (with thumbnails), text fields (`title, location, distance,
  time, pace, gap, elev`).
- **Knobs** (sliders w/ live readouts, debounced → preview re-render), with defaults from the
  current design tokens:
  - route scale → `ROUTE_WIDTH_FRAC` (0.72)
  - route vertical position → `ROUTE_TOP_FRAC` (0.095)
  - line thickness → distance-field threshold (≈ `LINE_DILATION_PX` 9, scaled)
  - echo intensity → multiplier on `ECHO_OPACITIES`
  - photo darkness → `PHOTO_BRIGHTNESS` + top-fade strength
  - "cut runner out" toggle (off = current `segment none` look; also the segmentation fallback)
  - "Reset to defaults" button
- **Download:** JPEG + PNG; re-renders at full resolution with a spinner.
- Status line for segmentation progress / errors.

## 7. Error handling & fallbacks

- Segmentation runs in a **Web Worker** (UI never freezes), with a spinner + "first load downloads
  the model" note.
- **Model fallback chain:** RMBG-2.0 → RMBG-1.4 → "no cutout" mode — the app always produces a
  poster even on a weak device/browser or model load failure.
- Blank/invalid route PNG (no opaque pixels) → friendly inline error.
- Download disabled until both photo + route are present.
- Huge photo → preview auto-downscales; full-res export runs in a worker with progress, and caps
  gracefully if the device can't allocate full resolution.

## 8. Testing

- **Unit tests** (ESM, `node:test` — no bundler) for the deterministic core: route footer-crop
  detection, opaque-bbox finder, the distance transform (vs. a brute-force reference on a small
  mask), and the `scaled()` token math.
- **One Playwright smoke test:** load the page, feed a sample photo + route + fields, generate,
  assert the canvas is the right size, non-blank, and that moving a knob changes the output.
  **Segmentation is injectable**, so the test supplies a fixed mask fixture — no multi-hundred-MB
  model download in CI.

## 9. Deployment & ops

End state (Phase 1):
- Static files under `/opt/trail-poster/web/`: `index.html`, `*.js`, and `assets/`
  (ONNX model + onnxruntime WASM + fonts). Assets served same-origin → satisfies the existing
  `default-src 'self'` CSP.
- nginx `/strava/` switches from **proxy** to **`root` static serving**, keeping `auth_basic`
  (youruser) + `X-Robots-Tag: noindex`. **Caching:** HTML/JS `no-cache` (always fresh, nothing
  sensitive cached); immutable model/WASM/fonts get a long `max-age` (they hold no user data).
- `trail-poster.service` is stopped + disabled. The Python `trail_poster.py` CLI stays usable.
- Privileged steps (nginx edit + reload, systemctl disable) are **staged + handed to the user**
  as sudo commands — the host has no passwordless sudo.
- Rollback: the pre-rework app is archived at `backups/trail-poster-app_20260526-202313.tar.gz`.

## 10. File / module layout

```
web/
  index.html        # studio UI
  main.js           # state + orchestration (uploads, knobs, render scheduling)
  render.js         # canvas pipeline: treatment, route prep, EDT, line/outline/rings, composite, overlay
  segment.js        # model wrapper (transformers.js), worker, fallback chain
  tokens.js         # design tokens + scaled() helper (knob/theme-ready)
  edt.js            # Euclidean distance transform (pure, unit-tested)
  assets/           # model + wasm + woff2 fonts (gitignored; fetched/placed at deploy)
tests/
  *.test.mjs        # unit tests (node:test)
  smoke.spec.js     # Playwright smoke test (segmentation mocked)
```

## 11. Risks & open questions

- **RMBG-2.0 weight on mobile:** large model; WebGPU strongly preferred. Mitigated by the fallback
  chain and preview-res strategy. Acceptable per the user's "max quality" choice.
- **Canvas vs OpenCV visual drift:** treatment/feathering won't match exactly; acceptable under the
  faithful-but-retuned decision. We'll eyeball real renders during build.
- **EDT performance at full-res export** for very large canvases — run in a worker; profile.
- **Model hosting size on the box** — confirm disk headroom for the model in `web/assets/`
  (box has ~37 GB free; fine).

## 12. Out of scope (future phases)

Phase 2 (themes, texture, typography, graticule) and Phase 3 (export presets, drag-drop, settings
persistence) build on this engine and get their own specs.
