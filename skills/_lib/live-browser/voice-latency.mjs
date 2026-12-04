// Metrics contain durations and fixed stage names, never speech or provider bodies.
export async function timedVoiceStage(stage, operation, report = console.info, now = performance.now.bind(performance)) {
  const started = now();
  let outcome = 'ok';
  try { return await operation(); }
  catch (error) { outcome = 'error'; throw error; }
  finally { report(JSON.stringify({ event: 'browser_voice_stage', stage, outcome, durationMs: Math.round(now() - started) })); }
}
