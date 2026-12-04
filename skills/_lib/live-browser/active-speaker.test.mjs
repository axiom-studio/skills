import test from 'node:test';
import assert from 'node:assert/strict';
import { activeSpeakerSourceFor, pageSpeakerHints } from './active-speaker.mjs';
import { MeetActiveSpeakerSource } from './meet-active-speaker.mjs';
import { cleanSpeakers, PolledSpeakerSource } from './speaker-sampler.mjs';

// A page whose in-page reads return scripted results, one per tick.
function scriptedPage(results) {
  let closed = false;
  const calls = [];
  return {
    calls,
    close() { closed = true; },
    isClosed: () => closed,
    async evaluate(fn, args) {
      calls.push({ fn, args });
      const next = results.shift();
      if (next === undefined) { closed = true; throw new Error('Target page, context or browser has been closed'); }
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

async function collect(iterable, limit = Infinity) {
  const out = [];
  for await (const sample of iterable) {
    out.push(sample);
    if (out.length >= limit) break;
  }
  return out;
}

const read = () => [];

test('the registry picks the reader by exact origin', () => {
  assert.ok(activeSpeakerSourceFor('https://meet.google.com/abc-defg-hij?authuser=0') instanceof MeetActiveSpeakerSource);
  for (const url of ['https://meet.google.com.evil.example/abc', 'http://meet.google.com/abc',
    'https://zoom.us/j/1', 'https://www.google.com/meet', 'not a url', undefined]) {
    assert.equal(activeSpeakerSourceFor(url), null, String(url));
  }
});

test('labels are trimmed, capped and the agent itself is left out', () => {
  assert.deepEqual(cleanSpeakers(['  Ada   Lovelace ', '', null, 'FINN', 'Grace'], 'Finn'), ['Ada Lovelace', 'Grace']);
  assert.equal(cleanSpeakers(['x'.repeat(300)])[0].length, 120);
  // Same label twice is still two people talking at once.
  assert.deepEqual(cleanSpeakers(['Sam', 'Sam']), ['Sam', 'Sam']);
});

test('every tick yields a sample stamped with the clock at read time', async () => {
  let clock = 1000;
  const page = scriptedPage([['Ada'], [], ['Ada', 'Finn'], ['Ada', 'Grace']]);
  const source = new PolledSpeakerSource({ read, args: { t: 1 }, selfName: 'Finn', intervalMs: 1, now: () => (clock += 250) });
  const samples = await collect(source.start(page));
  assert.deepEqual(samples, [
    { at: 1250, speakers: ['Ada'] },
    { at: 1500, speakers: [] },
    { at: 1750, speakers: ['Ada'] },
    { at: 2000, speakers: ['Ada', 'Grace'] },
  ]);
  assert.equal(page.calls[0].fn, read);
  assert.deepEqual(page.calls[0].args, { t: 1 });
});

test('a navigation tick is skipped; other read failures surface', async () => {
  const navigation = scriptedPage([new Error('Execution context was destroyed, most likely because of a navigation'), ['Ada']]);
  const samples = await collect(new PolledSpeakerSource({ read, intervalMs: 1, now: () => 7 }).start(navigation));
  assert.deepEqual(samples, [{ at: 7, speakers: ['Ada'] }]);

  const broken = scriptedPage([new SyntaxError("'[data-x' is not a valid selector")]);
  await assert.rejects(collect(new PolledSpeakerSource({ read, intervalMs: 1 }).start(broken)), SyntaxError);
});

test('a source runs once at a time', () => {
  const source = new PolledSpeakerSource({ read });
  source.start(scriptedPage([]));
  assert.throws(() => source.start(scriptedPage([])), /already started/);
  source.stop();
});

test('stop ends the samples promptly, mid-wait', async () => {
  const page = scriptedPage(Array.from({ length: 100 }, () => ['Ada']));
  const source = new PolledSpeakerSource({ read, intervalMs: 60_000 });
  const iterator = source.start(page)[Symbol.asyncIterator]();
  assert.deepEqual((await iterator.next()).value.speakers, ['Ada']);
  const pending = iterator.next();
  source.stop();
  assert.equal((await pending).done, true);
  assert.equal(page.calls.length, 1);
});

test('page speaker hints stamp samples with the edge clock; a site without a reader gives none', async () => {
  const page = Object.assign(scriptedPage([['Ada Lovelace'], ['You', 'Grace Hopper']]), { url: () => 'https://meet.google.com/abc-defg-hij' });
  const hints = pageSpeakerHints(page, { selfName: 'you', intervalMs: 1 });
  let clock = 40;
  const samples = await collect(hints.start(() => (clock += 20)), 2);
  hints.stop();
  assert.deepEqual(samples, [{ at: 60, speakers: ['Ada Lovelace'] }, { at: 80, speakers: ['Grace Hopper'] }]);
  const other = pageSpeakerHints({ url: () => 'https://zoom.us/j/1' });
  assert.deepEqual(await collect(other.start(() => 0)), []);
  other.stop();
});
