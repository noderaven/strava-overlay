// web/edt.js
// Felzenszwalb & Huttenlocher exact Euclidean distance transform.
const INF = 1e20;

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
