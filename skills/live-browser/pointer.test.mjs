import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserView, screenPoint, VIEWPORT_JS } from './pointer.mjs';

const viewport = { width: 1280, height: 720, scale: 1 };

test('viewport points land on the captured screen below the toolbars, as fractions', () => {
  // 80 px of toolbars above a 720 px viewport on the 1280x800 screen.
  assert.deepEqual(screenPoint({ x: 640, y: 0 }, viewport), { x: 0.5, y: 0.1 });
  assert.deepEqual(screenPoint({ x: 0, y: 720 }, viewport), { x: 0, y: 1 });
  // No point: the viewport's centre (a scroll).
  assert.deepEqual(screenPoint(undefined, viewport), { x: 0.5, y: 0.55 });
  // Zoomed pages: CSS px times the device scale.
  assert.deepEqual(screenPoint({ x: 320, y: 0 }, { width: 640, height: 360, scale: 2 }), { x: 0.5, y: 0.1 });
  // Outside the screen is clamped to its edge.
  assert.deepEqual(screenPoint({ x: 5000, y: -400 }, viewport), { x: 1, y: 0 });
});

test('a point that cannot be placed is dropped', () => {
  assert.equal(screenPoint({ x: 1, y: 1 }, undefined), undefined);
  assert.equal(screenPoint({ x: 1, y: 1 }, 'none'), undefined);
  assert.equal(screenPoint({ x: 1, y: 1 }, { width: 1280, height: 0, scale: 1 }), undefined);
  assert.equal(screenPoint({ x: Number.NaN, y: 1 }, viewport), undefined);
  // A viewport taller than the screen is not the window being captured.
  assert.equal(screenPoint({ x: 1, y: 1 }, { width: 1280, height: 900, scale: 1 }), undefined);
});

test('the viewport script never reads the fingerprinted window or screen sizes', () => {
  assert.doesNotMatch(VIEWPORT_JS, /innerWidth|innerHeight|outerHeight|screen\./);
  assert.doesNotThrow(() => new Function(`return ${VIEWPORT_JS}`));
});

test('a view coalesces updates to the newest frame per interval and keeps an unseen point', async () => {
  const view = new BrowserView({ intervalMs: 40 });
  view.update({ step: 'Open page', url: 'https://example.com/' });
  const controller = new AbortController();
  const frames = [];
  const reading = (async () => {
    for await (const bytes of view.stream({ signal: controller.signal })) frames.push(JSON.parse(bytes));
  })();
  await new Promise(resolve => setTimeout(resolve, 60));
  // A new reader starts with the current view, without a point.
  assert.deepEqual(frames, [{ step: 'Open page', url: 'https://example.com/' }]);
  view.update({ point: { kind: 'click', x: 0.5, y: 0.5, at: 1 } });
  view.update({ title: 'Example' });
  view.update({ point: { kind: 'wave', x: 0, y: 0, at: 2 } });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(frames.slice(1), [{ step: 'Open page', url: 'https://example.com/', title: 'Example',
    point: { kind: 'click', x: 0.5, y: 0.5, at: 1 } }]);
  // An unchanged view sends nothing.
  view.update({ step: 'Open page', title: 'Example' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(frames.length, 2);
  view.close();
  await reading;
});

test('a view sends at most one frame per interval, always the latest', async () => {
  const view = new BrowserView({ intervalMs: 50 });
  const frames = [];
  const reading = (async () => { for await (const bytes of view.stream()) frames.push(JSON.parse(bytes)); })();
  for (let i = 1; i <= 5; i++) view.update({ point: { kind: 'type', x: i / 10, y: 0, at: i } });
  await new Promise(resolve => setTimeout(resolve, 20));
  for (let i = 6; i <= 9; i++) view.update({ point: { kind: 'scroll', x: i / 10, y: 0, at: i } });
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.deepEqual(frames.map(frame => frame.point.at), [5, 9]);
  view.close();
  await reading;
});
