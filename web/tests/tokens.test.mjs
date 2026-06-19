// web/tests/tokens.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { scaled, REF_WIDTH, TOKENS, DEFAULT_KNOBS } from '../tokens.js';

test('scaled() is identity at REF_WIDTH', () => {
  assert.equal(scaled(78, REF_WIDTH), 78);
});
test('scaled() scales linearly and rounds', () => {
  assert.equal(scaled(78, REF_WIDTH / 2), 39);
  assert.equal(scaled(9, 1280), 5); // 9*0.5=4.5 -> round 5
});
test('scaled() never returns < 1', () => {
  assert.equal(scaled(1, 100), 1);
});
test('tokens + defaults expose expected keys', () => {
  assert.deepEqual(TOKENS.ECHO_OFFSETS, [45, 105, 180, 270, 380]);
  assert.equal(DEFAULT_KNOBS.routeScale, 0.72);
  assert.equal(DEFAULT_KNOBS.cutout, true);
});
