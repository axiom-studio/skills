import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { BrowserAudio } from './browser-audio.mjs';

const route = { commands: { capture: ['parec', []], playback: () => ['pacat', []] } };
const GATEWAY = 'https://gateway.example/rest/v1/llm-gateway/v1/';
const SESSION = {
  transcription: { commitStrategy: 'vad', vadThreshold: 0.5, minSpeechDurationMs: 100, silenceSeconds: 0.6 },
  speech: { outputFormat: 'pcm_24000', sampleRate: 24000, frameChars: 4000, flushIdleMs: 500, keepaliveMs: 60000 },
};
const PROFILE = { id: 1, name: 'Default', transcriptionModel: 'elevenlabs/scribe_v2_realtime', speechModel: 'elevenlabs/eleven_v4_turbo', voice: 'Rachel' };

// Stands in for the gateway sockets; the wire protocol itself is covered in speech-gateway.test.mjs.
class FakeSocket {
  static all = [];
  readyState = 0; bufferedAmount = 0; sent = [];
  constructor(url, options) {
    this.url = new URL(url);
    this.authorization = options.headers.Authorization;
    FakeSocket.all.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  get speech() { return this.url.pathname.endsWith('/speech/realtime'); }
  send(data) { this.sent.push(JSON.parse(data)); this.onsent?.(JSON.parse(data)); }
  close() { this.readyState = 3; }
  receive(value) { this.onmessage?.({ data: Buffer.isBuffer(value) ? value.buffer.slice(value.byteOffset, value.byteOffset + value.length) : JSON.stringify(value) }); }
}

// A gateway that starts every transcription session and answers speech with PCM.
function autoGateway() {
  FakeSocket.all = [];
  return class extends FakeSocket {
    constructor(url, options) {
      super(url, options);
      if (this.speech) {
        this.onsent = frame => {
          if (!frame.end) return;
          this.receive(Buffer.alloc(480));
          this.receive({ message_type: 'final', characters: 10 });
        };
      } else queueMicrotask(() => this.receive({ message_type: 'session_started' }));
    }
  };
}

function fixture({ failGrant = false } = {}) {
  const transcript = [], utterances = [], statuses = [], spoken = [], grants = [];
  const input = new PassThrough();
  const conversation = {
    attach: async () => ({}),
    appendTranscript: async (text, speaker) => { transcript.push([speaker, text]); return { version: transcript.length }; },
    postUtterance: async (text, _signal, speaker) => {
      if (utterances.refuse) throw utterances.refuse;
      utterances.push([speaker, text]); return { id: `m-${utterances.length}`, sequence: 10 };
    },
    postStatus: async text => { statuses.push(text); },
    request: async () => [{ sequence: 11, replyToMessageId: 'm-1', sender: { type: 'agent', id: 'agent-1' }, audience: { kind: 'channel' }, content: 'Here is the answer.' }],
  };
  const audio = new BrowserAudio({ route, conversation, agentID: 'agent-1', agentLabel: 'Ada', speechBaseURL: GATEWAY,
    WebSocketImpl: autoGateway(),
    grants: async () => {
      grants.push(grants.length);
      if (failGrant) throw new Error('grant denied');
      return { profile: PROFILE, session: SESSION, transcriptionToken: 'stt-token', speechToken: 'tts-token',
        expiresAt: new Date(Date.now() + 600000).toISOString() };
    },
    openAudioStream: () => ({ input, speak: async (pcm, rate) => { spoken.push([pcm.length, rate]); }, close: () => input.end() }) });
  return { audio, input, transcript, utterances, statuses, spoken, grants };
}

const settle = async (check, tries = 100) => { for (let i = 0; i < tries && !check(); i++) await new Promise(resolve => setTimeout(resolve, 20)); };
const transcriber = () => FakeSocket.all.find(socket => !socket.speech);

test('listen streams page audio, routes committed lines and speaks the reply', async () => {
  const f = fixture();
  assert.deepEqual(await f.audio.listen({ speakerLabel: 'Meeting participant' }), { listening: true, speakerLabel: 'Meeting participant',
    transcriptionModel: PROFILE.transcriptionModel, speechModel: PROFILE.speechModel, voice: PROFILE.voice });
  const socket = transcriber();
  assert.equal(socket.authorization, 'Bearer stt-token');
  assert.equal(socket.url.searchParams.get('audio_format'), 'pcm_16000');
  f.input.write(Buffer.alloc(640, 7));
  await settle(() => socket.sent.length === 1);
  assert.deepEqual(Buffer.from(socket.sent[0].audio_base_64, 'base64'), Buffer.alloc(640, 7));
  socket.receive({ message_type: 'partial_transcript', text: 'Ada, can' });
  socket.receive({ message_type: 'committed_transcript', text: 'Ada, can you summarise?' });
  await settle(() => f.spoken.length > 0 && f.transcript.length >= 2);
  assert.deepEqual(f.transcript[0], ['Meeting participant', 'Ada, can you summarise?']);
  assert.deepEqual(f.utterances, [['Meeting participant', 'Ada, can you summarise?']]);
  assert.deepEqual(f.spoken, [[480, 24000]], 'the reply reaches the virtual microphone at the speech rate');
  assert.deepEqual(f.transcript.at(-1), ['Ada', 'Here is the answer.']);
  const speech = FakeSocket.all.find(value => value.speech);
  assert.equal(speech.authorization, 'Bearer tts-token');
  assert.deepEqual(speech.sent, [{ text: 'Here is the answer.' }, { end: true }]);
  assert.deepEqual(f.grants, [0], 'one grant request serves both sockets');
  assert.equal(f.audio.stopListening().listening, false);
  await settle(() => socket.sent.some(frame => frame.commit));
  assert.equal(socket.sent.at(-1).commit, true, 'stopping commits the utterance in progress');
  f.audio.close();
});

test('the session hears silence while the agent speaks', async () => {
  const f = fixture();
  await f.audio.listen({});
  const socket = transcriber();
  const speaking = f.audio.speak('Hello everyone');
  // Playback has started; the speak call waits for the audio to finish.
  await settle(() => f.spoken.length > 0);
  f.input.write(Buffer.alloc(4, 9));
  await settle(() => socket.sent.length === 1);
  await speaking;
  f.input.write(Buffer.alloc(4, 9));
  await settle(() => socket.sent.length === 2);
  assert.deepEqual(socket.sent.map(frame => Buffer.from(frame.audio_base_64, 'base64')), [Buffer.alloc(4), Buffer.alloc(4, 9)]);
  f.audio.close();
});

test('explicit speech uses the profile voice and validates text', async () => {
  const f = fixture();
  assert.deepEqual(await f.audio.speak('Hello everyone'), { delivery: 'played' });
  const speech = FakeSocket.all.find(value => value.speech);
  assert.equal(speech.url.searchParams.get('voice'), 'Rachel');
  assert.equal(speech.url.searchParams.get('output_format'), 'pcm_24000');
  await assert.rejects(f.audio.speak(''), /1-3000/);
  await assert.rejects(f.audio.listen({ speakerLabel: 'bad\nlabel' }), /speaker label/);
  f.audio.close();
  await assert.rejects(f.audio.speak('Hello'), /closed|expired|canceled/);
});

test('a refused audio grant fails without leaking tokens', async () => {
  const f = fixture({ failGrant: true });
  await assert.rejects(f.audio.listen({}), error => !/token/.test(error.message));
  assert.equal(f.audio.listening, false);
  f.audio.close();
});

test('a transcription refusal stops listening with a status in chat', async () => {
  const f = fixture();
  await f.audio.listen({});
  transcriber().receive({ message_type: 'insufficient_credits', error: 'private', status: 402 });
  await settle(() => f.statuses.length === 1);
  assert.equal(f.audio.listening, false);
  assert.match(f.statuses[0], /out of credits/);
  f.audio.close();
});

test('a refused utterance stops listening and reports the Cortex status and reason', async t => {
  const f = fixture();
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(JSON.parse(line)));
  const refusal = Object.assign(new Error('Cortex refused POST messages: HTTP 400: invalid conversation'), { status: 400, detail: 'invalid conversation' });
  await f.audio.listen({ speakerLabel: 'Meeting participant' });
  f.utterances.refuse = refusal;
  transcriber().receive({ message_type: 'committed_transcript', text: 'Ada, can you hear me?' });
  await settle(() => f.statuses.length === 1);
  assert.equal(f.audio.listening, false);
  assert.match(f.statuses[0], /Seal Chat refused the post \(HTTP 400: invalid conversation\)\.$/);
  assert.deepEqual(warnings.find(value => value.event === 'browser_voice_pipeline_failed'),
    { event: 'browser_voice_pipeline_failed', stage: 'transcript_post', refusal: 'HTTP 400: invalid conversation' });
  f.audio.close();
});
