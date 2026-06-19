// web/segment.worker.js — runs RMBG-2.0 (BiRefNet) in a worker via transformers.js,
// WebGPU→WASM. RMBG-2.0 ONLY (no model fallback) — if it can't load on a visitor's
// machine, the app degrades to no-cutout (route over runner). Self-hosted models only.
//
// OUTPUT TENSOR STRUCTURE (verified with transformers.js v4.2.0):
//   RMBG-2.0: model({ pixel_values, input }) → { alphas: Tensor[1,1,1024,1024] }
//   RMBG-1.4: model({ pixel_values, input }) → { output: Tensor[1,1,1024,1024] }
//   (encoder_forward picks whichever key matches session.inputNames; both float32, 0..1)
//   output[0] → Tensor[1,1024,1024]  (removes batch dim, keeps C=1 + spatial)
//   output[0].mul(255).to('uint8')
//   RawImage.fromTensor(...)  → RawImage 1024×1024, channels=1
//   .resize(W, H)             → RawImage W×H, channels=1
//   matte.data.length === W*H  (single-channel, stride=1)
//
// Dynamic import is intentional: a static import would cause the worker to fail silently
// (never fire onerror) when transformers.min.js is absent, hanging the segment Promise.

const CHAIN = [{ id: 'briaai/RMBG-2.0', dtype: 'fp16' }];
let model = null, processor = null, loadedId = null;
let transformers = null;

async function loadTransformers() {
  if (transformers) return transformers;
  transformers = await import('./assets/transformers.min.js');
  const { env } = transformers;
  env.allowRemoteModels = false;                              // self-hosted only
  env.allowLocalModels = true;                               // required in browser env (defaults false)
  env.localModelPath = new URL('./assets/models/', self.location.href).href;
  env.backends.onnx.wasm.proxy = false;
  // Point onnxruntime-web to vendored WASM files (same-origin, avoids CDN fetch).
  // Use object form with explicit URLs — string (base dir) doesn't work in workers.
  // asyncify variants: support async execution without SharedArrayBuffer requirement
  // (the non-asyncify threaded WASM needs SAB which requires crossOriginIsolated).
  const wasmBase = new URL('./assets/wasm/', self.location.href).href;
  env.backends.onnx.wasm.wasmPaths = {
    mjs:  wasmBase + 'ort-wasm-simd-threaded.asyncify.mjs',
    wasm: wasmBase + 'ort-wasm-simd-threaded.asyncify.wasm',
  };
  return transformers;
}

async function ensureModel() {
  if (model) return loadedId;
  const { AutoModel, AutoProcessor } = await loadTransformers();
  let lastErr;
  // dtype: 'q8' → onnx/model_quantized.onnx (42 MB, much smaller than fp32 167 MB)
  // Probe WebGPU availability before trying it: navigator.gpu exists even in headless
  // Chrome (where requestAdapter() fails). Only use WebGPU if adapter is available.
  // Fall back to WASM (asyncify, works without crossOriginIsolated/SAB).
  let hasWorkingGpu = false;
  if (self.navigator?.gpu) {
    try { hasWorkingGpu = !!(await self.navigator.gpu.requestAdapter()); } catch (_) {}
  }
  const devices = hasWorkingGpu ? ['webgpu', 'wasm'] : ['wasm'];
  for (const entry of CHAIN) {
    for (const device of devices) {
      try {
        model = await AutoModel.from_pretrained(entry.id, { device, dtype: entry.dtype });
        processor = await AutoProcessor.from_pretrained(entry.id);
        loadedId = entry.id;
        return entry.id;
      } catch (e) {
        lastErr = e; model = null; processor = null;
      }
    }
  }
  throw lastErr || new Error('No segmentation model could be loaded');
}

self.onmessage = async (e) => {
  const { imageData } = e.data; // {data, width, height}
  try {
    const id = await ensureModel();
    const { RawImage } = transformers;
    const image = new RawImage(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height, 4);
    const inputs = await processor(image);
    // Build a combined feed so the same call works for both model families:
    //   RMBG-2.0 ONNX input = 'pixel_values', output key = 'alphas'
    //   RMBG-1.4 ONNX input = 'input',         output key = 'output'
    // encoder_forward() does pick(modelFeed, session.inputNames), so each model
    // only picks the key it needs. We expose both keys here.
    const modelFeed = { ...inputs, input: inputs.pixel_values };
    const rawOut = await model(modelFeed);
    // RMBG-2.0 (BiRefNet) emits raw LOGITS; RMBG-1.4 bakes the sigmoid in (0..1).
    // Detect the value range and apply a sigmoid only when needed → 0..1 foreground prob.
    const t = (rawOut.alphas ?? rawOut.output)[0];   // Tensor [1,H,W] (C=1)
    const src = t.data;                               // Float32Array, length H*W
    let tmin = Infinity, tmax = -Infinity;
    for (let i = 0; i < src.length; i++) { const v = src[i]; if (v < tmin) tmin = v; if (v > tmax) tmax = v; }
    const needSigmoid = (tmin < -0.0001 || tmax > 1.0001);
    const u8 = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i++) {
      let p = needSigmoid ? 1 / (1 + Math.exp(-src[i])) : src[i];
      p = p < 0 ? 0 : p > 1 ? 1 : p;
      u8[i] = (p * 255 + 0.5) | 0;
    }
    const dims = t.dims;
    const mh = dims[dims.length - 2], mw = dims[dims.length - 1];
    const matte = new RawImage(u8, mw, mh, 1).resize(imageData.width, imageData.height);
    const alpha = new Uint8Array(imageData.width * imageData.height);
    const stride = matte.channels || 1;
    let amin = 255, amax = 0, asum = 0;
    for (let i = 0; i < alpha.length; i++) { const v = matte.data[i * stride]; alpha[i] = v; if (v < amin) amin = v; if (v > amax) amax = v; asum += v; }
    let amean = asum / alpha.length;
    // A correct foreground matte of a runner is a MINORITY of the frame. A very high
    // mean almost certainly means the matte is inverted (background kept) — flip it.
    let autoInverted = false;
    if (amean > 200) {
      asum = 0; amin = 255; amax = 0;
      for (let i = 0; i < alpha.length; i++) { const v = 255 - alpha[i]; alpha[i] = v; if (v < amin) amin = v; if (v > amax) amax = v; asum += v; }
      amean = asum / alpha.length; autoInverted = true;
    }
    const stats = { tmin: +tmin.toFixed(3), tmax: +tmax.toFixed(3), needSigmoid, autoInverted, amin, amax, amean: +amean.toFixed(1) };
    self.postMessage({ ok: true, modelId: id, alpha, stats }, [alpha.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, error: String((err && err.message) || err) });
  }
};
