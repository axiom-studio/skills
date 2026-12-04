// Google Meet's active-speaker indicator, read from participant tiles.
import { PolledSpeakerSource } from './speaker-sampler.mjs';

export const MEET_ORIGIN = 'https://meet.google.com';

// Every Meet DOM assumption lives here, so a Meet release that breaks reading
// is fixed by editing this table alone. None of it has been checked against a
// signed-in call from this repo; it follows what open meeting bots read.
//  - tile, tileId: `data-participant-id` on each participant tile. A data
//    attribute Meet has kept for years; the most stable entry.
//  - names: tried in order. `span.notranslate` is Google's translate opt-out
//    class (not obfuscated, so stable); `data-self-name` carries the tile's
//    display name as an attribute.
//  - speaking: Meet exposes no ARIA or data attribute for "is speaking", so
//    these are its obfuscated classes for the speaking glow and audio-level
//    animation. They are the fragile part: they change with Meet builds, and a
//    stale class reads as nobody speaking ("Unknown speaker"), never as the
//    wrong person. Meet only animates them with 3+ people in the call.
//  - placeholder: labels Meet shows before a participant's name has loaded.
export const MEET_SELECTORS = Object.freeze({
  tile: '[data-participant-id]',
  tileId: 'data-participant-id',
  names: Object.freeze([
    Object.freeze({ selector: 'span.notranslate' }),
    Object.freeze({ selector: '[data-self-name]', attribute: 'data-self-name' }),
  ]),
  speaking: Object.freeze(['.Oaajhc', '.HX2H7', '.wEsLMd', '.OgVli']),
  placeholder: '^Google Participant \\(|spaces/|devices/',
});

// Runs inside the page; must not reference anything outside its own body.
// Returns the display names of tiles shown as speaking, one per participant.
export function readMeetSpeakers(table) {
  const placeholder = new RegExp(table.placeholder);
  const speaking = tile => table.speaking.some(selector => tile.matches(selector) || tile.querySelector(selector));
  const nameOf = tile => {
    for (const { selector, attribute } of table.names) {
      const node = tile.matches(selector) ? tile : tile.querySelector(selector);
      const name = (attribute ? node?.getAttribute(attribute) : node?.textContent)?.trim();
      if (name && !placeholder.test(name)) return name;
    }
    return '';
  };
  const names = new Map();
  for (const tile of document.querySelectorAll(table.tile)) {
    // A participant can show in several tiles (grid + spotlight); count once.
    const id = tile.getAttribute(table.tileId);
    if (names.has(id) || tile.parentElement?.closest(table.tile) || !speaking(tile)) continue;
    const name = nameOf(tile);
    if (name) names.set(id, name);
  }
  return [...names.values()];
}

export class MeetActiveSpeakerSource extends PolledSpeakerSource {
  constructor({ selectors = MEET_SELECTORS, ...options } = {}) {
    super({ ...options, read: readMeetSpeakers, args: selectors });
  }
}
