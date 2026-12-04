import test from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptQueue } from './transcript-queue.mjs';
import { isAddressed } from './attention.mjs';

test('passive lines are recorded; addressed lines start a reply', async () => {
  const recorded = [], replies = [];
  const queue = new TranscriptQueue({ signal: new AbortController().signal,
    postUtterance: async text => { recorded.push(text); return isAddressed(text, ['Meet Swift']) ? { text } : null; },
    reply: async utterance => { replies.push(utterance.text); }, onError: () => assert.fail('unexpected failure') });
  queue.enqueue('The budget is forty dollars');
  queue.enqueue(' Meet Swift, summarize our decision ');
  queue.enqueue('   ');
  queue.enqueue('Let us move to the next topic');
  await queue.drain();
  assert.deepEqual(recorded, ['The budget is forty dollars', 'Meet Swift, summarize our decision', 'Let us move to the next topic']);
  assert.deepEqual(replies, ['Meet Swift, summarize our decision']);
});

test('lines reach chat in order while an agent reply remains pending', async () => {
  const posted = [], replies = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const queue = new TranscriptQueue({ signal: new AbortController().signal,
    postUtterance: async text => { posted.push(text); return { id: text }; },
    reply: async message => { replies.push(message.id); await waiting; }, onError: () => assert.fail('unexpected failure') });
  queue.enqueue('one');
  await queue.drain();
  queue.enqueue('two');
  queue.enqueue('three');
  await queue.drain();
  assert.deepEqual(posted, ['one', 'two', 'three']);
  assert.deepEqual(replies, ['one', 'two', 'three']);
  assert.equal(queue.pendingBytes, 0);
  release();
});

test('a bounded backlog, a failed post and invalid text stop listening once', async () => {
  for (const [first, options] of [['large', { maxPendingBytes: 2 }], ['ok', { postUtterance: async () => { throw new Error('private'); } }],
    [{ not: 'text' }, {}]]) {
    const stages = [];
    const queue = new TranscriptQueue({ signal: new AbortController().signal,
      postUtterance: () => assert.fail('must not post'), reply: () => assert.fail('must not reply'),
      onError: stage => { stages.push(stage); }, ...options });
    queue.enqueue(first);
    await queue.drain();
    await Promise.resolve();
    queue.enqueue('ok');
    await queue.drain();
    assert.equal(stages.length, 1);
    assert.equal(queue.pendingBytes, 0);
  }
});

test('aborted sessions do not post queued lines', async () => {
  const controller = new AbortController();
  const queue = new TranscriptQueue({ signal: controller.signal,
    postUtterance: () => assert.fail('must not post'), onError: () => assert.fail('must not report cancellation') });
  queue.enqueue('words');
  controller.abort();
  await queue.drain();
  assert.equal(queue.pendingBytes, 0);
});

test('a failed post reports its stage with the error that caused it', async () => {
  const refusal = Object.assign(new Error('Cortex refused'), { status: 400 });
  const reported = [];
  const queue = new TranscriptQueue({ signal: new AbortController().signal,
    postUtterance: async () => { throw refusal; }, reply: () => assert.fail('must not reply'),
    onError: (stage, error) => { reported.push([stage, error]); } });
  queue.enqueue('Assistant, can you hear me?');
  await queue.drain();
  await Promise.resolve();
  assert.deepEqual(reported, [['transcript_post', refusal]]);
});
