// The call edge against a fake call engine: a real WebSocket server speaking
// the PROTOCOL in README.md, so the socket adapter and framing are exercised
// end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { wsServer as WebSocketServer } from 'playwright-core/lib/utilsBundle';
import { CallEdge, CallRefusedError } from './call-edge.mjs';
import { callEngineURL, decodeAudioFrame, encodeAudioFrame, engineSocket, FRAME_MIC, FRAME_SPEECH } from './call-engine-socket.mjs';

const FRAME = 640; // 20 ms at 16 kHz s16le
const TIMING = { readyMs: 1000, resumeBaseMs: 10, resumeMaxMs: 40, resumeGiveUpMs: 300, playedMs: 15, endedMs: 500, sayMs: 2000 };

async function until(check, ms = 2000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// Answers every hello with ready unless told otherwise; records frames per connection.
async function fakeEngine({ outputRate = 24000, onHello } = {}) {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const connections = [];
  server.on('connection', socket => {
    const connection = { socket, json: [], audio: [], send: message => socket.send(JSON.stringify(message)),
      speech: (seq, pcm) => socket.send(encodeAudioFrame(FRAME_SPEECH, seq, pcm)) };
    connections.push(connection);
    socket.on('message', (data, binary) => {
      if (binary) { connection.audio.push(decodeAudioFrame(data)); return; }
      const message = JSON.parse(data.toString());
      connection.json.push(message);
      if (message.type !== 'hello') return;
      const answer = onHello?.(message, connection);
      if (answer !== false) connection.send(answer ?? { type: 'ready', callSessionId: message.callSessionId, outputRate });
    });
  });
  return {
    connections,
    url: `http://127.0.0.1:${server.address().port}/rest/v1/openseal/call`,
    last: () => connections.at(-1),
    close: () => new Promise(resolve => { for (const c of connections) c.socket.terminate(); server.close(resolve); }),
  };
}

function ports() {
  const capture = { started: 0, stopped: 0, start(onAudio, onEnd) { this.started++; this.onAudio = onAudio; this.onEnd = onEnd; }, stop() { this.stopped++; } };
  const playback = { played: [], stops: 0, async play(pcm, rate) { this.played.push({ bytes: pcm.length, rate }); }, stop() { this.stops++; } };
  // Hints the test pushes; the iterable ends on stop().
  const hints = {
    queue: [], wake: null, done: false,
    push(sample) { this.queue.push(sample); this.wake?.(); },
    start(clock) {
      this.clock = clock;
      const self = this;
      return (async function* samples() {
        while (!self.done) {
          if (self.queue.length) { yield self.queue.shift(); continue; }
          await new Promise(resolve => { self.wake = resolve; });
        }
      })();
    },
    stop() { this.done = true; this.wake?.(); },
  };
  return { capture, playback, hints };
}

const HELLO = { mode: 'meeting', conversationId: 'conv-1', browserSessionId: 'b-1', sessionGrant: 'grant-1', tenantId: '7', agentId: '42' };

function edgeFor(engine, extra = {}) {
  const p = ports();
  const edge = new CallEdge({ ...p, engine: engineSocket({ url: engine.url }), hello: HELLO, timing: TIMING, ...extra });
  return { edge, ...p };
}

test('join sends hello, waits for ready, then streams 20 ms mic frames on the audio clock', async t => {
  const engine = await fakeEngine();
  t.after(() => engine.close());
  const { edge, capture } = edgeFor(engine);
  assert.deepEqual(await edge.join(), { listening: true, callSessionId: edge.callSessionId });
  const hello = engine.last().json[0];
  assert.deepEqual(hello, { ...HELLO, type: 'hello', v: 1, callSessionId: edge.callSessionId, sampleRate: 16000 });
  assert.match(edge.callSessionId, /^[0-9a-f-]{36}$/);
  capture.onAudio(Buffer.alloc(1000, 1));
  capture.onAudio(Buffer.alloc(300, 2));
  await until(() => engine.last().audio.length === 2);
  assert.deepEqual(engine.last().audio.map(frame => [frame.kind, frame.seq, frame.pcm.length]), [[FRAME_MIC, 0, FRAME], [FRAME_MIC, 1, FRAME]]);
  assert.equal(edge.clock, 40 + 20 / 32);
  edge.close();
});

test('agent speech plays at the session rate and is reported as heard', async t => {
  const engine = await fakeEngine({ outputRate: 24000 });
  t.after(() => engine.close());
  const { edge, playback } = edgeFor(engine);
  await edge.join();
  const conn = engine.last();
  conn.speech(0, Buffer.alloc(480)); // no reply announced: dropped
  conn.send({ type: 'speech', replyId: 'r1', triggerId: 'm1' });
  conn.speech(0, Buffer.alloc(480)); // 10 ms
  conn.speech(1, Buffer.alloc(480));
  conn.send({ type: 'speechEnd', replyId: 'r1' });
  const final = await until(() => conn.json.find(m => m.type === 'played' && m.playedMs === 20));
  assert.deepEqual(final, { type: 'played', replyId: 'r1', playedMs: 20, receivedMs: 20 });
  assert.deepEqual(playback.played, [{ bytes: 480, rate: 24000 }, { bytes: 480, rate: 24000 }]);
  edge.close();
});

test('barge-in: stop drops buffered speech now and reports the heard length', async t => {
  const engine = await fakeEngine({ outputRate: 24000 });
  t.after(() => engine.close());
  let now = 1000;
  const { edge, playback } = edgeFor(engine, { now: () => now });
  await edge.join();
  const conn = engine.last();
  conn.send({ type: 'speech', replyId: 'r1', triggerId: 'm1' });
  conn.speech(0, Buffer.alloc(4800)); // 100 ms
  conn.speech(1, Buffer.alloc(4800));
  await until(() => playback.played.length === 2);
  now += 150;
  conn.send({ type: 'stop', replyId: 'r1' });
  const played = await until(() => conn.json.find(m => m.type === 'played' && m.replyId === 'r1' && m.playedMs === 150));
  assert.deepEqual(played, { type: 'played', replyId: 'r1', playedMs: 150, receivedMs: 200 });
  assert.equal(playback.stops, 1);
  conn.speech(2, Buffer.alloc(4800)); // late frame of the stopped reply
  conn.send({ type: 'speech', replyId: 'r2', triggerId: 'm2' });
  conn.speech(0, Buffer.alloc(960));
  await until(() => playback.played.length === 3);
  assert.equal(playback.played[2].bytes, 960, 'only the next reply plays');
  edge.close();
});

test('speaker hints go out as speaker frames stamped with the audio clock', async t => {
  const engine = await fakeEngine();
  t.after(() => engine.close());
  const { edge, capture, hints } = edgeFor(engine);
  await edge.join();
  capture.onAudio(Buffer.alloc(FRAME * 3));
  assert.equal(hints.clock(), 60);
  hints.push({ at: hints.clock(), speakers: ['Ada Lovelace'] });
  hints.push({ at: 310, speakers: [] });
  const frames = await until(() => {
    const speaker = engine.last().json.filter(m => m.type === 'speaker');
    return speaker.length === 2 && speaker;
  });
  assert.deepEqual(frames, [{ type: 'speaker', at: 60, speakers: ['Ada Lovelace'] }, { type: 'speaker', at: 310, speakers: [] }]);
  edge.close();
  assert.equal(hints.done, true);
});

test('a dropped socket resumes the same call session; audio heard meanwhile follows in order', async t => {
  const engine = await fakeEngine({ outputRate: 24000 });
  t.after(() => engine.close());
  const { edge, capture, playback } = edgeFor(engine);
  await edge.join();
  const first = engine.last();
  capture.onAudio(Buffer.alloc(FRAME));
  first.send({ type: 'speech', replyId: 'r1', triggerId: 'm1' });
  first.speech(0, Buffer.alloc(48000)); // 1 s, cut by the drop
  await until(() => first.audio.length === 1 && playback.played.length === 1);
  first.socket.terminate();
  await until(() => edge.state.listening && engine.connections.length === 1 && playback.stops === 1);
  capture.onAudio(Buffer.alloc(FRAME * 2)); // while the link is down
  const second = await until(() => engine.connections[1]?.audio.length === 2 && engine.connections[1]);
  const hello = second.json[0];
  assert.equal(hello.type, 'hello');
  assert.equal(hello.callSessionId, edge.callSessionId);
  assert.deepEqual(second.audio.map(frame => frame.seq), [1, 2]);
  const cut = second.json.find(m => m.type === 'played');
  assert.equal(cut.replyId, 'r1');
  assert.ok(cut.playedMs < cut.receivedMs && cut.receivedMs === 1000);
  capture.onAudio(Buffer.alloc(FRAME));
  await until(() => second.audio.length === 3);
  assert.equal(second.audio[2].seq, 3);
  edge.close();
});

test('a renewed grant is sent at once and used by the next hello', async t => {
  const engine = await fakeEngine();
  t.after(() => engine.close());
  const { edge } = edgeFor(engine);
  await edge.join();
  edge.setGrant('grant-2');
  await until(() => engine.last().json.some(m => m.type === 'grant' && m.sessionGrant === 'grant-2'));
  engine.last().socket.terminate();
  const hello = await until(() => engine.connections[1]?.json[0]);
  assert.equal(hello.sessionGrant, 'grant-2');
  edge.close();
});

test('a terminal refusal at hello fails the join with the engine\'s message, and nothing streams', async t => {
  const engine = await fakeEngine({ onHello: () => ({ type: 'error', code: 'insufficient_credits', terminal: true,
    message: 'Your organization is out of credits for calls.' }) });
  t.after(() => engine.close());
  let ended = 0;
  const { edge, capture } = edgeFor(engine, { onEnded: () => { ended++; } });
  const error = await edge.join().then(() => assert.fail('joined'), e => e);
  assert.ok(error instanceof CallRefusedError);
  assert.equal(error.code, 'insufficient_credits');
  assert.equal(error.message, 'Your organization is out of credits for calls.');
  assert.equal(capture.started, 0);
  assert.equal(edge.listening, false);
  assert.equal(ended, 1);
});

test('an engine that never comes back ends the call and reports it lost', async () => {
  const engine = await fakeEngine();
  let lost = 0;
  const { edge } = edgeFor(engine, { onLost: () => { lost++; } });
  await edge.join();
  await engine.close();
  await until(() => lost === 1, 3000);
  assert.equal(edge.listening, false);
});

test('a terminal error mid-call ends the edge without resuming', async t => {
  const engine = await fakeEngine();
  t.after(() => engine.close());
  let lost = 0;
  const { edge, capture } = edgeFor(engine, { onLost: () => { lost++; } });
  await edge.join();
  engine.last().send({ type: 'error', code: 'call_ended', terminal: true, message: 'The call ended.' });
  await until(() => !edge.listening);
  assert.equal(capture.stopped, 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(engine.connections.length, 1);
  assert.equal(lost, 0);
});

test('say asks the engine to speak and resolves when heard, or stopped by a barge-in', async t => {
  const engine = await fakeEngine({ outputRate: 24000 });
  t.after(() => engine.close());
  const { edge } = edgeFor(engine);
  await assert.rejects(edge.say('Hello'), /No call is joined/);
  await edge.join();
  const conn = engine.last();
  const played = edge.say(' Hello everyone ');
  const say = await until(() => conn.json.find(m => m.type === 'say'));
  assert.equal(say.text, 'Hello everyone');
  conn.send({ type: 'speech', replyId: 'r1', triggerId: say.sayId });
  conn.speech(0, Buffer.alloc(480));
  conn.send({ type: 'speechEnd', replyId: 'r1' });
  assert.equal(await played, 'played');

  const stopped = edge.say('A long announcement');
  const second = await until(() => conn.json.filter(m => m.type === 'say')[1]);
  conn.send({ type: 'speech', replyId: 'r2', triggerId: second.sayId });
  conn.speech(0, Buffer.alloc(48000));
  conn.send({ type: 'stop', replyId: 'r2' });
  assert.equal(await stopped, 'stopped');

  const refused = edge.say('Again');
  const third = await until(() => conn.json.filter(m => m.type === 'say')[2]);
  conn.send({ type: 'error', sayId: third.sayId, code: 'speech_failed', terminal: false, message: 'The voice service failed.' });
  await assert.rejects(refused, /The voice service failed/);
  assert.equal(edge.listening, true, 'a refused say does not end the call');
  edge.close();
});

test('leave tells the engine, waits for ended and stops the ports', async t => {
  const engine = await fakeEngine();
  t.after(() => engine.close());
  let ended = 0;
  const { edge, capture, hints, playback } = edgeFor(engine, { onEnded: () => { ended++; } });
  await edge.join();
  const conn = engine.last();
  conn.socket.on('message', (data, binary) => {
    if (!binary && JSON.parse(data.toString()).type === 'end') conn.send({ type: 'ended', reason: 'left', summaryMessageId: 'm9' });
  });
  capture.onAudio(Buffer.alloc(100));
  assert.deepEqual(await edge.leave(), { listening: false, callSessionId: edge.callSessionId });
  assert.deepEqual(conn.json.at(-1), { type: 'end', reason: 'left' });
  assert.equal(conn.audio.at(-1).pcm.length, 100, 'the last partial frame is sent before end');
  assert.equal(capture.stopped >= 1 && hints.done && playback.stops >= 1, true);
  assert.equal(ended, 1);
});

test('frames carry kind and a little-endian seq; the engine URL is a ws(s) URL', () => {
  const frame = encodeAudioFrame(FRAME_MIC, 0x01020304, Buffer.from([1, 2, 3, 4]));
  assert.deepEqual([...frame], [1, 4, 3, 2, 1, 1, 2, 3, 4]);
  assert.deepEqual(decodeAudioFrame(frame), { kind: FRAME_MIC, seq: 0x01020304, pcm: Buffer.from([1, 2, 3, 4]) });
  assert.throws(() => decodeAudioFrame(Buffer.from([2, 0, 0, 0, 0, 1])), /invalid audio frame/);
  assert.equal(callEngineURL('http://127.0.0.1:8082/rest/v1/openseal/call'), 'ws://127.0.0.1:8082/rest/v1/openseal/call');
  assert.equal(callEngineURL('https://axiom.example/rest/v1/openseal/call'), 'wss://axiom.example/rest/v1/openseal/call');
  assert.throws(() => callEngineURL('ftp://x/'), /invalid/);
  assert.throws(() => callEngineURL('https://user:pw@x/'), /invalid/);
});
