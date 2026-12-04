// Reads a static Meet call fixture in a real browser engine. Runs when a
// Playwright Chromium is installed (or CHROMIUM_PATH points at one); the
// reader is plain DOM, so the engine does not have to be Camoufox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { attributeSpeaker } from './attention.mjs';
import { MEET_SELECTORS, MeetActiveSpeakerSource, readMeetSpeakers } from './meet-active-speaker.mjs';

function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const root = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root).filter(name => name.startsWith('chromium_headless_shell-')).sort().reverse()) {
    const binary = join(root, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
    if (existsSync(binary)) return binary;
  }
  return null;
}

const executablePath = chromiumPath();
const fixture = await readFile(new URL('./testdata/meet-call.html', import.meta.url), 'utf8');

test('Meet tiles: speaking participants by label, once each, placeholders dropped', { skip: !executablePath && 'no Chromium installed' }, async t => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(fixture);

  // Raw read: Ada once (grid + spotlight), the agent's tile, no placeholder, no Grace.
  assert.deepEqual(await page.evaluate(readMeetSpeakers, MEET_SELECTORS), ['Ada Lovelace', 'Finn']);

  let clock = 0;
  const source = new MeetActiveSpeakerSource({ selfName: 'Finn', intervalMs: 1, now: () => (clock += 250) });
  const samples = source.start(page)[Symbol.asyncIterator]();
  const next = async () => (await samples.next()).value;

  assert.deepEqual(await next(), { at: 250, speakers: ['Ada Lovelace'] });

  // Grace starts talking over Ada: overlap.
  await page.evaluate(() => document.querySelector('[data-participant-id$="/102"] .IisKdb').classList.add('Oaajhc'));
  assert.deepEqual((await next()).speakers, ['Ada Lovelace', 'Grace Hopper']);

  // Ada stops; only Grace glows.
  await page.evaluate(() => document.querySelectorAll('[data-participant-id$="/101"] .Oaajhc, [data-participant-id$="/101"] .OgVli')
    .forEach(node => node.classList.remove('Oaajhc', 'OgVli')));
  assert.deepEqual((await next()).speakers, ['Grace Hopper']);
  source.stop();
  assert.equal((await samples.next()).done, true);
});

test('a Meet build that renamed the speaking classes reads as nobody, never someone else', { skip: !executablePath && 'no Chromium installed' }, async t => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(fixture);
  const stale = { ...MEET_SELECTORS, speaking: ['.renamedGlow'] };
  assert.deepEqual(await page.evaluate(readMeetSpeakers, stale), []);
});

test('samples feed attribution: one speaker names the turn, overlap stays unknown', () => {
  const samples = [
    { at: 0, speakers: ['Ada Lovelace'] },
    { at: 250, speakers: [] },
    { at: 500, speakers: ['Ada Lovelace'] },
    { at: 750, speakers: ['Ada Lovelace', 'Grace Hopper'] },
    { at: 1000, speakers: ['Grace Hopper'] },
  ];
  assert.equal(attributeSpeaker(samples, 0, 500), 'Ada Lovelace');
  assert.equal(attributeSpeaker(samples, 0, 1000), 'Unknown speaker');
  assert.equal(attributeSpeaker(samples, 1000, 1200), 'Grace Hopper');
  assert.equal(attributeSpeaker(samples, 250, 250), 'Unknown speaker');
});
