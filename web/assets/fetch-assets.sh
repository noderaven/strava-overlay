#!/usr/bin/env bash
# Fetch the runtime assets that are NOT committed (too large to vendor, and the
# segmentation model is gated). Run from anywhere:
#
#     bash web/assets/fetch-assets.sh
#
# Produces, under web/assets/:
#   transformers.min.js            (transformers.js 4.2.0 bundle)
#   wasm/ort-wasm-simd-threaded.asyncify.{mjs,wasm}   (onnxruntime-web)
#   fonts/tp-display.woff2, fonts/tp-mono.woff2       (from DejaVu TTFs)
#   models/briaai/RMBG-2.0/...     (gated — needs HF_TOKEN + license acceptance)
set -euo pipefail
ASSETS="$(cd "$(dirname "$0")" && pwd)"
cd "$ASSETS"

TFJS_VERSION="4.2.0"

echo "==> transformers.js ${TFJS_VERSION} + onnxruntime-web WASM"
TMP="$(mktemp -d)"
( cd "$TMP" && npm init -y >/dev/null 2>&1 && npm install "@huggingface/transformers@${TFJS_VERSION}" >/dev/null 2>&1 )
cp "$TMP/node_modules/@huggingface/transformers/dist/transformers.min.js" "$ASSETS/transformers.min.js"
mkdir -p "$ASSETS/wasm"
cp "$TMP/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs"  "$ASSETS/wasm/"
cp "$TMP/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm" "$ASSETS/wasm/"
rm -rf "$TMP"

echo "==> Fonts (DejaVu -> woff2; requires: pip install fonttools brotli)"
mkdir -p "$ASSETS/fonts"
DEJAVU="${DEJAVU_DIR:-/usr/share/fonts/truetype/dejavu}"
python3 - "$DEJAVU" <<'PY'
import sys
from fontTools.ttLib import TTFont
src = sys.argv[1]
def conv(s, d):
    f = TTFont(s); f.flavor = 'woff2'; f.save(d); print('  wrote', d)
conv(f'{src}/DejaVuSans-Bold.ttf',     'fonts/tp-display.woff2')
conv(f'{src}/DejaVuSansMono-Bold.ttf', 'fonts/tp-mono.woff2')
PY

echo "==> RMBG-2.0 segmentation model (GATED)"
echo "    Accept the license once at https://huggingface.co/briaai/RMBG-2.0"
: "${HF_TOKEN:?Set HF_TOKEN to a HuggingFace read token — see web/assets/README.md}"
MODEL="$ASSETS/models/briaai/RMBG-2.0"
mkdir -p "$MODEL/onnx"
BASE="https://huggingface.co/briaai/RMBG-2.0/resolve/main"
for f in config.json preprocessor_config.json; do
  curl -fsSL -H "Authorization: Bearer ${HF_TOKEN}" -o "$MODEL/$f" "$BASE/$f"
done
echo "    downloading onnx/model_fp16.onnx (~490 MB)…"
curl -fSL -H "Authorization: Bearer ${HF_TOKEN}" -o "$MODEL/onnx/model_fp16.onnx" "$BASE/onnx/model_fp16.onnx"

echo "==> Done. Assets ready under web/assets/."
