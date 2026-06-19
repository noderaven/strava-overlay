import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');           // .../web
const data = path.resolve(root, '..', 'testdata');

async function blank(page) {
  return page.evaluate(() => {
    const c = document.getElementById('canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    for (let i = 4; i < d.length; i += 4) if (d[i] !== d[0] || d[i+1] !== d[1] || d[i+2] !== d[2]) return false;
    return true;
  });
}
async function sig(page) {
  return page.evaluate(() => {
    const c = document.getElementById('canvas');
    return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.slice(0, 8000).join(',');
  });
}

test('renders a non-blank poster and reacts to a knob', async ({ page }) => {
  await page.goto('http://127.0.0.1:8099/');
  await page.setInputFiles('#photo', path.join(data, 'big_photo.jpg'));
  await page.setInputFiles('#route', path.join(data, 'big_route.png'));
  await page.fill('#title', 'Smoke Test');
  await page.fill('#pace', '10:26 /MI');
  // wait until the canvas has actually rendered something (segmentation will fail
  // without the model; main.js catches that and renders route-over-runner anyway)
  await expect.poll(() => blank(page), { timeout: 40000, intervals: [500] }).toBe(false);
  const before = await sig(page);
  expect(await page.evaluate(() => document.getElementById('canvas').width)).toBeGreaterThan(100);
  // change a knob -> output must differ
  await page.evaluate(() => { const e = document.getElementById('echoIntensity'); e.value = '2'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForTimeout(1200);
  expect(await sig(page)).not.toBe(before);

  await page.screenshot({ path: '/tmp/smoke_poster.png' });
});
