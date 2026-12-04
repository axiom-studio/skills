import { openAudio, SAMPLE_RATE } from './audio.mjs';
import { cortexRefusal } from './bridge.mjs';
import { isAddressed } from './attention.mjs';
import { ReplyInbox } from './reply-inbox.mjs';
import { RealtimeTranscription, speakRealtime } from './speech-gateway.mjs';
import { SpeechPlayback } from './speech-playback.mjs';
import { TranscriptQueue } from './transcript-queue.mjs';
import { voiceFailureMessage } from './voice-failure.mjs';
import { timedVoiceStage } from './voice-latency.mjs';

const LABEL = /^[^\u0000-\u001f\u007f]{1,100}$/;

function label(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !LABEL.test(value.trim())) throw new Error('Invalid speaker label');
  return value.trim();
}

// Site-agnostic listen/speak capabilities for one live browser, through the
// Axiom LLM gateway's realtime sockets with the HelloSeal call's voice
// profile and short-lived grants Cortex issues for this browser session.
//
// Listen: page audio (PulseAudio sink monitor) -> realtime transcription ->
// committed lines in the Seal Chat transcript; lines that address the agent
// become chat utterances, and its replies are spoken back.
// Speak: realtime speech -> PCM -> the page's virtual microphone.
//
// No audio, transcript text, token or provider frame is logged; metrics carry
// only fixed stage names and durations. A failure caused by a Cortex refusal
// also carries its HTTP status and Cortex's short reason.
export class BrowserAudio {
  #route; #conversation; #agentID; #agentLabel; #requestGrants; #speechBaseURL; #openAudio; #WebSocket;
  #audio; #grants; #granting; #renewTimer; #controller = new AbortController();
  #listen; #playback; #speaking = false;

  // grants(): {profile, session, transcriptionToken, speechToken, expiresAt} (BrowserSessionAPI.audioGrants).
  constructor({ route, conversation, agentID, agentLabel = 'Agent', grants, speechBaseURL,
    openAudioStream = openAudio, WebSocketImpl = globalThis.WebSocket }) {
    if (!route?.commands || !conversation || !agentID || typeof grants !== 'function' || !speechBaseURL) {
      throw new Error('Browser audio is unavailable');
    }
    this.#route = route;
    this.#conversation = conversation;
    this.#agentID = String(agentID);
    this.#agentLabel = label(agentLabel, 'Agent');
    this.#requestGrants = grants;
    this.#speechBaseURL = speechBaseURL;
    this.#openAudio = openAudioStream;
    this.#WebSocket = WebSocketImpl;
    this.#playback = new SpeechPlayback(text => this.#play(text), this.#controller.signal);
  }

  get listening() { return Boolean(this.#listen); }

  get state() {
    const profile = this.#grants?.profile;
    return { listening: this.listening, ...(this.#listen ? { speakerLabel: this.#listen.speakerLabel } : {}),
      ...(profile ? { transcriptionModel: profile.transcriptionModel, speechModel: profile.speechModel, voice: profile.voice } : {}) };
  }

  setAgentLabel(value) { this.#agentLabel = label(value, this.#agentLabel); }

  #open() {
    if (this.#controller.signal.aborted) throw new Error('Browser audio is closed');
    if (!this.#audio) {
      this.#audio = this.#openAudio(this.#route.commands);
      this.#audio.input.on('data', chunk => {
        // While the agent speaks the session hears silence, as the call mutes
        // its microphone, so the agent's own voice is never transcribed.
        this.#listen?.transcription.write(this.#speaking ? Buffer.alloc(chunk.length) : chunk);
      });
      this.#audio.input.once('end', () => this.#fail('capture_closed'));
    }
    return this.#audio;
  }

  // The voice profile and grants for its models, requested once and renewed
  // while the browser lives.
  async #ready() {
    if (this.#controller.signal.aborted) throw new Error('Browser audio is closed');
    if (this.#grants) return this.#grants;
    this.#granting ??= this.#requestGrants().then(grants => {
      this.#grants = grants;
      this.#scheduleRenewal(grants.expiresAt);
      return grants;
    }).finally(() => { this.#granting = undefined; });
    return this.#granting;
  }

  // Grants are short-lived. A renewed grant is used by the next socket; an
  // open socket keeps running to its own limits.
  #scheduleRenewal(expiresAt) {
    clearTimeout(this.#renewTimer);
    const delay = Math.max(1000, Date.parse(expiresAt) - Date.now() - 60000);
    this.#renewTimer = setTimeout(async () => {
      try {
        const grants = await this.#requestGrants();
        if (this.#controller.signal.aborted) return;
        this.#grants = grants;
        this.#scheduleRenewal(grants.expiresAt);
      } catch {
        // The next speak or listen asks for grants again.
        this.#grants = undefined;
        this.#fail('grant_renewal');
      }
    }, delay);
    this.#renewTimer.unref?.();
  }

  async #play(text) {
    const audio = this.#open();
    const grants = await this.#ready();
    try {
      await timedVoiceStage('speech', () => speakRealtime(text, {
        baseURL: this.#speechBaseURL, grants, signal: this.#controller.signal, WebSocketImpl: this.#WebSocket,
        play: (pcm, sampleRate) => audio.speak(pcm, sampleRate),
        onPlaybackStart: () => { this.#speaking = true; },
      }));
    } finally { this.#speaking = false; }
    await this.#conversation.appendTranscript(text, this.#agentLabel, this.#controller.signal).catch(() => {});
  }

  async listen({ speakerLabel, wakePhrases = [], speakReplies = true } = {}) {
    const speaker = label(speakerLabel, 'Unknown speaker');
    if (!Array.isArray(wakePhrases) || wakePhrases.length > 8 ||
      wakePhrases.some(value => typeof value !== 'string' || !LABEL.test(value.trim()))) throw new Error('Invalid wake phrases');
    if (typeof speakReplies !== 'boolean') throw new Error('speakReplies must be a boolean');
    await this.#ready();
    const phrases = [this.#agentLabel, ...wakePhrases.map(value => value.trim())];
    if (this.#listen) {
      Object.assign(this.#listen, { speakerLabel: speaker, phrases, speakReplies });
      return this.state;
    }
    this.#open();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.#controller.signal]);
    const listen = { controller, speakerLabel: speaker, phrases, speakReplies };
    const fail = (stage, error) => { if (this.#listen === listen) this.#fail(stage, error); };
    const replies = new ReplyInbox({ agentID: this.#agentID, signal,
      read: (cursor, readSignal) => this.#conversation.request(`messages?afterSequence=${cursor}`, 'GET', undefined, readSignal),
      deliver: reply => listen.speakReplies ? this.#playback.enqueue(reply) : undefined,
      onError: stage => fail(stage) });
    const transcripts = new TranscriptQueue({ signal,
      postUtterance: async text => {
        await this.#conversation.appendTranscript(text, listen.speakerLabel, signal);
        if (!isAddressed(text, listen.phrases)) return null;
        return this.#conversation.postUtterance(text, signal, listen.speakerLabel);
      },
      reply: utterance => replies.register(utterance),
      onError: (stage, error) => fail(stage, error) });
    listen.transcripts = transcripts;
    listen.transcription = new RealtimeTranscription({ baseURL: this.#speechBaseURL, grants: () => this.#grants,
      sampleRate: SAMPLE_RATE, WebSocketImpl: this.#WebSocket,
      onCommit: text => transcripts.enqueue(text), onError: stage => fail(stage) });
    this.#listen = listen;
    try { await this.#conversation.attach(signal); }
    catch {
      this.#stop(listen);
      throw new Error('This browser session cannot post to its conversation');
    }
    try { await timedVoiceStage('transcription_start', () => listen.transcription.start()); }
    catch (error) {
      this.#stop(listen);
      throw new Error(voiceFailureMessage(error.stage));
    }
    return this.state;
  }

  // Stops listening now; the utterance in progress is still committed and
  // posted before the session closes.
  stopListening() {
    const listen = this.#listen;
    this.#listen = undefined;
    if (listen) {
      void listen.transcription.finish().then(() => listen.transcripts.drain()).finally(() => listen.controller.abort());
    }
    return this.state;
  }

  #stop(listen) {
    if (this.#listen === listen) this.#listen = undefined;
    listen.transcription.close();
    listen.controller.abort();
  }

  #fail(stage, error) {
    const listen = this.#listen;
    if (!listen) return;
    this.#stop(listen);
    const refusal = cortexRefusal(error);
    console.warn(JSON.stringify({ event: 'browser_voice_pipeline_failed', stage, ...(refusal ? { refusal } : {}) }));
    const status = refusal ? `${voiceFailureMessage(stage)} Seal Chat refused the post (${refusal}).` : voiceFailureMessage(stage);
    void this.#conversation.postStatus(status, this.#controller.signal).catch(statusError => {
      console.warn(JSON.stringify({ event: 'browser_voice_status_failed', stage, refusal: cortexRefusal(statusError) || 'no response' }));
    });
  }

  // Explicit agent speech. Resolves only after playback into the microphone.
  async speak(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 3000) throw new Error('Speech requires 1-3000 characters');
    await this.#ready();
    this.#open();
    await this.#playback.enqueue(text.trim(), Date.now() + 120000);
    return { delivery: 'played' };
  }

  close() {
    if (this.#listen) this.#stop(this.#listen);
    clearTimeout(this.#renewTimer);
    this.#controller.abort();
    this.#audio?.close();
    this.#audio = undefined;
    this.#grants = undefined;
  }
}
