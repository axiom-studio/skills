# @axiom/live-browser

Shared Node runtime for Skills that run a live, watchable browser. It is not a
Skill itself (no manifest or image); Skills depend on it with
`"@axiom/live-browser": "file:../_lib/live-browser"` plus `install-links=true`
in their `.npmrc`, and their Dockerfile copies it to the same relative path
(the Docker build context is the repository root).

| Module | Purpose |
| --- | --- |
| `camoufox-browser.mjs` | Camoufox persistent-context launch on a private display with per-browser PulseAudio devices, site isolation and loopback WebRTC prefs, the slot proxy (`LIVE_BROWSER_SLOT_PROXY`) or the tenant's proxy list; stale profile lock cleanup and a stable per-profile fingerprint. |
| `playwright-guard.mjs` | Keeps the runtime up when playwright-core's Firefox network code throws on a request that finished without a response (a refused TURN-over-TLS channel); every other uncaught error still ends the process. |
| `browser-video.mjs`, `browser-desktop.mjs` | Private Xvfb display (1280x800), ffmpeg x11grab → WebM/VP8, window manager. |
| `browser-rfb.mjs`, `browser-desktop-input.mjs`, `browser-human-view.mjs` | Lease-holder desktop (x11vnc over a Unix socket) and human input. |
| `browser-control.mjs` | Lease/queue: automation vs. human, optional pause-on-expiry. |
| `browser-handoff.mjs` | Status, claim (also while automating), input, resume, cancel, lease video and lease-free `watch`. |
| `browser-intervention.mjs` | Handoff reasons and summaries; DOM detection of codes and challenges. |
| `browser-authorizer.mjs` | Verifies each human command with Cortex (`sessions/{id}/authorize`); session-less profile commands with `profile/authorize`. |
| `browser-session.mjs` | Cortex browser-session client: register/extend/revoke and handoff notice. |
| `browser-profile.mjs` | The owner's Camoufox profile in the runtime's slot (`/tmp/profile`, restored and saved by the browser pool): exclusive FIFO lease (one browser per profile), visited top-level sites (eTLD+1) for the saved sign-ins list, status and forget. |
| `browser-grpc.mjs`, `browser-video-rpc.mjs`, `browser-control.proto` | `axiom.browser.v1.BrowserControlService` (Control, Video, Desktop, Events). |
| `call-edge.mjs`, `call-engine-socket.mjs`, `audio.mjs`, `bridge.mjs` | The browser's end of a call in the server call engine (see PROTOCOL): page audio (PulseAudio sink monitor, 16 kHz) goes up as 20 ms PCM frames, agent speech comes down at the session's rate into the virtual microphone, Meet speaker hints go up, barge-in stops playback at once, and a dropped socket is resumed by call session id. `CallEdge` takes its ports (`AudioCapture`, `AudioPlayback`, `SpeakerHints`, `EngineConnection`) from its builder and has no mode or site logic. `bridge.mjs` posts the runtime's own status lines (the call was lost). |
| `active-speaker`, `meet-active-speaker`, `speaker-sampler` | Who the meeting page shows as speaking: `activeSpeakerSourceFor(url)` picks the site's reader by origin (Google Meet only), and `start(page)` yields `{at, speakers[]}` every 250 ms for the call engine's speaker frames; `pageSpeakerHints(page)` is the edge's `SpeakerHints` port (no reader: no hints). Meet's DOM assumptions live in one table, `MEET_SELECTORS`. |

## PROTOCOL (edge ↔ call engine, v1)

The call engine design (`2026-12-04-call-engine-design.md` §4) with the
details it left open decided here; the engine (axiomcloud `call/edge`) must
match.

- **Endpoint.** One WebSocket, `AXIOM_CALL_ENGINE_URL` (default
  `http://axiomcloud.axiomcd.svc.cluster.local/rest/v1/openseal/call`; `http`
  is dialed as `ws`). No auth header: the first frame is `hello` and carries
  the credential. The engine answers `ready` or a terminal `error` within 10 s.
- **JSON frames** are one object with a `type` field and the fields flat:
  `{"type":"speaker","at":60,"speakers":["Ada"]}`. Unknown types are ignored
  both ways. At most 64 KiB.
- **Binary frames**: byte 0 kind (`0x01` mic up, `0x02` speech down), bytes
  1-4 seq as **u32 little-endian**, then s16le mono PCM (even length). Any
  other binary frame closes the link (code 1002) and the edge resumes.
- **Mic up**: 16 kHz, exactly 640 bytes (20 ms) per frame, except the last
  partial frame sent just before `end`. `seq` counts frames from 0 for the
  whole call session, across resumes. **Audio clock**: frame `seq` starts at
  `seq × 20 ms`; a gap in seq is missing audio (dropped under backpressure or
  while the link was down beyond 10 s). Speaker `at` is ms on this clock.
- **Speech down**: at `ready.outputRate`. Frames belong to the latest `speech`
  without its `speechEnd`; `seq` counts from 0 per reply. Frames with no open
  reply, or of a stopped reply, are dropped. Replies sent back to back play
  back to back.
- **`hello`** (edge → engine): `{type, v: 1, mode, callSessionId, sampleRate:
  16000, conversationId, ...}`. The **edge generates `callSessionId`** (UUID)
  before the first hello, so a retried first hello is idempotent; `ready`
  must echo it. A meeting sends `mode: "meeting"`, `browserSessionId`,
  `sessionGrant` (the browser-session grant), `tenantId`, `agentId` and
  optionally `displayName` (the agent's name in the meeting). It sends **no
  `profileId`**: the engine reads the voice profile, session settings and
  gateway grants from Cortex with the session grant (the runtime no longer
  calls `audio/grants`).
- **`ready`**: `{callSessionId, outputRate}`, outputRate an integer
  8000-48000. Audio and hints flow only after it.
- **`speaker`**: sent for every Meet sample (every 250 ms, also when
  `speakers` is empty: empty means "no evidence", not silence). The engine's
  `meet.Samples` attribution must port `attributeSpeaker` (removed from this
  runtime): one name across the turn's non-empty samples names it; overlap,
  label changes or no sample → "Unknown speaker".
- **`played {replyId, playedMs, receivedMs}`**: every 125 ms while a reply has
  audio playing, a final one when it has played out (`playedMs ==
  receivedMs`), and one for every reply cut by `stop`.
- **`stop {replyId}`**: drops **all** buffered speech at once (the player is
  killed), so every reply still playing is cut; each gets a `played` with its
  heard length. A `stop` for a reply already reported finished is ignored.
- **`say {sayId, text}`** (edge → engine, new): the agent's explicit
  announcement (`live-browser-speak`), 1-3000 chars. The engine speaks it with
  the call's voice as `speech {replyId, triggerId: sayId}` … `speechEnd`, or
  answers `error {sayId, code, message, terminal: false}`. It is not a turn.
- **`grant {sessionGrant}`**: sent when Cortex rotates the browser-session
  grant; later hellos carry the new one.
- **`end {reason}`**: `left` (the agent left), `capture_closed` (page audio
  ended), `browser_closed`. After `left` the edge waits up to 5 s for `ended`.
  The engine writes the end of the call (summary row) for every end it sees,
  including a link that never resumed.
- **`error {code, message, terminal, sayId?}`**: `message` is the engine's own
  user-facing text (no transcript, no secret, ≤ 300 chars); the edge shows it
  when a join is refused. `terminal: true` ends the call; the edge does not
  resume.
- **Resume**: on a close without `ended` or a terminal error, the edge stops
  playback (the playing reply is reported cut once back), keeps up to 10 s of
  capture and hints queued, and dials again with backoff 250 ms·2ⁿ capped at
  4 s, for 60 s. The new `hello` has the same `callSessionId`; after `ready`
  the edge sends the cut replies' `played`, then the queue in order. The
  engine must keep a dropped session resumable for at least 60 s. If the
  engine is unreachable after 60 s the runtime posts a status line in the
  chat and stops.
- Not used by the meeting edge: `mute`, `typed`; `phase`, `words`, `turn`,
  `ack`, `cut` are ignored.

Never log page content, typed input, cookies, storage values, tokens, keys or
audio. Errors crossing a module boundary are fixed strings.

```bash
npm ci && npm test   # BROWSER_VIDEO_INTEGRATION=1 / AUDIO_INTEGRATION=1 enable native tests
```
