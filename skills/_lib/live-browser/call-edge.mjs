import { randomUUID } from 'node:crypto';
import { SAMPLE_RATE } from './audio.mjs';
import { CALL_PROTOCOL_VERSION } from './call-engine-socket.mjs';

// The live browser's end of a call (call-engine design §4-5): the server call
// engine does transcription, turns, replies and speech; the edge only moves
// audio and hints. Every dependency is a port, chosen by whoever builds the
// edge, so the edge has no idea which site or kind of call it serves:
//
//   capture   AudioCapture   start(onAudio(pcm), onEnd()), stop(): s16le mono at SAMPLE_RATE
//   playback  AudioPlayback  play(pcm, rate) → Promise, stop(): drop everything buffered now
//   hints     SpeakerHints   start(clock) → AsyncIterable<{at, speakers[]}>, stop()
//   engine    EngineConnection  open({message, audio, closed}) → Promise<link>
//                            link: send(json), sendAudio(seq, pcm), close()
//
// Up audio goes out in 20 ms frames; the frame seq is the call's audio clock
// (seq × 20 ms), which also stamps speaker hints. A dropped socket is resumed
// with the same callSessionId while capture keeps queueing.

export const FRAME_MS = 20;
const FRAME_BYTES = SAMPLE_RATE * 2 * FRAME_MS / 1000;
const BYTES_PER_MS = SAMPLE_RATE * 2 / 1000;
const TEXT = /^[^\u0000-\u001f\u007f]{1,300}$/;

const DEFAULT_TIMING = Object.freeze({
  readyMs: 10000, // hello → ready
  resumeGiveUpMs: 60000, // a dropped link is retried this long
  resumeBaseMs: 250, resumeMaxMs: 4000, // backoff between attempts
  queueFrames: 500, // 10 s of capture kept while the link is down
  playedMs: 125, // played reports while speaking (about 8/s)
  sayMs: 120000, // an explicit say must be heard within this
  endedMs: 5000, // end → ended
});

// A terminal refusal from the engine: its message is the engine's own
// user-facing text (no transcript, no secret), safe to show.
export class CallRefusedError extends Error {
  constructor(code, message) {
    super(typeof message === 'string' && TEXT.test(message) ? message : 'The call service refused the call');
    this.code = typeof code === 'string' ? code.slice(0, 64) : 'refused';
    this.expose = true;
  }
}

// One reply's audio on the player's timeline. Chunks play back to back after
// whatever is queued before them, so what has been heard is the part of the
// timeline already behind the clock.
class Reply {
  constructor(id, sayID) {
    this.id = id; this.sayID = sayID;
    this.chunks = []; this.received = 0; this.full = 0; this.next = 0;
    this.ended = false; this.stopped = false; this.heard = undefined;
  }

  add(start, ms) { this.chunks.push([start, ms]); this.received += ms; }

  played(now) {
    if (this.heard !== undefined) return this.heard;
    while (this.next < this.chunks.length && this.chunks[this.next][0] + this.chunks[this.next][1] <= now) {
      this.full += this.chunks[this.next][1];
      this.next++;
    }
    const chunk = this.chunks[this.next];
    return Math.round(this.full + (chunk ? Math.min(Math.max(now - chunk[0], 0), chunk[1]) : 0));
  }

  report(now) { return { type: 'played', replyId: this.id, playedMs: this.played(now), receivedMs: Math.round(this.received) }; }
}

export class CallEdge {
  #ports; #hello; #now; #timing; #onLost; #onEnded;
  #callSessionID = randomUUID();
  #state = 'idle'; // idle | joining | live | resuming | ending | ended
  #conn; #rate;
  #seq = 0; #partial = Buffer.alloc(0); #queue = [];
  #replies = []; #receiving; #playhead = 0; #writes = Promise.resolve(); #playedTimer;
  #says = new Map();
  #endedWaiter;

  // hello: the session fields of the engine's hello besides type, v,
  // callSessionId and sampleRate (mode, conversationId, grants, ...).
  constructor({ capture, playback, hints, engine, hello, onLost = () => {}, onEnded = () => {}, now = Date.now, timing = {} }) {
    if (!capture || !playback || !hints || !engine || !hello?.mode) throw new Error('Call edge ports are required');
    this.#ports = { capture, playback, hints, engine };
    this.#hello = hello;
    this.#onLost = onLost;
    this.#onEnded = onEnded;
    this.#now = now;
    this.#timing = { ...DEFAULT_TIMING, ...timing };
  }

  get callSessionId() { return this.#callSessionID; }

  get listening() { return ['joining', 'live', 'resuming'].includes(this.#state); }

  get state() { return { listening: this.listening, callSessionId: this.#callSessionID }; }

  // The call's audio clock in ms: audio captured so far.
  get clock() { return this.#seq * FRAME_MS + this.#partial.length / BYTES_PER_MS; }

  async join() {
    if (this.#state !== 'idle') throw new Error('This call edge has already joined');
    this.#state = 'joining';
    try {
      await this.#connect();
    } catch (error) {
      this.#finish();
      throw error;
    }
    if (this.#state !== 'joining') throw new Error('The call was left while joining');
    this.#state = 'live';
    this.#ports.capture.start(pcm => this.#captured(pcm), () => this.#leaveNow('capture_closed'));
    void this.#forwardHints();
    return this.state;
  }

  // A renewed browser-session grant, for the engine's next Cortex request.
  setGrant(sessionGrant) {
    this.#hello = { ...this.#hello, sessionGrant };
    this.#send({ type: 'grant', sessionGrant });
  }

  // Explicit speech (the agent's announcement), spoken by the engine with the
  // call's voice. Resolves 'played' once heard to the end, 'stopped' when a
  // barge-in cut it.
  say(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 3000) return Promise.reject(new Error('Speech requires 1-3000 characters'));
    if (this.#state !== 'live') {
      return Promise.reject(new Error(this.#state === 'resuming' ? 'The call is reconnecting; try again in a moment'
        : 'No call is joined; join it with live-browser-listen first'));
    }
    const sayID = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#settleSay(sayID, new Error('The call did not play the speech in time')), this.#timing.sayMs);
      timer.unref?.();
      this.#says.set(sayID, { resolve, reject, timer });
      this.#send({ type: 'say', sayId: sayID, text: text.trim() });
    });
  }

  // Leaves the call: the engine is told and given a moment to close it (it
  // writes the end of the call into the conversation).
  async leave(reason = 'left') {
    if (!this.listening) return this.state;
    if (this.#state === 'joining') { this.#finish(); return this.state; }
    this.#state = 'ending';
    this.#stopInputs();
    if (this.#conn) {
      if (this.#partial.length) this.#conn.link.sendAudio(this.#seq++, this.#partial);
      this.#partial = Buffer.alloc(0);
      const ended = new Promise(resolve => { this.#endedWaiter = resolve; });
      this.#send({ type: 'end', reason });
      let timer;
      await Promise.race([ended, new Promise(resolve => { timer = setTimeout(resolve, this.#timing.endedMs); timer.unref?.(); })]);
      clearTimeout(timer);
    }
    this.#finish();
    return this.state;
  }

  // Ends now without waiting (the browser is closing).
  close(reason = 'browser_closed') { this.#leaveNow(reason); }

  #leaveNow(reason) {
    if (!this.listening) return;
    this.#send({ type: 'end', reason });
    this.#finish();
  }

  // --- link ---------------------------------------------------------------

  async #connect() {
    const conn = {};
    const ready = new Promise((resolve, reject) => { conn.ready = { resolve, reject }; });
    conn.link = await this.#ports.engine.open({
      message: message => this.#message(conn, message),
      audio: (seq, pcm) => this.#speech(conn, seq, pcm),
      closed: () => this.#closed(conn),
    });
    if (this.#state === 'ended') {
      conn.link.close();
      throw new Error('The call was left while joining');
    }
    this.#conn = conn;
    conn.link.send({ ...this.#hello, type: 'hello', v: CALL_PROTOCOL_VERSION, callSessionId: this.#callSessionID, sampleRate: SAMPLE_RATE });
    const timer = setTimeout(() => this.#notReady(conn, new Error('The call service did not answer in time')), this.#timing.readyMs);
    timer.unref?.();
    try {
      await ready;
    } finally {
      clearTimeout(timer);
    }
  }

  #notReady(conn, error) {
    if (!conn.ready) return;
    const { reject } = conn.ready;
    conn.ready = undefined;
    if (this.#conn === conn) this.#conn = undefined;
    conn.link.close();
    reject(error);
  }

  #message(conn, message) {
    if (this.#conn !== conn) return;
    switch (message.type) {
      case 'ready': return this.#ready(conn, message);
      case 'speech': return this.#beginReply(message);
      case 'speechEnd': return this.#endReply(message.replyId);
      case 'stop': return this.#stopReply(message.replyId);
      case 'error': return this.#error(conn, message);
      case 'ended':
        this.#endedWaiter?.();
        if (this.#state !== 'ending') this.#finish();
        return;
      default: // phase, words, turn, ack, cut: the meeting shows them in chat, not here.
    }
  }

  #ready(conn, message) {
    if (!conn.ready) return;
    if (message.callSessionId !== this.#callSessionID || !Number.isInteger(message.outputRate) ||
      message.outputRate < 8000 || message.outputRate > 48000) {
      this.#notReady(conn, new CallRefusedError('protocol', 'The call service answered with an invalid session'));
      return;
    }
    this.#rate = message.outputRate;
    const { resolve } = conn.ready;
    conn.ready = undefined;
    resolve();
  }

  #error(conn, message) {
    if (typeof message.sayId === 'string' && this.#says.has(message.sayId)) {
      this.#settleSay(message.sayId, new CallRefusedError(message.code, message.message));
      return;
    }
    if (message.terminal !== true) return;
    const error = new CallRefusedError(message.code, message.message);
    if (conn.ready) { this.#notReady(conn, error); return; }
    this.#finish();
  }

  #closed(conn) {
    if (this.#conn !== conn) return;
    this.#conn = undefined;
    if (conn.ready) { this.#notReady(conn, new Error('The call service closed the connection')); return; }
    if (this.#state === 'ending') { this.#endedWaiter?.(); return; }
    if (this.#state === 'live') void this.#resume();
  }

  // The engine keeps the session; a new hello with the same callSessionId
  // continues it. Audio heard meanwhile is queued, and the reply that was
  // playing is cut and reported once the link is back.
  async #resume() {
    this.#state = 'resuming';
    const cut = this.#cutAll(false);
    const deadline = this.#now() + this.#timing.resumeGiveUpMs;
    for (let attempt = 0; this.#state === 'resuming'; attempt++) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, Math.min(this.#timing.resumeBaseMs * 2 ** attempt, this.#timing.resumeMaxMs));
        timer.unref?.();
      });
      if (this.#state !== 'resuming') return;
      try {
        await this.#connect();
      } catch (error) {
        if (error instanceof CallRefusedError) { this.#finish(); return; }
        if (this.#now() < deadline) continue;
        this.#finish();
        this.#onLost();
        return;
      }
      if (this.#state !== 'resuming') return;
      this.#state = 'live';
      for (const reply of cut) this.#send(reply.report(this.#now()));
      for (const item of this.#queue.splice(0)) {
        if (item.json) this.#send(item.json);
        else this.#conn.link.sendAudio(item.seq, item.pcm);
      }
      return;
    }
  }

  #send(json) {
    if (this.#conn && !this.#conn.ready) this.#conn.link.send(json);
  }

  // --- audio up -------------------------------------------------------------

  #captured(pcm) {
    if (this.#state !== 'live' && this.#state !== 'resuming') return;
    let bytes = this.#partial.length ? Buffer.concat([this.#partial, pcm]) : pcm;
    while (bytes.length >= FRAME_BYTES) {
      this.#up({ seq: this.#seq++, pcm: bytes.subarray(0, FRAME_BYTES) });
      bytes = bytes.subarray(FRAME_BYTES);
    }
    this.#partial = Buffer.from(bytes);
  }

  // Sent now, or queued while the link is down. When the queue is full the
  // oldest audio goes; the engine sees the gap in seq.
  #up(item) {
    if (this.#state === 'live' && this.#conn && !this.#conn.ready) {
      if (item.json) this.#conn.link.send(item.json);
      else this.#conn.link.sendAudio(item.seq, item.pcm);
      return;
    }
    this.#queue.push(item);
    if (this.#queue.length > this.#timing.queueFrames) this.#queue.shift();
  }

  async #forwardHints() {
    try {
      for await (const sample of this.#ports.hints.start(() => this.clock)) {
        if (!this.listening || this.#state === 'ending') break;
        this.#up({ json: { type: 'speaker', at: Math.round(sample.at), speakers: sample.speakers } });
      }
    } catch {
      // Hints are evidence, not the call: without them turns stay "Unknown speaker".
      console.warn(JSON.stringify({ event: 'call_edge_speaker_hints_failed' }));
    }
  }

  #stopInputs() {
    this.#ports.capture.stop();
    this.#ports.hints.stop();
  }

  // --- audio down -----------------------------------------------------------

  #beginReply(message) {
    if (typeof message.replyId !== 'string') return;
    const sayID = typeof message.triggerId === 'string' && this.#says.has(message.triggerId) ? message.triggerId : undefined;
    const reply = new Reply(message.replyId, sayID);
    this.#replies.push(reply);
    this.#receiving = reply;
    this.#reportWhilePlaying();
  }

  #speech(conn, seq, pcm) {
    const reply = this.#receiving;
    if (this.#conn !== conn || !reply || reply.stopped || !pcm.length) return;
    const now = this.#now();
    const start = Math.max(this.#playhead, now);
    const ms = pcm.length / (this.#rate * 2 / 1000);
    this.#playhead = start + ms;
    reply.add(start, ms);
    const rate = this.#rate;
    const bytes = Buffer.from(pcm);
    this.#writes = this.#writes.then(() => reply.stopped ? undefined : this.#ports.playback.play(bytes, rate)).catch(() => {
      // A player that fails closes the page audio; capture ending leaves the call.
    });
  }

  #endReply(replyID) {
    const reply = this.#replies.find(item => item.id === replyID);
    if (!reply) return;
    reply.ended = true;
    if (this.#receiving === reply) this.#receiving = undefined;
    this.#reportWhilePlaying();
  }

  // Barge-in. Stopping drops all buffered speech at once (the player is
  // killed), so every reply still playing is cut, each at its heard length.
  #stopReply(replyID) {
    if (!this.#replies.some(item => item.id === replyID)) return;
    this.#cutAll(true);
  }

  // Cuts every reply still playing; returns them. report: send played now
  // (false while the link is down: they are reported after the resume).
  #cutAll(report) {
    const now = this.#now();
    const replies = this.#replies.slice();
    this.#ports.playback.stop();
    for (const reply of replies) {
      const heard = reply.ended && reply.played(now) >= Math.floor(reply.received);
      this.#finishReply(reply, heard ? 'played' : 'stopped', now, report);
    }
    this.#playhead = now;
    return replies;
  }

  #finishReply(reply, outcome, now, report = true) {
    // A stopped reply stays the receiving one, so its late frames are dropped.
    if (outcome === 'stopped') reply.stopped = true;
    reply.heard = Math.min(reply.played(now), Math.round(reply.received));
    if (report) this.#send(reply.report(now));
    this.#replies = this.#replies.filter(item => item !== reply);
    if (reply.sayID) this.#settleSay(reply.sayID, outcome);
  }

  #reportWhilePlaying() {
    if (this.#playedTimer) return;
    this.#playedTimer = setInterval(() => {
      const now = this.#now();
      for (const reply of this.#replies.slice()) {
        if (reply.ended && reply.played(now) >= Math.floor(reply.received)) this.#finishReply(reply, 'played', now);
        else if (reply.chunks.length) this.#send(reply.report(now));
      }
      if (!this.#replies.length) { clearInterval(this.#playedTimer); this.#playedTimer = undefined; }
    }, this.#timing.playedMs);
    this.#playedTimer.unref?.();
  }

  #settleSay(sayID, outcome) {
    const say = this.#says.get(sayID);
    if (!say) return;
    this.#says.delete(sayID);
    clearTimeout(say.timer);
    if (outcome instanceof Error) say.reject(outcome);
    else say.resolve(outcome);
  }

  // --- end ------------------------------------------------------------------

  #finish() {
    if (this.#state === 'ended') return;
    this.#state = 'ended';
    this.#stopInputs();
    this.#ports.playback.stop();
    clearInterval(this.#playedTimer);
    this.#playedTimer = undefined;
    this.#replies = [];
    this.#receiving = undefined;
    this.#queue = [];
    for (const sayID of [...this.#says.keys()]) this.#settleSay(sayID, new Error('The call ended before the speech was played'));
    const conn = this.#conn;
    this.#conn = undefined;
    if (conn?.ready) this.#notReady(conn, new Error('The call was left while joining'));
    else conn?.link.close();
    this.#onEnded();
  }
}
