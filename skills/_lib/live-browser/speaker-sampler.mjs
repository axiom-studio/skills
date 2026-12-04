// Samples who a meeting page shows as speaking, for the call engine's speaker
// attribution (`speaker {at, speakers[]}` frames, call-engine design §4).
//
// ActiveSpeakerSource, the shape every site adapter has:
//   start(page) → AsyncIterable<{ at: number, speakers: string[] }>
//   stop()      → ends the iterable after the read in flight
//
// Names are display labels read from the page, never identities. Every tick
// yields a sample, also when nobody is shown speaking, so a turn's window
// always has evidence for or against a speaker.
//
// Reading is a page.evaluate per tick rather than an injected observer: it
// leaves no script or listener in the page, survives Meet's SPA re-renders
// without re-injection, and never touches input, so page automation and a
// person's takeover are unaffected.

export const SAMPLE_INTERVAL_MS = 250;
const MAX_LABEL = 120;

const comparable = name => String(name).normalize('NFKC').toLocaleLowerCase('und');

// Navigation replaces the page's document; that tick has nothing to read.
const navigating = error => /execution context was destroyed|navigat|frame (was )?detached/i.test(String(error?.message ?? error));

export function cleanSpeakers(names, selfName = '') {
  const self = comparable(selfName.trim());
  const out = [];
  for (const raw of names) {
    const name = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
    if (!name || (self && comparable(name) === self)) continue;
    // Two participants with the same label stay two speakers: overlap must
    // stay visible to attribution even when the labels collide.
    out.push(name);
  }
  return out;
}

// A source that polls an in-page reader. `read` runs inside the page (it must
// be self-contained); `args` is passed to it and must be serializable.
export class PolledSpeakerSource {
  #read;
  #args;
  #selfName;
  #intervalMs;
  #now;
  #running = false;
  #wake = null;

  constructor({ read, args, selfName = '', intervalMs = SAMPLE_INTERVAL_MS, now = () => Date.now() }) {
    if (typeof read !== 'function') throw new TypeError('read must be an in-page function');
    this.#read = read;
    this.#args = args;
    this.#selfName = selfName;
    this.#intervalMs = intervalMs;
    this.#now = now;
  }

  start(page) {
    if (this.#running) throw new Error('active speaker source already started');
    this.#running = true;
    return this.#samples(page);
  }

  stop() {
    this.#running = false;
    this.#wake?.();
  }

  async *#samples(page) {
    try {
      while (this.#running && !page.isClosed()) {
        const started = Date.now();
        const sample = await this.#sample(page);
        if (!this.#running) return;
        if (sample) yield sample;
        await this.#sleep(this.#intervalMs - (Date.now() - started));
      }
    } finally {
      this.#running = false;
    }
  }

  async #sample(page) {
    // The sample is stamped when the read starts: that is when the page showed it.
    const at = this.#now();
    try {
      const names = await page.evaluate(this.#read, this.#args);
      return { at, speakers: cleanSpeakers(names ?? [], this.#selfName) };
    } catch (error) {
      if (page.isClosed() || navigating(error)) return null;
      throw error;
    }
  }

  #sleep(ms) {
    if (ms <= 0 || !this.#running) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); resolve(); }
      this.#wake = () => { this.#wake = null; done(); };
    });
  }
}
