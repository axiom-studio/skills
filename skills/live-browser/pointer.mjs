import { BROWSER_VIDEO_SIZE } from '@axiom/live-browser';

// What viewers of the watch video see the agent do: its step, page and the
// point of its last action. Points are fractions of the whole captured screen
// (Firefox's toolbars included), so they overlay the video directly.

export const POINT_KINDS = Object.freeze(['click', 'type', 'scroll']);
export const VIEW_INTERVAL_MS = 100;

// The page's real viewport in CSS px. Camoufox reports a fingerprint's
// innerWidth/innerHeight and screen, so those are never used; the visual
// viewport and the root element follow the actual window.
export const VIEWPORT_JS = `(() => {
  const view = window.visualViewport;
  const root = document.documentElement;
  return { width: view ? view.width : root.clientWidth, height: view ? view.height : root.clientHeight, scale: window.devicePixelRatio };
})()`;

// Maps a viewport point (CSS px; undefined for the viewport's centre) to the
// captured screen. The window manager maximizes every window without
// decorations, so the viewport spans the screen's width and ends at its
// bottom; the toolbars fill the rest above it. Undefined when unknown.
export function screenPoint(point, viewport, screen = BROWSER_VIDEO_SIZE) {
  const { width, height, scale } = viewport ?? {};
  if (![width, height, scale].every(value => Number.isFinite(value) && value > 0)) return undefined;
  const x = point ? point.x : width / 2;
  const y = point ? point.y : height / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const top = screen.height - height * scale;
  if (top < 0) return undefined;
  const clamp = value => Math.min(1, Math.max(0, value));
  return { x: clamp((x * scale) / screen.width), y: clamp((top + y * scale) / screen.height) };
}

export async function viewportOf(page, timeoutMs = 1000) {
  let timer;
  try {
    return await Promise.race([page.evaluate(VIEWPORT_JS),
      new Promise((_, reject) => { timer = setTimeout(reject, timeoutMs); timer.unref?.(); })]);
  } finally { clearTimeout(timer); }
}

// One browser's view as its viewers follow it. Updates are coalesced: at most
// one frame per interval, always the latest. A frame carries the whole view
// and the newest point not yet sent.
export class BrowserView {
  #state = {}; #point; #streams = new Set(); #timer; #sentAt = -Infinity; #closed = false;
  #intervalMs; #now;

  constructor({ intervalMs = VIEW_INTERVAL_MS, now = Date.now } = {}) {
    this.#intervalMs = intervalMs;
    this.#now = now;
  }

  // fields: step, url, title (strings) and point ({kind, x, y, at}).
  update({ point, ...fields }) {
    if (this.#closed) return;
    let changed = false;
    for (const key of ['step', 'url', 'title']) {
      const value = fields[key];
      if (typeof value === 'string' && value !== this.#state[key]) {
        this.#state[key] = value;
        changed = true;
      }
    }
    if (point && POINT_KINDS.includes(point.kind)) {
      this.#point = point;
      changed = true;
    }
    if (changed) this.#schedule();
  }

  #schedule() {
    if (this.#timer) return;
    const wait = Math.max(0, this.#sentAt + this.#intervalMs - this.#now());
    this.#timer = setTimeout(() => this.#flush(), wait);
    this.#timer.unref?.();
  }

  #flush() {
    this.#timer = undefined;
    this.#sentAt = this.#now();
    const frame = this.#frame(this.#point);
    this.#point = undefined;
    for (const stream of this.#streams) stream.push(frame);
  }

  #frame(point) { return { ...this.#state, ...(point ? { point } : {}) }; }

  // Frames as JSON bytes, starting with the current view, until signal
  // aborts or the view closes. A slow reader gets only the newest frame,
  // keeping a point it has not seen yet; a frame equal to the last is skipped.
  async *stream({ signal } = {}) {
    let pending = Object.keys(this.#state).length ? this.#frame() : undefined;
    let wake, last;
    const stream = {
      push: frame => {
        pending = { ...frame, ...(!frame.point && pending?.point ? { point: pending.point } : {}) };
        wake?.();
      },
      end: () => wake?.(),
    };
    this.#streams.add(stream);
    const abort = () => stream.end();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      while (!this.#closed && !signal?.aborted) {
        if (!pending) {
          await new Promise(resolve => { wake = resolve; });
          wake = undefined;
          continue;
        }
        const frame = JSON.stringify(pending);
        pending = undefined;
        if (frame === last) continue;
        last = frame;
        yield Buffer.from(frame);
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      this.#streams.delete(stream);
    }
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const stream of this.#streams) stream.end();
  }
}
