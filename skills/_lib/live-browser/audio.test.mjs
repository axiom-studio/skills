import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { audioCommands, createAudioRoute, openAudio, SAMPLE_RATE } from './audio.mjs';

test('separates page capture from the agent microphone', () => {
  const commands = audioCommands();
  assert.equal(SAMPLE_RATE, 16000);
  assert.ok(commands.capture[1].includes('axiom_page_capture.monitor'));
  assert.ok(commands.playback(24000)[1].includes('axiom_agent_microphone'));
  assert.ok(commands.capture[1].includes('--latency-msec=20'));
  assert.ok(commands.playback(24000)[1].includes('--latency-msec=20'));
  assert.ok(commands.playback(24000)[1].includes('--rate=24000'));
  assert.throws(() => commands.playback(24000.5));
  assert.equal(commands.browserEnv.PULSE_SOURCE, 'axiom_agent_source');
  assert.notEqual(commands.browserEnv.PULSE_SINK, commands.browserEnv.PULSE_SOURCE);
});

test('rejects sink names that could alter process arguments', () => {
  assert.throws(() => audioCommands({ captureSink: '--device=secret' }));
  assert.throws(() => audioCommands({ microphoneSource: 'a b' }));
});

test('each browser gets private PulseAudio devices that are unloaded on close', async () => {
  const calls = [];
  let next = 40;
  const run = async (command, args) => { calls.push([command, ...args]); return { stdout: args[0] === 'load-module' ? `${next++}\n` : '' }; };
  const route = await createAudioRoute('s1', { run });
  assert.equal(route.sink, 'lb_s1_capture');
  assert.equal(route.source, 'lb_s1_source');
  assert.ok(route.commands.capture[1].includes('lb_s1_capture.monitor'));
  assert.ok(route.commands.playback(16000)[1].includes('lb_s1_mic'));
  assert.ok(calls.every(call => call[0] === 'pactl'));
  assert.ok(calls[0].includes('norewinds=1'));
  await route.close();
  assert.deepEqual(calls.slice(-3).map(call => call.slice(1)), [['unload-module', '42'], ['unload-module', '41'], ['unload-module', '40']]);
  await assert.rejects(createAudioRoute('../x', { run }), /invalid/);
});

test('a failed device load releases already allocated devices', async () => {
  const calls = [];
  let loads = 0;
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === 'load-module' && ++loads === 2) throw new Error('pactl stderr must stay private');
    return { stdout: '7' };
  };
  await assert.rejects(createAudioRoute('s2', { run }), /^Error: Browser audio is unavailable$/);
  assert.deepEqual(calls.at(-1), ['unload-module', '7']);
});

test('speech plays at the rate of its PCM and a replaced player does not close capture', async () => {
  const spawned = [];
  const spawnProcess = (command, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), args, killed: false,
      kill() { this.killed = true; this.emit('exit'); } });
    spawned.push(child);
    return child;
  };
  const audio = openAudio(audioCommands(), spawnProcess);
  let ended = 0;
  audio.capture.start(() => {}, () => { ended++; });
  await audio.playback.play(Buffer.alloc(4), 24000);
  await audio.playback.play(Buffer.alloc(4), 24000);
  assert.equal(spawned.length, 2);
  assert.ok(spawned[1].args.includes('--rate=24000'));
  await audio.playback.play(Buffer.alloc(4), 16000);
  assert.equal(spawned.length, 3);
  assert.ok(spawned[1].killed && spawned[2].args.includes('--rate=16000'));
  assert.equal(spawned[0].killed, false, 'capture keeps running');
  spawned[2].emit('exit');
  assert.equal(spawned[0].killed, true, 'the current player ending closes the audio');
  assert.equal(ended, 1, 'capture reports its end');
  await assert.rejects(audio.playback.play(Buffer.alloc(4), 16000), /closed/);
});

test('stopping playback drops buffered speech at once and keeps capture open', async () => {
  const spawned = [];
  const spawnProcess = (command, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough({ highWaterMark: 4 }), args, killed: false,
      kill() { this.killed = true; this.emit('exit'); } });
    spawned.push(child);
    return child;
  };
  const audio = openAudio(audioCommands(), spawnProcess);
  const heard = [];
  audio.capture.start(pcm => heard.push(pcm.length), () => assert.fail('capture must stay open'));
  // A write the player cannot take yet is pending until the stop.
  const pending = audio.playback.play(Buffer.alloc(64), 24000);
  audio.playback.stop();
  await pending;
  assert.ok(spawned[1].killed && spawned[1].stdin.destroyed);
  assert.equal(spawned[0].killed, false);
  spawned[0].stdout.write(Buffer.alloc(8));
  assert.deepEqual(heard, [8]);
  audio.capture.stop();
  spawned[0].stdout.write(Buffer.alloc(8));
  assert.deepEqual(heard, [8], 'a stopped capture delivers nothing');
  await audio.playback.play(Buffer.alloc(2), 24000);
  assert.equal(spawned.length, 3, 'the next reply starts a new player');
  audio.close();
});
