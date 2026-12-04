// Cortex browser-session API client (CORTEX_BROWSER_API_URL, e.g.
// http://sentinel/orchestrator/agent/browser/v1/). Tokens are sent only as
// headers or bodies to that base URL and never appear in errors or logs.
const ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/;

// Selects one host-service invocation grant from the CORTEX_HOST_INVOCATIONS
// binding, a JSON map keyed by audience (for example "host:browser").
export function hostInvocation(binding, audience = 'host:browser') {
  if (binding === undefined || binding === null || binding === '') return undefined;
  try {
    const grants = typeof binding === 'string' ? JSON.parse(binding) : binding;
    if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw new Error();
    const token = grants[audience];
    if (token === undefined) return undefined;
    if (typeof token !== 'string' || !token || token.length > 16384) throw new Error();
    return token;
  } catch {
    // Parser diagnostics may contain the secret input. Never return them.
    throw new Error('Invalid host invocation binding');
  }
}

function text(value, name, pattern) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16384 || (pattern && !pattern.test(value))) {
    throw new Error(`Cortex returned an invalid ${name}`);
  }
  return value;
}

function future(value, name) {
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at <= Date.now()) throw new Error(`Cortex returned an invalid ${name}`);
  return new Date(at).toISOString();
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const VOICE = /^[^\u0000-\u001f\u007f]{1,128}$/;

function voiceProfile(value) {
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.id) || value.id < 1) throw new Error('Cortex returned an invalid voice profile');
  return { id: value.id, name: text(value.name, 'voice profile name'),
    transcriptionModel: text(value.transcriptionModel, 'transcription model', MODEL),
    speechModel: text(value.speechModel, 'speech model', MODEL), voice: text(value.voice, 'voice', VOICE) };
}

function number(value, name, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`Cortex returned an invalid ${name}`);
  }
  return value;
}

// The realtime session parameters of the voice profile, read in this one
// place so the rest of the runtime does not depend on Cortex's field names.
// The live browser hears a conversation, so it uses the "live" pause.
export function voiceSession(value) {
  const transcription = value?.transcription, speech = value?.speech;
  if (!transcription || typeof transcription !== 'object' || !speech || typeof speech !== 'object') {
    throw new Error('Cortex returned invalid voice session parameters');
  }
  const format = /^pcm_([0-9]{4,5})$/.exec(text(speech.outputFormat, 'speech output format'));
  const sampleRate = format ? Number(format[1]) : NaN;
  if (!(sampleRate >= 8000 && sampleRate <= 48000)) throw new Error('Cortex returned an invalid speech output format');
  return {
    transcription: {
      commitStrategy: text(transcription.commitStrategy, 'transcription commit strategy', /^[a-z_]{1,32}$/),
      vadThreshold: number(transcription.vadThreshold, 'VAD threshold', 0, 1),
      minSpeechDurationMs: number(transcription.minSpeechDurationMs, 'minimum speech duration', 0, 10000, true),
      silenceSeconds: number(transcription.silenceSeconds?.live, 'live silence', 0.1, 30),
    },
    speech: {
      outputFormat: speech.outputFormat, sampleRate,
      frameChars: number(speech.frameChars, 'speech frame size', 1, 5000, true),
      flushIdleMs: number(speech.flushIdleMs, 'speech flush delay', 1, 60000, true),
      keepaliveMs: number(speech.keepaliveMs, 'speech keepalive', 1000, 170000, true),
    },
  };
}

// Typed Cortex refusals the agent must explain to the user. Only the code is
// read from the reply; the message is owned here, so server text is never
// relayed.
const TYPED_REFUSALS = Object.freeze({
  browser_no_conversation: 'This task has no conversation to show the live browser in. '
    + 'The live browser only runs for a chat or a task that posts to a conversation; tell the user, and use a non-interactive browser if one is available.',
});

async function typedRefusal(response) {
  if (response.status !== 409) return undefined;
  try {
    const code = (await response.json())?.errorCode;
    return typeof code === 'string' && Object.hasOwn(TYPED_REFUSALS, code) ? code : undefined;
  } catch { return undefined; }
}

export class BrowserSessionAPI {
  #base; #fetch;

  constructor({ baseURL, fetchAPI = fetch }) {
    if (typeof baseURL !== 'string' || !baseURL) throw new Error('Cortex browser API URL is required');
    const base = new URL(baseURL.endsWith('/') ? baseURL : `${baseURL}/`);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Cortex browser API URL is invalid');
    this.#base = base;
    this.#fetch = fetchAPI;
  }

  url(path) { return new URL(path, this.#base); }

  // Raw fetch for presigned object-storage URLs issued by Cortex.
  get fetchAPI() { return this.#fetch; }

  // Base for the session's conversation, messages and transcript routes,
  // authenticated with the session grant (requires host:browser:audio).
  sessionURL(sessionID) { return this.url(`sessions/${encodeURIComponent(text(sessionID, 'session', ID))}/`).toString(); }

  async request(path, { invocation, grant, tenantID, body, method = 'POST', headers: extra = {} }) {
    const headers = { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...extra };
    // Host invocation must be the only identity on registration routes.
    if (invocation) headers['X-Cortex-Host-Invocation'] = invocation;
    else {
      headers.Authorization = `Bearer ${grant}`;
      if (tenantID) headers['X-Tenant-ID'] = String(tenantID);
    }
    let response;
    try {
      response = await this.#fetch(this.url(path), { method, headers, redirect: 'error',
        signal: AbortSignal.timeout(30000), ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) });
    } catch { throw new Error('Cortex browser API is unavailable'); }
    if (!response.ok) {
      const refusal = await typedRefusal(response);
      if (refusal) throw Object.assign(new Error(TYPED_REFUSALS[refusal]), { status: response.status, code: refusal, expose: true });
      throw Object.assign(new Error(`Cortex browser API refused the request (HTTP ${response.status})`), { status: response.status });
    }
    let envelope;
    try { envelope = await response.json(); } catch { throw new Error('Cortex returned no result'); }
    if (!envelope?.result || typeof envelope.result !== 'object') throw new Error('Cortex returned no result');
    return envelope.result;
  }

  // POST sessions (host:browser:session). One browser session per call.
  async register({ invocation, durationMinutes }) {
    text(invocation, 'host invocation');
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 480) throw new Error('Invalid browser duration');
    const result = await this.request('sessions', { invocation, body: { durationMinutes } });
    return {
      sessionId: text(result.sessionId, 'browser session', ID),
      grant: text(result.grant, 'browser grant'),
      expiresAt: future(result.expiresAt, 'browser expiry'),
      tenantId: text(String(result.tenantId ?? ''), 'tenant', ID),
      agentId: text(String(result.agentId ?? ''), 'agent', ID),
      conversationId: text(result.conversationId, 'conversation', ID),
    };
  }

  // POST sessions/{id}/extend with the runtime grant: keeps a live session
  // (for example one waiting for the user) open for durationMinutes more.
  // Cortex caps a session at 8 hours from registration and may rotate the
  // grant; the reply is {expiresAt, grant?}.
  async extend({ sessionId, grant, tenantId }, { durationMinutes }) {
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 480) throw new Error('Invalid browser duration');
    const result = await this.request(`sessions/${encodeURIComponent(text(sessionId, 'session', ID))}/extend`,
      { grant, tenantID: tenantId, body: { durationMinutes } });
    return { expiresAt: future(result.expiresAt, 'browser expiry'),
      ...(result.grant === undefined || result.grant === null || result.grant === '' ? {} : { grant: text(result.grant, 'browser grant') }) };
  }

  // POST sessions/{id}/revoke with the runtime grant.
  async revoke({ sessionId, grant, tenantId }) {
    await this.request(`sessions/${encodeURIComponent(sessionId)}/revoke`, { grant, tenantID: tenantId });
  }

  #session(path, session, options = {}) {
    return this.request(`sessions/${encodeURIComponent(session.sessionId)}/${path}`,
      { grant: session.grant, tenantID: session.tenantId, ...options });
  }

  // POST sessions/{id}/handoff-notice: Cortex posts the take-over link in chat.
  async handoffNotice(session, { handoffId, summary }) {
    return this.#session('handoff-notice', session, { body: { handoffId, summary } });
  }

  // POST sessions/{id}/audio/grants {} -> the voice profile Cortex chose for
  // this agent (the HelloSeal call's profile), the realtime session
  // parameters, and grants for exactly the profile's two models.
  async audioGrants(session) {
    const result = await this.#session('audio/grants', session, { body: {} });
    return { profile: voiceProfile(result.profile), session: voiceSession(result.session),
      transcriptionToken: text(result.transcriptionToken, 'transcription grant'),
      speechToken: text(result.speechToken, 'speech grant'), expiresAt: future(result.expiresAt, 'audio grant expiry') };
  }
}
