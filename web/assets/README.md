# `web/assets/` — runtime assets (not committed)

The browser studio needs four things at runtime that are **gitignored** because they
are large and/or licensed separately. Fetch them with the helper script:

```bash
bash web/assets/fetch-assets.sh
```

| Asset | Path | Source | Notes |
|---|---|---|---|
| transformers.js | `transformers.min.js` | npm `@huggingface/transformers@4.2.0` | ~0.5 MB |
| ONNX Runtime WASM | `wasm/ort-wasm-simd-threaded.asyncify.{mjs,wasm}` | npm `onnxruntime-web` | ~23 MB; asyncify variant runs without `SharedArrayBuffer`/COOP-COEP |
| Fonts | `fonts/tp-display.woff2`, `fonts/tp-mono.woff2` | DejaVu TTFs via `fonttools` | display = DejaVuSans-Bold, mono = DejaVuSansMono-Bold |
| Segmentation model | `models/briaai/RMBG-2.0/onnx/model_fp16.onnx` (+ configs) | Hugging Face `briaai/RMBG-2.0` | **Gated.** ~490 MB. fp16 BiRefNet |

## The model is gated

RMBG-2.0 is published under **BRIA's license** (non-commercial / requires agreeing to
terms). You must fetch it yourself:

1. Sign in to Hugging Face and accept the license at
   <https://huggingface.co/briaai/RMBG-2.0> ("Agree and access repository").
2. Create a **read** token at <https://huggingface.co/settings/tokens>.
3. Export it and run the fetcher:
   ```bash
   export HF_TOKEN=hf_xxxxxxxx
   bash web/assets/fetch-assets.sh
   ```

The token is only used for this one-time download — it is **not** needed at runtime
(the model is served same-origin as a static file). Do not commit it.

## Swapping the model

`web/segment.worker.js` selects the model via its `CHAIN` array (id + dtype). To use a
different BiRefNet/ISNet variant (e.g. RMBG-1.4 q8, ~42 MB, ungated — a much lighter
default), add it there and place its files under `models/<repo>/`.

## Prerequisites

- Node + npm (for the transformers.js / onnxruntime-web copy step)
- `pip install fonttools brotli` (for woff2 generation) — or drop in your own woff2s
- `curl` (for the gated model download)
