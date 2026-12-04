import { randomUUID } from 'node:crypto';

// The live browser's own status lines in its Seal Chat, posted through the
// browser session's routes with the session grant. Meeting turns and replies
// are not posted here: the call engine writes them.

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
    this.grant = requireText(grant, 'browser session grant');
    this.tenantID = requireText(tenantID, 'tenant ID');
    this.agentID = requireText(agentID, 'agent deployment ID');
    this.sessionID = requireText(sessionID, 'browser session ID');
    this.fetchAPI = fetchAPI;
    this.conversationID = requireText(conversationID, 'Seal Chat conversation ID');
    this.revision = 0;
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
    return conversation;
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
        return result;
      } catch (error) {
        if (error.status !== 409 || attempt === 2) throw error;
      }
    }
  }

  setGrant(value) {
    this.grant = requireText(value, 'browser session grant');
  }
}
