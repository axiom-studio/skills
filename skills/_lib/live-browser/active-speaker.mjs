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
