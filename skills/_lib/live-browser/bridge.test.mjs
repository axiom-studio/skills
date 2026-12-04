import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CortexConversation, cortexRefusal } from './bridge.mjs';

test('status posts refuse a Seal Chat for another agent', async () => {
  const client = new CortexConversation({
    baseURL: 'https://cortex.example/orchestrator/agent/browser/v1/sessions/browser-1/audio/', grant: 'audio-grant',
    tenantID: '7', agentID: '42', conversationID: 'conv-1', sessionID: 'browser-1',
    fetchAPI: async () => ({ ok: true, json: async () => ({ result: {
      id: 'conv-1', scope: { kind: 'tenant', id: '7' }, owner: { type: 'agent', id: '99' },
      status: 'active', lastSequence: 0, revision: 1,
    } }) }),
  });
  await assert.rejects(client.attach(), /does not match/);
});

test('a live browser status appears in Seal Chat without starting another Agent turn', async () => {
  const requests = [];
  const client = new CortexConversation({
    baseURL: 'https://cortex.example/orchestrator/agent/browser/v1/sessions/browser-1/audio/', grant: 'audio-grant',
    tenantID: '7', agentID: '42', conversationID: 'conv-1', sessionID: 'browser-1',
    fetchAPI: async (url, options) => {
      requests.push({ path: new URL(url).pathname, options });
      return { ok: true, json: async () => ({ result: options.method === 'POST'
        ? { conversation: { revision: 3 }, message: { id: 'status-1', sequence: 6 } }
        : { id: 'conv-1', scope: { kind: 'tenant', id: '7' }, owner: { type: 'agent', id: '42' },
          status: 'active', lastSequence: 5, revision: 2 } }) };
    },
  });
  await client.postStatus('I am listening to the page.');
  const body = JSON.parse(requests.at(-1).options.body);
  assert.equal(body.intent, 'update');
  assert.equal(body.requiresResponse, undefined);
  assert.equal(body.content, 'I am listening to the page.');
  assert.equal(body.sender, undefined);
});

test('a status post retries a chat revision conflict with one idempotency key', async () => {
  const posts = [];
  const headers = [];
  let revision = 2;
  const client = new CortexConversation({
    baseURL: 'https://cortex.example/orchestrator/agent/browser/v1/sessions/browser-1/audio/', grant: 'audio-grant',
    tenantID: '7', agentID: '42', conversationID: 'conv-1', sessionID: 'browser-1',
    fetchAPI: async (_url, options) => {
      if (options.method === 'POST') {
        posts.push(JSON.parse(options.body));
        headers.push(options.headers['Idempotency-Key']);
        if (posts.length === 1) { revision = 3; return { ok: false, status: 409 }; }
        return { ok: true, json: async () => ({ result: {
          conversation: { revision: 4 }, message: { id: 'message-1', sequence: 7 }, run: { id: 'run-1' },
        } }) };
      }
      return { ok: true, json: async () => ({ result: {
        id: 'conv-1', scope: { kind: 'tenant', id: '7' }, owner: { type: 'agent', id: '42' },
        status: 'active', lastSequence: revision + 3, revision,
      } }) };
    },
  });
  await client.postStatus('I left the meeting audio.');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map(value => value.expectedRevision), [2, 3]);
  assert.equal(posts[0].idempotencyKey, posts[1].idempotencyKey);
  assert.deepEqual(headers, [posts[0].idempotencyKey, posts[0].idempotencyKey]);
});

test('a refused post carries the HTTP status and Cortex reason, bounded and without the grant', async () => {
  const reason = 'invalid conversation: only service events can record a user initiator';
  const client = new CortexConversation({
    baseURL: 'https://cortex.example/orchestrator/agent/browser/v1/sessions/browser-1/audio/', grant: 'secret-grant',
    tenantID: '7', agentID: '42', conversationID: 'conv-1', sessionID: 'browser-1',
    fetchAPI: async (url, options) => options.method === 'POST'
      ? { ok: false, status: 400, json: async () => ({ code: 400, status: 'Bad Request', error: `${reason}\n${'x'.repeat(500)}` }) }
      : { ok: true, json: async () => ({ result: { id: 'conv-1', scope: { kind: 'tenant', id: '7' }, owner: { type: 'agent', id: '42' }, status: 'active', lastSequence: 5, revision: 2 } }) },
  });
  const error = await client.postStatus('I left the meeting audio.').then(() => assert.fail('posted'), error => error);
  assert.equal(error.status, 400);
  assert.ok(error.message.startsWith(`Cortex refused POST messages: HTTP 400: ${reason} x`));
  assert.ok(!error.message.includes('secret-grant') && !error.message.includes('\n'));
  assert.equal(error.detail.length, 200);
  assert.equal(cortexRefusal(error), `HTTP 400: ${error.detail}`);
  assert.equal(cortexRefusal(new Error('private words')), '');
  const silent = Object.assign(new Error('x'), { status: 502, detail: '' });
  assert.equal(cortexRefusal(silent), 'HTTP 502');
});
