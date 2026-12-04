import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { openSpeech, RealtimeTranscription, speakRealtime, speechURL, TIMING, transcriptionURL } from './speech-gateway.mjs';

// A fake LLM gateway speaking just enough RFC 6455 for one client: unfragmented
// masked client frames in, unmasked server frames out.
async function fakeGateway() {
  const connections = [];
  let waiting = [];
  const server = createServer((_, response) => { response.writeHead(404).end(); });
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection = new GatewayConnection(request, socket);
    connections.push(connection);
    for (const resolve of waiting.splice(0)) resolve();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/rest/v1/llm-gateway/v1/`,
    connections,
    async connection(index) {
      while (connections.length <= index) await new Promise(resolve => waiting.push(resolve));
      return connections[index];
    },
    close() { for (const connection of connections) connection.socket.destroy(); server.close(); },
  };
}

class GatewayConnection {
  constructor(request, socket) {
    this.url = new URL(request.url, 'http://gateway');
    this.authorization = request.headers.authorization;
    this.socket = socket;
    this.messages = [];
    this.closed = new Promise(resolve => socket.once('close', resolve));
    this.waiting = [];
    let buffer = Buffer.alloc(0);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        const frame = readFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.size);
        if (frame.opcode === 8) { socket.end(frame.payload.length ? encode(8, frame.payload) : encode(8, Buffer.alloc(0))); continue; }
        this.messages.push(frame.opcode === 1 ? JSON.parse(frame.payload.toString()) : frame.payload);
        for (const resolve of this.waiting.splice(0)) resolve();
      }
    });
    socket.on('error', () => {});
  }

  async message(predicate = () => true) {
    for (;;) {
      const found = this.messages.find(predicate);
      if (found) return found;
      await new Promise(resolve => this.waiting.push(resolve));
    }
  }

  json(value) { this.socket.write(encode(1, Buffer.from(JSON.stringify(value)))); }
  binary(bytes) { this.socket.write(encode(2, bytes)); }
  close(code = 1000, reason = '') {
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code);
    payload.write(reason, 2);
    this.socket.end(encode(8, payload));
  }
  drop() { this.socket.destroy(); }
}

function readFrame(buffer) {
  if (buffer.length < 2) return undefined;
  let length = buffer[1] & 0x7f, offset = 2;
  if (length === 126) { if (buffer.length < 4) return undefined; length = buffer.readUInt16BE(2); offset = 4; }
  else if (length === 127) { if (buffer.length < 10) return undefined; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
  const masked = buffer[1] & 0x80;
  const size = offset + (masked ? 4 : 0) + length;
  if (buffer.length < size) return undefined;
  const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
  const payload = Buffer.from(buffer.subarray(size - length, size));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  return { opcode: buffer[0] & 0x0f, payload, size };
}

function encode(opcode, payload) {
  const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

const GRANTS = Object.freeze({
  profile: { id: 1, name: 'Default', transcriptionModel: 'elevenlabs/scribe_v2_realtime', speechModel: 'elevenlabs/eleven_v4_turbo', voice: 'Rachel' },
  session: {
    transcription: { commitStrategy: 'vad', vadThreshold: 0.5, minSpeechDurationMs: 100, silenceSeconds: 0.6 },
    speech: { outputFormat: 'pcm_24000', sampleRate: 24000, frameChars: 4000, flushIdleMs: 500, keepaliveMs: 60000 },
  },
  transcriptionToken: 'stt-1', speechToken: 'tts-1',
});
const FAST = { ...TIMING, reconnectBaseMs: 5, startTimeoutMs: 2000, reopenTimeoutMs: 2000, stalledUtteranceMs: 20, finishCommitMs: 2000 };

function transcription(gateway, { grants = () => GRANTS, timing = FAST } = {}) {
  const events = { partials: [], commits: [], errors: [] };
  const client = new RealtimeTranscription({ baseURL: gateway.baseURL, grants, sampleRate: 16000, timing,
    onPartial: text => events.partials.push(text), onCommit: text => events.commits.push(text), onError: stage => events.errors.push(stage) });
  return { client, events };
}

const until = async (check, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

test('socket URLs carry the call parameters of the voice profile', () => {
  const transcribe = new URL(transcriptionURL('https://axiom.example/rest/v1/llm-gateway/v1/', GRANTS, 16000));
  assert.equal(`${transcribe.origin}${transcribe.pathname}`, 'wss://axiom.example/rest/v1/llm-gateway/v1/audio/transcriptions/realtime');
  assert.deepEqual([...transcribe.searchParams], [['model', 'elevenlabs/scribe_v2_realtime'], ['credential_source', 'built_in'],
    ['refusal', 'frame'], ['audio_format', 'pcm_16000'], ['commit_strategy', 'vad'], ['vad_silence_threshold_secs', '0.6'],
    ['vad_threshold', '0.5'], ['min_speech_duration_ms', '100']]);
  const speak = new URL(speechURL('http://axiomcloud.svc/rest/v1/llm-gateway/v1', GRANTS));
  assert.equal(`${speak.origin}${speak.pathname}`, 'ws://axiomcloud.svc/rest/v1/llm-gateway/v1/audio/speech/realtime');
  assert.deepEqual([...speak.searchParams], [['model', 'elevenlabs/eleven_v4_turbo'], ['voice', 'Rachel'],
    ['credential_source', 'built_in'], ['refusal', 'frame'], ['output_format', 'pcm_24000']]);
  assert.throws(() => speechURL('ftp://axiom.example/', GRANTS), /must be HTTP/);
});

test('transcription streams PCM, reports partials and commits, and commits the last utterance on finish', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const { client, events } = transcription(gateway);
  const started = client.start();
  const socket = await gateway.connection(0);
  assert.equal(socket.authorization, 'Bearer stt-1');
  assert.equal(socket.url.pathname, '/rest/v1/llm-gateway/v1/audio/transcriptions/realtime');
  assert.equal(socket.url.searchParams.get('audio_format'), 'pcm_16000');
  client.write(Buffer.from([1, 2, 3]));
  assert.equal(socket.messages.length, 0, 'audio before the session starts is not sent');
  socket.json({ message_type: 'session_started' });
  await started;
  // An odd chunk keeps its last byte for the next one, so samples stay aligned.
  client.write(Buffer.from([1, 2, 3]));
  client.write(Buffer.from([4]));
  await until(() => socket.messages.length === 2);
  assert.deepEqual(socket.messages.map(message => [message.message_type, Buffer.from(message.audio_base_64, 'base64'), message.sample_rate, message.commit]),
    [['input_audio_chunk', Buffer.from([1, 2]), 16000, false], ['input_audio_chunk', Buffer.from([3, 4]), 16000, false]]);
  socket.json({ message_type: 'partial_transcript', text: 'Ada can' });
  socket.json({ message_type: 'partial_transcript', text: '(music)' });
  socket.json({ message_type: 'committed_transcript', text: ' Ada, can you summarise? ' });
  socket.json({ message_type: 'committed_transcript', text: '[laughs]' });
  await until(() => events.commits.length === 1 && events.partials.length >= 3);
  assert.deepEqual(events.commits, ['Ada, can you summarise?']);
  assert.deepEqual(events.partials.slice(0, 2), ['Ada can', '']);
  const finished = client.finish();
  const commit = await socket.message(message => message.commit === true);
  assert.equal(Buffer.from(commit.audio_base_64, 'base64').length, 3200);
  assert.ok(Buffer.from(commit.audio_base_64, 'base64').every(byte => byte === 0));
  socket.json({ message_type: 'committed_transcript', text: 'Thanks everyone.' });
  await finished;
  await socket.closed;
  assert.deepEqual(events.commits, ['Ada, can you summarise?', 'Thanks everyone.']);
  assert.deepEqual(events.errors, []);
});

test('a dropped session reopens with the current grant, within the call limits', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  let grants = GRANTS;
  const { client, events } = transcription(gateway, { grants: () => grants });
  const started = client.start();
  (await gateway.connection(0)).json({ message_type: 'session_started' });
  await started;
  grants = { ...GRANTS, transcriptionToken: 'stt-2' };
  (await gateway.connection(0)).drop();
  const reopened = await gateway.connection(1);
  assert.equal(reopened.authorization, 'Bearer stt-2');
  reopened.json({ message_type: 'session_started' });
  // A transient provider error is resumed too.
  reopened.json({ message_type: 'transcriber_error', error: 'private provider text' });
  (await gateway.connection(2)).json({ message_type: 'session_started' });
  (await gateway.connection(2)).close(1011, 'session_time_limit_exceeded');
  (await gateway.connection(3)).json({ message_type: 'session_started' });
  assert.deepEqual(events.errors, []);
  // A fourth drop within the window stops listening.
  (await gateway.connection(3)).drop();
  await until(() => events.errors.length === 1);
  assert.deepEqual(events.errors, ['realtime_transcription_connection_closed']);
  assert.equal(gateway.connections.length, 4);
  client.close();
});

test('words heard but never committed reopen a stalled session', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const grants = { ...GRANTS, session: { ...GRANTS.session, transcription: { ...GRANTS.session.transcription, silenceSeconds: 0.1 } } };
  const { client, events } = transcription(gateway, { grants: () => grants });
  const started = client.start();
  const first = await gateway.connection(0);
  first.json({ message_type: 'session_started' });
  await started;
  first.json({ message_type: 'partial_transcript', text: 'and then' });
  const second = await gateway.connection(1);
  await first.closed;
  assert.deepEqual(events.partials, ['and then', '']);
  assert.deepEqual(events.commits, []);
  second.json({ message_type: 'session_started' });
  client.close();
  await second.closed;
});

test('a refusal frame ends listening without a reconnect and without relaying gateway text', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const { client, events } = transcription(gateway);
  const started = client.start();
  const socket = await gateway.connection(0);
  socket.json({ message_type: 'session_started' });
  await started;
  socket.json({ message_type: 'insufficient_credits', error: 'secret org balance', status: 402 });
  socket.close(1008, 'insufficient_credits');
  await until(() => events.errors.length === 1);
  assert.deepEqual(events.errors, ['realtime_transcription_provider_credits']);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(gateway.connections.length, 1);
});

test('a first session that is refused or never starts fails start() alone', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const refused = transcription(gateway);
  const start = refused.client.start();
  const socket = await gateway.connection(0);
  socket.json({ message_type: 'too_many_sessions', error: 'x' });
  await assert.rejects(start, error => error.stage === 'realtime_transcription_provider_sessions' && !/x/.test(error.message));
  const silent = transcription(gateway, { timing: { ...FAST, startTimeoutMs: 30 } });
  await assert.rejects(silent.client.start(), error => error.stage === 'realtime_transcription_startup_timeout');
  assert.deepEqual([...refused.events.errors, ...silent.events.errors], []);
  assert.equal(gateway.connections.length, 2);
});

test('speech sends text frames and end, and plays the returned PCM at its rate', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const grants = { ...GRANTS, session: { ...GRANTS.session, speech: { ...GRANTS.session.speech, frameChars: 12 } } };
  const played = [];
  let playing = 0;
  const spoken = speakRealtime('Hello everyone, quick update.', { baseURL: gateway.baseURL, grants,
    play: async (pcm, rate) => { played.push([Buffer.from(pcm), rate]); }, onPlaybackStart: () => playing++ });
  const socket = await gateway.connection(0);
  assert.equal(socket.authorization, 'Bearer tts-1');
  assert.equal(socket.url.pathname, '/rest/v1/llm-gateway/v1/audio/speech/realtime');
  await socket.message(message => message.end === true);
  assert.deepEqual(socket.messages, [{ text: 'Hello ' }, { text: 'everyone, ' }, { text: 'quick ' }, { text: 'update.' }, { end: true }]);
  socket.json({ message_type: 'session_started' });
  socket.binary(Buffer.from([1, 2, 3]));
  socket.binary(Buffer.from([4, 5, 6, 7, 8]));
  socket.json({ message_type: 'final', characters: 28 });
  await spoken;
  assert.deepEqual(played, [[Buffer.from([1, 2]), 24000], [Buffer.from([3, 4, 5, 6, 7, 8]), 24000]]);
  assert.equal(playing, 1);
  await socket.closed;
});

test('speech asks for audio after an idle pause and fails on refusals or an early close', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const grants = { ...GRANTS, session: { ...GRANTS.session, speech: { ...GRANTS.session.speech, flushIdleMs: 20 } } };
  const stream = openSpeech({ baseURL: gateway.baseURL, grants, play: async () => {} });
  stream.push('Thinking about it ');
  const first = await gateway.connection(0);
  await first.message(message => message.flush === true);
  stream.end();
  await first.message(message => message.end === true);
  first.json({ message_type: 'insufficient_credits', error: 'private balance', status: 402 });
  await assert.rejects(stream.done, error => /out of credits/.test(error.message) && !/private/.test(error.message));

  const closed = speakRealtime('Hi', { baseURL: gateway.baseURL, grants, play: async () => {} });
  (await gateway.connection(1)).close(1011, '');
  await assert.rejects(closed, /Speech connection closed/);

  const empty = speakRealtime('Hi', { baseURL: gateway.baseURL, grants, play: async () => {} });
  (await gateway.connection(2)).json({ message_type: 'final', characters: 2 });
  await assert.rejects(empty, /No speech audio/);

  const unknown = speakRealtime('Hi', { baseURL: gateway.baseURL, grants, play: async () => {} });
  (await gateway.connection(3)).json({ message_type: 'upstream_error', error: 'ElevenLabs closed the session.' });
  await assert.rejects(unknown, error => error.message === 'Speech stopped: upstream_error: ElevenLabs closed the session.');
});

test('canceled speech closes its socket', async t => {
  const gateway = await fakeGateway();
  t.after(() => gateway.close());
  const controller = new AbortController();
  const spoken = speakRealtime('Hello', { baseURL: gateway.baseURL, grants: GRANTS, signal: controller.signal, play: async () => {} });
  const socket = await gateway.connection(0);
  await socket.message(message => message.end === true);
  controller.abort();
  await assert.rejects(spoken, /canceled/);
  await socket.closed;
});
