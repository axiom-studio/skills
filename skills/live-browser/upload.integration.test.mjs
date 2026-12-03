// Real Chromium: live-browser-upload on a file field and on an "Attach"
// button that opens the file picker. Runs when a Chromium build is installed
// (PLAYWRIGHT_CHROMIUM, or Playwright's cache); skipped otherwise.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { LivePage } from './page.mjs';

const require = createRequire(import.meta.resolve('@axiom/live-browser'));
const { chromium } = require('playwright-core');

function chromiumPath() {
  if (process.env.PLAYWRIGHT_CHROMIUM) return process.env.PLAYWRIGHT_CHROMIUM;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cache)) return undefined;
  for (const entry of readdirSync(cache).filter(name => /^chromium-\d+$/.test(name)).sort().reverse()) {
    const path = join(cache, entry, 'chrome-linux64', 'chrome');
    if (existsSync(path)) return path;
  }
  return undefined;
}

const executablePath = chromiumPath();
const skip = executablePath ? false : 'no Chromium build installed';
const html = body => `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
const FORM = html(`<form>
  <label for="resume">Resume</label><input id="resume" type="file">
  <input id="cover" type="file" hidden><button type="button" onclick="document.getElementById('cover').click()">Attach cover letter</button>
  <button type="button">Save draft</button>
</form>`);
// What a file input holds: name and text of its first file.
const FILE_OF = id => `(async () => { const f = document.getElementById('${id}').files[0]; return f ? { name: f.name, text: await f.text() } : null; })()`;

let browser, folder, cv;
before(async () => {
  if (skip) return;
  browser = await chromium.launch({ headless: true, executablePath });
  folder = mkdtempSync(join(tmpdir(), 'live-browser-upload-test-'));
  cv = join(folder, 'cv-sre.docx');
  writeFileSync(cv, 'Kev K, SRE');
});
after(async () => {
  await browser?.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

async function openForm() {
  const page = await browser.newPage();
  await page.setContent(FORM);
  const live = new LivePage(page);
  const snapshot = await live.snapshot();
  const ref = name => snapshot.elements.find(element => element.name === name)?.ref;
  return { page, live, ref };
}

test('a file field gets the file directly', { skip }, async () => {
  const { page, live, ref } = await openForm();
  await live.upload({ target: ref('Resume') }, [cv]);
  assert.deepEqual(await page.evaluate(FILE_OF('resume')), { name: 'cv-sre.docx', text: 'Kev K, SRE' });
  await page.close();
});

test('an attach button\'s file picker is answered with the file', { skip }, async () => {
  const { page, live, ref } = await openForm();
  await live.upload({ target: ref('Attach cover letter') }, [cv]);
  assert.deepEqual(await page.evaluate(FILE_OF('cover')), { name: 'cv-sre.docx', text: 'Kev K, SRE' });
  await page.close();
});

test('a control that opens no file picker is not actionable and attaches nothing', { skip }, async () => {
  const { page, live, ref } = await openForm();
  await assert.rejects(live.upload({ target: ref('Save draft') }, [cv]), error => error.notActionable === true && error.reason === 'No file picker opened');
  assert.equal(await page.evaluate(FILE_OF('resume')), null);
  assert.equal(await page.evaluate(FILE_OF('cover')), null);
  await page.close();
});
