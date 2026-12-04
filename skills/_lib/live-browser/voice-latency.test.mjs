import test from 'node:test';
import assert from 'node:assert/strict';
import { timedVoiceStage } from './voice-latency.mjs';

test('stage metrics exclude provider errors and speech text', async () => {
  const logs = [];
  let clock = 1;
  await assert.rejects(timedVoiceStage('transcription', async () => {
    clock = 26; throw new Error('private provider response');
  }, value => logs.push(JSON.parse(value)), () => clock));
  assert.deepEqual(logs, [{ event: 'browser_voice_stage', stage: 'transcription', outcome: 'error', durationMs: 25 }]);
});
