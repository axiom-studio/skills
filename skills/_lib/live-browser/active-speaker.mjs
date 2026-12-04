// Picks the active-speaker reader for the page's site. Callers ask by URL and
// get an ActiveSpeakerSource (see speaker-sampler.mjs) or null when the site
// has no reader; a new meeting site is one row here plus its adapter file.
import { MEET_ORIGIN, MeetActiveSpeakerSource } from './meet-active-speaker.mjs';

const SOURCES = new Map([
  [MEET_ORIGIN, options => new MeetActiveSpeakerSource(options)],
]);

// options: { selfName, intervalMs, now } — now() is the clock samples are
// stamped with; the engine edge passes its audio clock.
export function activeSpeakerSourceFor(url, options = {}) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  return SOURCES.get(origin)?.(options) ?? null;
}

// The call edge's SpeakerHints port for one page: samples are stamped with
// the clock the edge passes (its audio clock). A site without a reader gives
// no hints, and the engine labels its turns "Unknown speaker".
export function pageSpeakerHints(page, { selfName = '', intervalMs } = {}) {
  let source;
  return {
    start(clock) {
      source = activeSpeakerSourceFor(page.url(), { selfName, now: clock, ...(intervalMs ? { intervalMs } : {}) });
      return source ? source.start(page) : [];
    },
    stop() { source?.stop(); },
  };
}
