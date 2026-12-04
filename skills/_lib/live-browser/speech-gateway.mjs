import { setTimeout as delay } from 'node:timers/promises';
import { realtimeFailureStage, realtimeProviderFailureStage } from './voice-failure.mjs';

// The Axiom LLM gateway's realtime audio sockets, used exactly as the
// HelloSeal voice call uses them (axiomcloud helloseal/voiceAudio.ts): the
// same query parameters, frames, refusal frames and reconnect limits. The
// models, voice and session parameters come from the voice profile Cortex
// returns with the grants (see BrowserSessionAPI.audioGrants).
//
// Grants are short-lived Cortex tokens sent only in the handshake's
// Authorization header; they, transcripts and provider frames are never logged
// or put in an error message.

export const TIMING = Object.freeze({
  // A session that drops is reopened at most this often before listening stops.
  reconnectLimit: 3, reconnectWindowMs: 30_000, reconnectBaseMs: 400,
  // How long a first session, and a reopened one, may take to start.
  startTimeoutMs: 15_000, reopenTimeoutMs: 6_000,
  // Words heard but neither updated nor committed for this long past the VAD
  // pause mean the session stopped transcribing without closing.
  stalledUtteranceMs: 2_500,
  // How long stopping waits for the transcript of the last utterance.
  finishCommitMs: 2_500,
  // The call has no such limit because a person sees it stall; the agent's
  // speak action would wait forever, so a speech socket that sends nothing
  // for this long after its text ended fails.
  speechSilentMs: 30_000,
});

// More than a second of unsent audio means the connection is too slow.
const MAX_BUFFERED_BYTES = 1024 * 1024;
const OPEN = 1;

const CREDIT_REFUSALS = ['insufficient_credits', 'no_credit_allocation', 'daily_limit_reached', 'credit_error'];
// Refusals that would refuse again; anything else ending a session that had
// started (a provider drop, an abnormal close, the session time limit) is
// resumed in a new session.
const TERMINAL = new Set(['auth_error', 'quota_exceeded', 'too_many_sessions', 'provider_auth_error', 'provider_plan_restricted', ...CREDIT_REFUSALS]);

// Speech refusals the agent can explain; the gateway's own text is never relayed.
const SPEECH_REFUSALS = new Map([
  ...CREDIT_REFUSALS.map(type => [type, 'The organization is out of credits for voice.']),
  ['too_many_sessions', 'Too many voice sessions are open in the organization.'],
  ['session_time_limit_exceeded', 'The speech session reached its time limit.'],
  ['auth_error', 'The voice service refused access to the speech model.'],
  ['provider_auth_error', 'The voice service refused access to the speech model.'],
  ['provider_plan_restricted', 'The speech model is not available on the provider plan.'],
  ['quota_exceeded', 'The voice service is busy. Try again shortly.'],
  ['rate_limited', 'The voice service is busy. Try again shortly.'],
  ['character_limit_exceeded', 'The text is too long to speak.'],
  ['input_timeout_exceeded', 'Speech stopped while waiting for text.'],
  ['invalid_voice', 'The voice of this voice profile is no longer available.'],
]);

function speechRefusal(type, status) {
  if (status === 402) return SPEECH_REFUSALS.get('insufficient_credits');
  return SPEECH_REFUSALS.get(type) ?? (status === 401 ? SPEECH_REFUSALS.get('auth_error') : undefined);
}

// The gateway's own words for an error it did not classify, so the agent and
// the logs say what failed instead of a generic notice.
function gatewayError(prefix, type, error) {
  const detail = typeof error === 'string' ? error : error === undefined ? '' : JSON.stringify(error);
  const text = [type, detail].filter(Boolean).join(': ').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text ? `${prefix}: ${text.slice(0, 300)}` : `${prefix} with a voice service error.`;
}

export function gatewaySocketURL(baseURL, path, params) {
  const base = new URL(baseURL);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error('The speech gateway URL must be HTTP');
  const url = new URL(path, base.href.endsWith('/') ? base.href : `${base.href}/`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
  return url.toString();
}

export function transcriptionURL(baseURL, { profile, session }, sampleRate) {
  const settings = session.transcription;
  return gatewaySocketURL(baseURL, 'audio/transcriptions/realtime', {
    model: profile.transcriptionModel, credential_source: 'built_in', refusal: 'frame', audio_format: `pcm_${sampleRate}`,
    commit_strategy: settings.commitStrategy, vad_silence_threshold_secs: settings.silenceSeconds,
    vad_threshold: settings.vadThreshold, min_speech_duration_ms: settings.minSpeechDurationMs,
  });
}

export function speechURL(baseURL, { profile, session }) {
  return gatewaySocketURL(baseURL, 'audio/speech/realtime', {
    model: profile.speechModel, voice: profile.voice, credential_source: 'built_in', refusal: 'frame',
    output_format: session.speech.outputFormat,
  });
}

// Recognized words, not a sound tag such as "(music)" or "[laughs]".
const hasSpeechText = text => /[\p{L}\p{N}]/u.test(text) && !/^[[(].*[\])]$/.test(text.trim());

function failure(stage) {
  return Object.assign(new Error('Live transcription failed'), { stage: realtimeFailureStage(stage) });
}

// How a transcription session ended: terminal (stop listening) or reconnect.
function transcriptionEnd({ reason, error, status }, stage) {
  const type = [error, reason].find(value => value && TERMINAL.has(value));
  if (type) return { kind: 'terminal', stage: realtimeProviderFailureStage(type) };
  if (status === 401) return { kind: 'terminal', stage: realtimeProviderFailureStage('auth_error') };
  if (status === 402) return { kind: 'terminal', stage: realtimeProviderFailureStage('insufficient_credits') };
  return { kind: 'reconnect', stage: error ? realtimeProviderFailureStage(error) : stage };
}

// One live transcription of the page audio. Audio written while a dropped
// session reopens is not sent, as in the call. Each socket is opened with the
// grants current at that moment, so a renewed grant is used by the next
// socket while an open one keeps running.
export class RealtimeTranscription {
  #baseURL; #grants; #sampleRate; #onPartial; #onCommit; #onError; #WebSocket; #timing;
  #socket; #connected = false; #stopped = false; #reconnects = []; #reopenAttempts = 0;
  #timeout; #stallTimer; #reconnectTimer; #pendingCommit; #odd;

  // grants() returns the current {profile, session, transcriptionToken}.
  constructor({ baseURL, grants, sampleRate, onPartial = () => {}, onCommit, onError,
    WebSocketImpl = globalThis.WebSocket, timing = TIMING }) {
    if (typeof grants !== 'function' || typeof onCommit !== 'function' || typeof onError !== 'function') {
      throw new Error('Live transcription is unavailable');
    }
    this.#baseURL = baseURL;
    this.#grants = grants;
    this.#sampleRate = sampleRate;
    this.#onPartial = onPartial;
    this.#onCommit = onCommit;
    this.#onError = onError;
    this.#WebSocket = WebSocketImpl;
    this.#timing = timing;
  }

  get connected() { return this.#connected; }

  // Resolves once the first session has started; rejects with {stage} otherwise.
  start() { return this.#open(); }

  #open() {
    const resuming = this.#reconnects.length > 0;
    const grants = this.#grants();
    const finalWindowMs = grants.session.transcription.silenceSeconds * 1000 + 1000;
    const socket = this.#socket = new this.#WebSocket(transcriptionURL(this.#baseURL, grants, this.#sampleRate),
      { headers: { Authorization: `Bearer ${grants.transcriptionToken}` } });
    this.#connected = false;
    return new Promise((resolve, reject) => {
      let settled = false, lastError;
      const ended = end => {
        if (settled || this.#stopped || socket !== this.#socket) return;
        settled = true;
        clearTimeout(this.#timeout);
        clearTimeout(this.#stallTimer);
        socket.onmessage = socket.onerror = socket.onclose = null;
        if (socket.readyState < 2) socket.close();
        const started = this.#connected;
        this.#connected = false;
        if (!started) reject(failure(end.stage));
        if (end.kind === 'reconnect' && (started || resuming)) { this.#reconnect(); return; }
        // A first session that never started is reported by start() alone.
        if (!started && !resuming) { this.close(); return; }
        this.close();
        this.#onError(realtimeFailureStage(end.stage));
      };
      this.#timeout = setTimeout(() => ended({ kind: 'reconnect', stage: 'startup_timeout' }),
        resuming ? this.#timing.reopenTimeoutMs : this.#timing.startTimeoutMs);
      // Armed while words are heard and not yet committed; any transcript re-arms or clears it.
      const watchUtterance = open => {
        clearTimeout(this.#stallTimer);
        if (open) {
          this.#stallTimer = setTimeout(() => ended({ kind: 'reconnect', stage: 'connection_closed' }),
            finalWindowMs + this.#timing.stalledUtteranceMs);
        }
      };
      socket.onmessage = event => {
        if (this.#stopped || socket !== this.#socket || typeof event.data !== 'string') return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        const type = typeof message?.message_type === 'string' ? message.message_type : '';
        if (type === 'session_started') {
          this.#connected = true;
          this.#reopenAttempts = 0;
          clearTimeout(this.#timeout);
          resolve();
        } else if (type === 'partial_transcript' && typeof message.text === 'string' && hasSpeechText(message.text)) {
          watchUtterance(true);
          this.#onPartial(message.text);
        } else if (type === 'committed_transcript') {
          watchUtterance(false);
          const text = typeof message.text === 'string' ? message.text.trim() : '';
          this.#onPartial('');
          if (text && hasSpeechText(text)) this.#onCommit(text);
          this.#releaseCommit();
        }
        if (message?.error || type.includes('error') || ['auth_error', 'quota_exceeded', 'rate_limited', 'insufficient_audio_activity'].includes(type)) {
          lastError = { type, status: message.status };
          ended(transcriptionEnd({ error: type, status: message.status }, 'provider'));
        }
      };
      // An error is always followed by the close, which says how the session ended.
      socket.onerror = () => undefined;
      socket.onclose = event => ended(transcriptionEnd({ reason: event.reason, error: lastError?.type, status: lastError?.status },
        this.#connected ? 'connection_closed' : 'connection'));
    });
  }

  // Reopens a dropped session after a short pause, a few times, before giving up.
  #reconnect() {
    const now = Date.now();
    this.#reconnects = this.#reconnects.filter(at => now - at < this.#timing.reconnectWindowMs);
    if (this.#reconnects.length >= this.#timing.reconnectLimit || this.#reopenAttempts >= this.#timing.reconnectLimit) {
      this.close();
      this.#onError(realtimeFailureStage('connection_closed'));
      return;
    }
    this.#reconnects.push(now);
    this.#reopenAttempts++;
    // Words of an utterance cut off by the drop are withdrawn, not finished in
    // the next session: they were never confirmed.
    this.#onPartial('');
    this.#releaseCommit();
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => {
      // A failed attempt reports through ended() of that attempt.
      if (!this.#stopped) this.#open().catch(() => undefined);
    }, this.#timing.reconnectBaseMs * 2 ** (Math.max(this.#reconnects.length, this.#reopenAttempts) - 1));
  }

  // Sends 16-bit mono PCM at the capture rate.
  write(pcm) {
    const socket = this.#socket;
    if (this.#stopped || !this.#connected || socket?.readyState !== OPEN || !pcm.length) return;
    let bytes = this.#odd === undefined ? pcm : Buffer.concat([Buffer.from([this.#odd]), pcm]);
    this.#odd = bytes.length % 2 ? bytes[bytes.length - 1] : undefined;
    if (this.#odd !== undefined) bytes = bytes.subarray(0, bytes.length - 1);
    if (!bytes.length) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.close();
      this.#onError(realtimeFailureStage('backlog'));
      return;
    }
    this.#send(socket, bytes, false);
  }

  #send(socket, pcm, commit) {
    socket.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: pcm.toString('base64'),
      sample_rate: this.#sampleRate, commit }));
  }

  // Commits the utterance in progress with a tenth of a second of silence,
  // waits briefly for its transcript, then closes.
  async finish() {
    const socket = this.#socket;
    if (this.#stopped || !this.#connected || socket?.readyState !== OPEN) { this.close(); return; }
    await new Promise(resolve => {
      const timer = setTimeout(resolve, this.#timing.finishCommitMs);
      this.#pendingCommit = () => { clearTimeout(timer); resolve(); };
      this.#send(socket, Buffer.alloc(Math.round(this.#sampleRate / 10) * 2), true);
    });
    this.close();
  }

  #releaseCommit() {
    const pending = this.#pendingCommit;
    this.#pendingCommit = undefined;
    pending?.();
  }

  close() {
    this.#stopped = true;
    this.#connected = false;
    clearTimeout(this.#timeout);
    clearTimeout(this.#stallTimer);
    clearTimeout(this.#reconnectTimer);
    this.#releaseCommit();
    const socket = this.#socket;
    if (socket) {
      socket.onmessage = socket.onerror = socket.onclose = null;
      if (socket.readyState < 2) socket.close();
    }
  }
}

// Text frames of at most frameChars characters, split on whitespace where
// possible and never inside a surrogate pair.
export function speechFrames(text, frameChars) {
  const frames = [];
  while (text.length > frameChars) {
    const cut = text.lastIndexOf(' ', frameChars);
    let at = cut > 0 ? cut + 1 : frameChars;
    if (/[\uD800-\uDBFF]/.test(text[at - 1])) at--;
    frames.push(text.slice(0, at));
    text = text.slice(at);
  }
  if (text) frames.push(text);
  return frames;
}

// One speech session. Text pushed before the socket opens is sent on open;
// the session asks for audio of text already sent once pushes pause, and
// keeps a long pause inside the gateway's input limit. play(pcm, sampleRate)
// receives s16le mono PCM in order and resolves when the player accepted it;
// done settles after the audio has played.
export function openSpeech({ baseURL, grants, play, signal, onPlaybackStart = () => {},
  WebSocketImpl = globalThis.WebSocket, timing = TIMING, now = () => performance.now() }) {
  const { frameChars, flushIdleMs, keepaliveMs, sampleRate } = grants.session.speech;
  const socket = new WebSocketImpl(speechURL(baseURL, grants), { headers: { Authorization: `Bearer ${grants.speechToken}` } });
  socket.binaryType = 'arraybuffer';
  let resolve, reject;
  const done = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  let settled = false, sent = false, ended = false, final = false, played = false, characters = 0;
  let timer, silentTimer, odd, horizon = now(), playing = Promise.resolve();
  const pending = [];
  const settle = error => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(silentTimer);
    signal?.removeEventListener('abort', abort);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    if (socket.readyState < 2) socket.close();
    if (error) reject(error); else resolve();
  };
  const abort = () => settle(new Error('Speech canceled'));
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  const send = frame => {
    if (settled) return;
    const data = JSON.stringify(frame);
    if (socket.readyState === OPEN) socket.send(data); else pending.push(data);
  };
  const idle = wait => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!ended && !settled) { send({ flush: true }); idle(keepaliveMs); } }, wait);
  };
  const watchSilence = () => {
    clearTimeout(silentTimer);
    if (ended && !final) silentTimer = setTimeout(() => settle(new Error('Speech timed out')), timing.speechSilentMs);
  };
  const schedule = chunk => {
    const bytes = odd === undefined ? chunk : Buffer.concat([Buffer.from([odd]), chunk]);
    odd = bytes.length % 2 ? bytes[bytes.length - 1] : undefined;
    const pcm = odd === undefined ? bytes : bytes.subarray(0, bytes.length - 1);
    if (!pcm.length) return;
    playing = playing.then(async () => {
      if (settled) return;
      if (!played) { played = true; onPlaybackStart(); }
      await play(pcm, sampleRate);
      // The player buffers ahead; this is when the accepted audio ends.
      horizon = Math.max(horizon, now()) + pcm.length / 2 / sampleRate * 1000;
    });
    playing.catch(() => settle(new Error('Speech playback failed')));
  };
  const drained = () => {
    playing
      .then(() => delay(Math.max(0, horizon - now()) + 100, undefined, signal ? { signal } : {}))
      .then(() => settle(!played && characters > 0 ? new Error('No speech audio was returned') : undefined),
        () => settle(new Error(signal?.aborted ? 'Speech canceled' : 'Speech playback failed')));
  };
  socket.onopen = () => { for (const data of pending.splice(0)) socket.send(data); };
  socket.onmessage = event => {
    if (settled) return;
    watchSilence();
    if (typeof event.data !== 'string') { if (!final) schedule(Buffer.from(event.data)); return; }
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    const type = typeof message?.message_type === 'string' ? message.message_type : '';
    if (type === 'session_started' || type === 'input_error') return;
    if (type === 'final') {
      final = true;
      clearTimeout(silentTimer);
      if (Number.isSafeInteger(message.characters)) characters = message.characters;
      drained();
      return;
    }
    // Terminal errors carry an error and are followed by the close.
    const refusal = speechRefusal(type, message?.status);
    if (message?.error || refusal) settle(new Error(refusal ?? gatewayError('Speech stopped', type, message.error)));
  };
  socket.onerror = () => settle(new Error('Speech connection failed'));
  socket.onclose = () => { if (!final) settle(new Error('Speech connection closed')); };
  return {
    push(text) {
      if (ended || settled || !text) return;
      for (const frame of speechFrames(text, frameChars)) send({ text: frame });
      sent = true;
      characters += text.length;
      idle(flushIdleMs);
    },
    end() {
      if (ended || settled) return;
      ended = true;
      clearTimeout(timer);
      // A session with no text is never charged; there is nothing to say.
      if (sent) { send({ end: true }); watchSilence(); } else settle();
    },
    done,
  };
}

// Speaks complete text in one session.
export async function speakRealtime(text, options) {
  const stream = openSpeech(options);
  stream.push(text);
  stream.end();
  await stream.done;
}
