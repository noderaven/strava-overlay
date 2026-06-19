// web/tests/edt.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { distanceTransform } from '../edt.js';

test('distance from a single centre pixel matches Euclidean', () => {
  const w = 3, h = 3;
  const mask = new Uint8Array(w * h);
  mask[1 * w + 1] = 1;
  const d = distanceTransform(mask, w, h);
  const at = (x, y) => d[y * w + x];
  assert.equal(at(1, 1), 0);
  assert.ok(Math.abs(at(0, 1) - 1) < 1e-6);
  assert.ok(Math.abs(at(0, 0) - Math.SQRT2) < 1e-6);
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
