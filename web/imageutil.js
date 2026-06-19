// web/imageutil.js

export function detectFooterCutoffRow(rowHasAlpha, h) {
  const nz = [];
  for (let y = 0; y < h; y++) if (rowHasAlpha[y]) nz.push(y);
  if (nz.length === 0) return -1;
  for (let i = 1; i < nz.length; i++) {
    if (nz[i] - nz[i - 1] > 30) return nz[i - 1];
  }
  return nz[nz.length - 1];
}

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
