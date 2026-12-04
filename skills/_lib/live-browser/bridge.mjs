import { randomUUID } from 'node:crypto';

// Generic bridge between a live browser's audio and its Seal Chat. Transcript
// lines and addressed utterances are posted through the browser session's
// audio routes; nothing here knows about a particular website.

function requireText(value, name) {
  if (!value || !String(value).trim()) throw new Error(`${name} is required`);
  return String(value).trim();
}

function endpoint(base, path) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP endpoint is required');
  return new URL(path, url.href.endsWith('/') ? url.href : `${url.href}/`).toString();
}

const REFUSAL_DETAIL_LIMIT = 200;

// Cortex answers a refusal with {"error": "..."}: its own short reason, never
// the request body or a grant. Kept to one bounded line for logs and status.
async function refusalDetail(response) {
  try {
    const body = await response.json();
    if (typeof body?.error !== 'string') return '';
    return body.error.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, REFUSAL_DETAIL_LIMIT);
  } catch { return ''; }
}

// The HTTP status and Cortex's reason when Cortex refused a request; '' for
// any other failure, whose message may hold text that must not be reported.
export function cortexRefusal(error) {
  if (!Number.isInteger(error?.status)) return '';
  return `HTTP ${error.status}${error.detail ? `: ${error.detail}` : ''}`;
}

export class CortexConversation {
  constructor({ baseURL, grant, tenantID, agentID, conversationID, sessionID, fetchAPI = fetch }) {
    this.baseURL = requireText(baseURL, 'Cortex endpoint');
    this.grant = requireText(grant, 'browser audio grant');
    this.tenantID = requireText(tenantID, 'tenant ID');
    this.agentID = requireText(agentID, 'agent deployment ID');
    this.sessionID = requireText(sessionID, 'browser session ID');
    this.fetchAPI = fetchAPI;
    this.conversationID = requireText(conversationID, 'Seal Chat conversation ID');
    this.revision = 0;
    this.sequence = 0;
  }

  async request(path, method = 'GET', body, signal) {
    const response = await this.fetchAPI(endpoint(this.baseURL, path), {
      method,
      headers: {
        Authorization: `Bearer ${this.grant}`,
        'X-Tenant-ID': this.tenantID,
        ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': body.idempotencyKey || randomUUID() } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    if (!response.ok) {
      const detail = await refusalDetail(response);
      const error = new Error(`Cortex refused ${method} ${path.split('?')[0]}: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      error.status = response.status;
      error.detail = detail;
      throw error;
    }
    const envelope = await response.json();
    if (!envelope.result) throw new Error('Cortex returned no result');
    return envelope.result;
  }

  async attach(signal) {
    const conversation = await this.request('conversation', 'GET', undefined, signal);
    if (conversation.id !== this.conversationID || conversation.scope?.kind !== 'tenant' ||
        String(conversation.scope?.id) !== this.tenantID || conversation.owner?.type !== 'agent' ||
        String(conversation.owner?.id) !== this.agentID || conversation.status !== 'active') {
      throw new Error('Seal Chat conversation does not match the active tenant and agent');
    }
    this.revision = conversation.revision;
    this.sequence = conversation.lastSequence;
    return conversation;
  }

  async appendTranscript(text, speaker, signal) {
    // Serialize passive speech and bot playback into one immutable version chain.
    const event = { eventId: randomUUID(), text, speaker, at: new Date().toISOString() };
    const append = async () => {
      const body = { ...event, expectedVersion: this.transcriptVersion ?? 0 };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await this.request('transcript', 'POST', body, signal);
          this.transcriptVersion = result.version;
          return result;
        } catch (error) {
          if (signal?.aborted || attempt === 2 || (error.status && error.status < 500)) throw error;
        }
      }
    };
    const pending = (this.transcriptTail ?? Promise.resolve()).then(append);
    this.transcriptTail = pending;
    return pending;
  }

  async postUtterance(text, signal, speaker = 'Unknown speaker') {
    const result = await this.postMessage({
      intent: 'question',
      content: `Someone speaking in the live browser said (unverified speaker: ${speaker}): ${text}`,
    }, signal);
    if (!result.run) throw new Error('Seal Chat did not start an Agent reply for the spoken utterance');
    return result.message;
  }

  async postStatus(text, signal) {
    const result = await this.postMessage({
      intent: 'update',
      content: text,
    }, signal);
    return result.message;
  }

  async postMessage(body, signal) {
    const idempotencyKey = randomUUID();
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.attach(signal);
      try {
        const result = await this.request('messages', 'POST', {
          ...body, expectedRevision: this.revision, idempotencyKey,
        }, signal);
        this.revision = result.conversation.revision;
        this.sequence = Math.max(this.sequence, result.message.sequence);
        return result;
      } catch (error) {
        if (error.status !== 409 || attempt === 2) throw error;
      }
    }
  }

  async waitForReply(triggerMessageID, timeoutMs = 90000, signal, afterSequence = this.sequence) {
    requireText(triggerMessageID, 'utterance message ID');
    // This read cursor belongs to this reply, not concurrent transcript writes.
    let cursor = afterSequence;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !signal?.aborted) {
      const messages = await this.request(`messages?afterSequence=${cursor}`, 'GET', undefined, signal);
      for (const message of messages) {
        cursor = Math.max(cursor, message.sequence);
        if (message.sender?.type === 'agent' && String(message.sender.id) === this.agentID &&
            message.replyToMessageId === triggerMessageID && message.audience?.kind === 'channel' &&
            typeof message.content === 'string' && message.content.trim()) {
          return message.content.trim();
        }
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return '';
  }

  setGrant(value) {
    this.grant = requireText(value, 'browser audio grant');
  }
}
