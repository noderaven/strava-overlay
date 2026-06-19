// web/tests/imageutil.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFooterCutoffRow, opaqueBBox } from '../imageutil.js';

test('detectFooterCutoffRow returns last row before a >30px gap', () => {
  const h = 100;
  const rows = new Uint8Array(h);
  for (let y = 10; y <= 40; y++) rows[y] = 1;
  for (let y = 80; y <= 90; y++) rows[y] = 1;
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
  a[1 * w + 2] = 200; a[3 * w + 4] = 100; a[2 * w + 1] = 5;
  assert.deepEqual(opaqueBBox(a, w, h, 30), { x0: 2, y0: 1, x1: 4, y1: 3 });
});

test('opaqueBBox returns null when nothing above threshold', () => {
  assert.equal(opaqueBBox(new Uint8Array(9), 3, 3, 30), null);
});
