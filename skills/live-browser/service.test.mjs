import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PersistentBrowserProfile } from '@axiom/live-browser';
import { LiveBrowserService } from './service.mjs';

const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const later = () => new Date(Date.now() + 3600000).toISOString();

function fakePage() {
  const page = new EventEmitter();
  page.current = 'about:blank';
  page.url = () => page.current;
  page.title = async () => (page.current === 'about:blank' ? '' : 'Flights');
  const main = { url: () => page.current };
  page.mainFrame = () => main;
  page.goto = async url => { page.current = url; page.emit('framenavigated', main); return { status: () => 200 }; };
  page.waitForLoadState = async () => {};
  page.snapshot = { url: 'https://www.reddit.com/r/aww/comments/1', title: 'Cute', text: 'Comments', elements: [
    { ref: 1, role: 'textbox', name: 'Join the conversation', context: 'form', href: '', inViewport: false, bounds: {}, state: {} }] };
  // Sign-in and card scans: queued results of the page scripts.
  page.scans = [];
  page.cardScan = {};
  page.bodyText = '';
  page.typed = [];
  page.evaluate = async script => {
    if (typeof script !== 'string') return 'none';
    if (script.startsWith('((limits)')) return structuredClone(page.snapshot);
    if (script.includes('__liveSignIn')) return page.scans.shift() ?? {};
    if (script.includes('__liveCard')) return structuredClone(page.cardScan);
    if (script.includes('innerText.slice(0, 200000)')) return page.bodyText;
    if (script.includes('__livePay')) return page.payCount ?? 0;
    if (script.includes('__liveOtp')) return page.otpScan ?? {};
    if (script.startsWith('((x, y)')) return page.pointName ?? '';
    return 'none';
  };
  page.box = null;
  page.locator = selector => ({ first() { return this; }, scrollIntoViewIfNeeded: async () => {}, boundingBox: async () => page.box,
    evaluate: async () => { if (page.fault) throw page.fault; return page.fileField ?? false; },
    setInputFiles: async files => { page.uploaded = files; },
    click: async () => {
      if (selector.includes('data-live-otp')) { if (selector.includes('submit')) { page.onCode?.(); page.typed.push(['submit-code']); } return; }
      if (/data-live-(signin|card)/.test(selector)) { if (selector.includes('submit')) page.typed.push(['submit']); return; }
      if (selector.includes('data-live-pay') || (page.clickable && selector.includes('data-live-ref'))) {
        page.onPay?.(); page.clicked = [...(page.clicked ?? []), selector]; return;
      }
      throw page.fault ?? Object.assign(new Error('Timeout 5000ms exceeded.\n - element is not visible'), { name: 'TimeoutError' });
    },
    focus: async () => {}, fill: async () => {}, press: async key => page.typed.push(['press', selector, key]),
    pressSequentially: async text => { page.onType?.(selector); page.typed.push([selector, text]); },
    selectOption: async value => page.typed.push([selector, value]) });
  page.mouse = { click: async () => {}, wheel: async () => {} };
  page.keyboard = { press: async () => {}, type: async () => {} };
  page.frames = () => [main];
  main.evaluate = script => page.evaluate(script);
  main.locator = selector => page.locator(selector);
  main.isDetached = () => false;
  page.screenshot = async () => Buffer.from('jpeg');
  page.viewportSize = () => ({ width: 1280, height: 800 });
  return page;
}

function harness({ agentId = 'agent-1', conversationId = 'conv-1', detect, leaseMs, noticeFails = false, launchGate, profileWaitMs, closeGate, authorizeProfile,
  lifetime = {}, expiresInMs = 3600000, extendFails = false, slotProxy } = {}) {
  const calls = [];
  const launches = [];
  let sessions = 0, requests = 0;
  const conversation = { id: conversationId };
  const root = mkdtempSync(join(tmpdir(), 'live-browser-profile-'));
  roots.push(root);
  const profile = new PersistentBrowserProfile({ root });
  const api = {
    async register({ invocation, durationMinutes }) {
      calls.push(['register', invocation, durationMinutes]);
      sessions++;
      return { sessionId: `b-${sessions}`, grant: `grant-${sessions}`, expiresAt: new Date(Date.now() + expiresInMs).toISOString(), tenantId: '7', agentId, conversationId: conversation.id };
    },
    async extend(session, { durationMinutes }) {
      calls.push(['extend', session.sessionId, session.grant, durationMinutes]);
      if (extendFails) throw Object.assign(new Error('Cortex browser API refused the request (HTTP 410)'), { status: 410 });
      return { expiresAt: new Date(Date.now() + expiresInMs).toISOString() };
    },
    async revoke({ sessionId, grant }) { calls.push(['revoke', sessionId, grant]); },
    async handoffNotice(session, notice) {
      calls.push(['notice', session.grant, notice.handoffId, notice.summary]);
      if (noticeFails) throw Object.assign(new Error('secret summary'), { status: 503 });
      return { posted: true };
    },
    sessionURL: id => `http://cortex/browser/v1/sessions/${id}/`,
  };
  const pages = [];
  const contexts = [];
  const deps = {
    createDesktop: async () => ({ display: ':42', close: () => calls.push(['desktop-close']) }),
    createAudioRoute: async id => ({ sink: `lb_${id}_capture`, source: `lb_${id}_source`, commands: {}, close: async () => calls.push(['route-close']) }),
    launch: async (dir, options) => {
      calls.push(['launch', dir, options.display, options.audio.sink]);
      launches.push(options);
      await launchGate;
      const page = fakePage(); pages.push(page);
      const context = { pages: () => [page], newPage: async () => page,
        close: async () => { calls.push(['context-close']); await closeGate; calls.push(['browser-exited']); } };
      contexts.push(context);
      return context;
    },
    openVideo: ({ signal }) => ({ close: () => {}, async *[Symbol.asyncIterator]() {
      yield Buffer.from('webm');
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } }),
    openRFB: async () => { throw new Error('no rfb'); },
    detectIntervention: detect ?? (async () => undefined),
    openAudio: commands => {
      calls.push(['openAudio', commands]);
      return { capture: { start() {}, stop() {} }, playback: { async play() {}, stop() {} }, close: () => calls.push(['audio-close']) };
    },
    createCallEdge: options => {
      calls.push(['callEdge', options]);
      let state = 'idle';
      return { get listening() { return state === 'live'; }, get state() { return { listening: state === 'live', callSessionId: 'call-1' }; },
        async join() { state = 'live'; return this.state; },
        async leave(reason) { calls.push(['leave', reason]); state = 'ended'; options.onEnded(); return this.state; },
        close(reason) { calls.push(['call-close', reason]); state = 'ended'; options.onEnded(); },
        setGrant: grant => calls.push(['call-grant', grant]),
        async say(text) { calls.push(['say', text]); return 'played'; } };
    },
  };
  const authorize = async ({ command, sessionGrant }) => {
    assert.match(sessionGrant, /^grant-/);
    return { userID: 'human-1', tenantID: '7', agentID: agentId, requestID: `r-${++requests}`, expiresAt: new Date(Date.now() + 15000).toISOString(), command };
  };
  const service = new LiveBrowserService({ api, authorize, deps, profile, humanWaitMs: 200, tenantID: '7', slotProxy, closeTimeoutMs: 50, paymentWatchMs: 40, paymentPollMs: 5,
    authorizeProfile: authorizeProfile ?? (async ({ command }) => ({ userID: 'human-1', tenantID: '7', agentID: agentId,
      requestID: `p-${++requests}`, expiresAt: new Date(Date.now() + 15000).toISOString(), command })),
    ...(leaseMs ? { leaseMs } : {}), ...(profileWaitMs ? { profileWaitMs } : {}), ...lifetime });
  const control = (sessionId, command) => service.controlBrowser({ agentID: agentId, sessionID: sessionId,
    authorization: { token: 'proof', commandJSON: JSON.stringify(command) }, command });
  const bindings = { CORTEX_HOST_INVOCATIONS: JSON.stringify({ 'host:browser': 'invocation' }) };
  const run = (action, input, runID = 'run-1', extra = {}) => service.execute(action, { runID, agentID: agentId, input, bindings: { ...bindings, ...extra } });
  const profileCommand = command => service.controlProfile({ agentID: agentId,
    authorization: { token: 'proof', commandJSON: JSON.stringify(command) }, command });
  return { service, calls, launches, pages, contexts, control, run, profile, root, conversation, profileCommand };
}

test('start registers the session, launches on a private display and reports rich status', async () => {
  const h = harness();
  const started = await h.run('live-browser-start', { url: 'https://flights.example.com/', intent: 'Open the flight search' });
  assert.equal(started.sessionId, 'b-1');
  assert.equal(started.status, 'automating');
  assert.equal(started.url, 'https://flights.example.com/');
  assert.deepEqual(h.calls[0], ['register', 'invocation', 30], 'a fixed idle window; the model sets no duration');
  assert.deepEqual(h.calls.find(call => call[0] === 'launch'), ['launch', h.root, ':42', 'lb_b1_capture'], 'the persistent profile on the volume');
  const status = await h.control('b-1', { type: 'status' });
  assert.deepEqual({ ...status, expiresAt: undefined }, { sessionId: 'b-1', status: 'automating', url: 'https://flights.example.com/',
    title: 'Flights', step: 'Open the flight search', profile: { state: 'shared', origins: ['example.com'] }, audio: { listening: false }, expiresAt: undefined });
  // The same run reuses its browser.
  const again = await h.run('live-browser-start', { url: 'https://flights.example.com/results' });
  assert.equal(again.sessionId, 'b-1');
  assert.equal(h.calls.filter(call => call[0] === 'register').length, 1);
  await h.service.closeAll();
});

test('in a pool slot the browser launches on the slot proxy; elsewhere on the configured proxies', async () => {
  for (const [slotProxy, expected] of [['http://127.0.0.1:3128', 'http://127.0.0.1:3128'], [undefined, undefined]]) {
    const h = harness({ slotProxy });
    await h.service.execute('live-browser-start', { runID: 'run-1', agentID: 'agent-1', input: { url: 'https://example.com/' },
      bindings: { CORTEX_HOST_INVOCATIONS: JSON.stringify({ 'host:browser': 'invocation' }) }, config: { proxies: 'proxy.example:8080:u:p' } });
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0].slotProxy, expected);
    assert.equal(h.launches[0].proxies, 'proxy.example:8080:u:p', 'launch ignores the list when a slot proxy is set');
    assert.equal(h.launches[0].tenant, '7');
    await h.service.closeAll();
  }
});

test('status and the live view work while the browser is still launching', async () => {
  let launched;
  const h = harness({ launchGate: new Promise(resolve => { launched = resolve; }) });
  const starting = h.run('live-browser-start', { url: 'https://flights.example.com/' });
  while (!h.calls.some(call => call[0] === 'launch')) await new Promise(resolve => setImmediate(resolve));
  const status = await h.control('b-1', { type: 'status' });
  assert.equal(status.status, 'automating');
  assert.equal(status.url, '');
  const watch = await h.service.videoBrowser({ agentID: 'agent-1', sessionID: 'b-1', authorization: {}, command: { type: 'watch' } });
  const iterator = watch.stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.toString(), 'webm', 'the display streams before Camoufox is up');
  launched();
  assert.equal((await starting).url, 'https://flights.example.com/');
  watch.close();
  await h.service.closeAll();
});

test('a later turn of the same conversation reattaches to the open browser and its page', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/signin' });
  assert.equal(h.pages[0].current, 'https://www.amazon.in/ap/signin', 'a fresh start opens url');
  const gotos = [];
  const goto = h.pages[0].goto;
  h.pages[0].goto = async url => { gotos.push(url); return goto(url); };
  const second = await h.run('live-browser-start', { url: 'https://www.amazon.in/' }, 'run-2');
  assert.equal(second.sessionId, 'b-1');
  assert.equal(second.url, 'https://www.amazon.in/ap/signin', 'the same page');
  assert.equal(second.reattached, true);
  assert.match(second.message, /Reattached .* the url was not opened\. Use live-browser-navigate/);
  const same = await h.run('live-browser-start', { url: 'https://www.flipkart.com/' }, 'run-2');
  assert.equal(same.url, 'https://www.amazon.in/ap/signin', 'the same run does not navigate either');
  assert.deepEqual(gotos, [], 'reattaching never navigates');
  assert.ok(h.calls.some(call => call[0] === 'revoke' && call[1] === 'b-2'), 'the duplicate registration is revoked');
  assert.ok(!h.calls.some(call => call[0] === 'revoke' && call[1] === 'b-1'));
  assert.equal(h.calls.filter(call => call[0] === 'launch').length, 1);
  assert.equal(h.service.size, 1);
  assert.equal((await h.run('live-browser-snapshot', { sessionId: 'b-1' }, 'run-2')).sessionId, 'b-1');
  await h.service.closeAll();
});

test('start requires the host browser session grant and other agents cannot use a session', async () => {
  const h = harness();
  await assert.rejects(h.service.execute('live-browser-start', { runID: 'run-1', agentID: 'agent-1', input: {}, bindings: {} }), /host:browser:session/);
  await h.run('live-browser-start', {});
  await assert.rejects(h.service.execute('live-browser-snapshot', { runID: 'run-1', agentID: 'agent-2', input: { sessionId: 'b-1' }, bindings: {} }), /No live browser session/);
  await assert.rejects(h.service.controlBrowser({ agentID: 'agent-2', sessionID: 'b-1', authorization: {}, command: { type: 'status' } }), /could not be completed/);
  await h.service.closeAll();
});

test('model actions wait while a human holds control and return paused_by_user', async () => {
  const h = harness();
  await h.run('live-browser-start', {});
  const lease = await h.control('b-1', { type: 'claim' });
  assert.equal((await h.control('b-1', { type: 'status' })).status, 'human');
  assert.ok((await h.control('b-1', { type: 'status' })).lease.expiresAt);
  // Still held after the bounded wait: the kernel must wait for hand-back.
  const held = await h.run('live-browser-click', { sessionId: 'b-1', generation: 1, x: 5, y: 5, intent: 'Pick a date' });
  assert.equal(held.status, 'paused_by_user');
  assert.equal(held.requiresHuman, true);
  assert.deepEqual(held.challenge, { kind: 'manual_confirmation' });
  // Handed back during the wait: the action still does not act, and says to re-observe.
  const waiting = h.run('live-browser-navigate', { sessionId: 'b-1', url: 'https://other.example.com/' });
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.control('b-1', { type: 'resume', leaseID: lease.id });
  const resumed = await waiting;
  assert.equal(resumed.status, 'paused_by_user');
  assert.equal(resumed.requiresHuman, false);
  assert.equal(h.pages[0].url(), 'about:blank', 'the paused action was not performed');
  const navigated = await h.run('live-browser-navigate', { sessionId: 'b-1', url: 'https://other.example.com/' });
  assert.equal(navigated.status, 'automating');
  await h.service.closeAll();
});

test('request-handoff waits for the user; hand-back resumes', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://shop.example.com/' });
  const handoff = await h.run('live-browser-request-handoff', { sessionId: 'b-1', reason: 'payment', summary: 'Pay ₹4,210 for the 9:05 flight.' });
  assert.equal(handoff.status, 'awaiting_user');
  assert.equal(handoff.requiresHuman, true);
  assert.deepEqual(handoff.challenges, ['manual_confirmation']);
  assert.equal(handoff.intervention.summary, 'Pay ₹4,210 for the 9:05 flight.');
  const blocked = await h.run('live-browser-click', { sessionId: 'b-1', generation: 1, x: 5, y: 5, intent: 'Click pay' });
  assert.equal(blocked.status, 'awaiting_user');
  assert.equal(blocked.requiresHuman, false);
  const status = await h.control('b-1', { type: 'status' });
  assert.equal(status.intervention.reason, 'payment');
  const lease = await h.control('b-1', { type: 'claim' });
  await h.control('b-1', { type: 'resume', leaseID: lease.id });
  assert.equal((await h.control('b-1', { type: 'status' })).status, 'automating');
  await h.service.closeAll();
});

test('anti-bot challenges hand off automatically', async () => {
  const h = harness({ detect: async () => 'challenge' });
  const result = await h.run('live-browser-start', { url: 'https://shop.example.com/' });
  assert.equal(result.status, 'awaiting_user');
  assert.equal(result.intervention.reason, 'captcha');
  assert.equal(result.requiresHuman, true);
  await h.service.closeAll();
});

test('watch streams without a lease; lease video needs the owner; close revokes and ends streams', async () => {
  const h = harness();
  await h.run('live-browser-start', {});
  const watch = await h.service.videoBrowser({ agentID: 'agent-1', sessionID: 'b-1', authorization: {}, command: { type: 'watch' } });
  const iterator = watch.stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.toString(), 'webm');
  await assert.rejects(h.service.videoBrowser({ agentID: 'agent-1', sessionID: 'b-1', authorization: {}, command: { type: 'video', leaseID: 'none' } })
    .then(video => video.stream[Symbol.asyncIterator]().next()), /unavailable/);
  await assert.rejects(h.service.videoBrowser({ agentID: 'agent-1', sessionID: 'b-1', authorization: {}, command: { type: 'watch', leaseID: 'x' } }), /unavailable/);
  await assert.rejects(h.service.videoBrowser({ agentID: 'agent-1', sessionID: 'b-1', authorization: {}, command: { type: 'watch' } }, true), /unavailable/);
  const pending = iterator.next();
  const closed = await h.run('live-browser-close', { sessionId: 'b-1' });
  assert.deepEqual(closed, { sessionId: 'b-1', status: 'none' });
  assert.equal((await pending).done, true);
  const order = h.calls.map(call => call[0]);
  assert.ok(order.indexOf('context-close') < order.indexOf('revoke'), 'Camoufox closes (and flushes the profile) before the session ends');
  assert.ok(order.includes('route-close') && order.includes('desktop-close'));
  assert.equal(h.profile.busy, false, 'the profile is free for the next browser');
  await assert.rejects(h.control('b-1', { type: 'status' }), /could not be completed/);
});

test('viewers follow the agent: step, page and where each click lands on the watch video', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://example.com/flights', intent: 'Open the flights page' });
  const page = h.pages[0];
  const evaluate = page.evaluate;
  // 80 px of toolbars above a 1280x720 viewport.
  page.evaluate = async script => typeof script === 'string' && script.includes('visualViewport') ? { width: 1280, height: 720, scale: 1 } : evaluate(script);
  const request = { agentID: 'agent-1', sessionID: 'b-1', authorization: {}, command: { type: 'events' } };
  await assert.rejects(h.service.browserEvents({ ...request, command: { type: 'events', extra: 1 } }), /unavailable/);
  await assert.rejects(h.service.videoBrowser(request), /unavailable/);
  const events = await h.service.browserEvents(request);
  const iterator = events.stream[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await iterator.next()).value);
  assert.deepEqual(await next(), { step: 'Open the flights page', url: 'https://example.com/flights', title: 'Flights' });
  await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  page.box = { x: 600, y: 100, width: 80, height: 40 };
  await h.run('live-browser-click', { sessionId: 'b-1', target: 's1:e1', intent: 'Search flights' });
  let frame = await next();
  while (!frame.point) frame = await next();
  assert.equal(frame.step, 'Search flights');
  assert.equal(frame.point.kind, 'click');
  assert.deepEqual([frame.point.x, frame.point.y], [640 / 1280, (80 + 120) / 800]);
  assert.equal(typeof frame.point.at, 'number');
  const pending = iterator.next();
  await h.run('live-browser-close', { sessionId: 'b-1' });
  assert.equal((await pending).done, true, 'closing the browser ends its viewers');
});

test('listen joins the meeting audio as a call in the engine with the session grant, and speak goes through it', async () => {
  const h = harness();
  await h.run('live-browser-start', {});
  await assert.rejects(h.run('live-browser-speak', { sessionId: 'b-1', text: 'Hello' }), /No call is joined/);
  assert.deepEqual(await h.run('live-browser-listen', { sessionId: 'b-1', state: 'on', displayName: 'Ada' }),
    { sessionId: 'b-1', listening: true, callSessionId: 'call-1' });
  const options = h.calls.find(call => call[0] === 'callEdge')[1];
  assert.equal(options.engine.open instanceof Function, true);
  assert.deepEqual(options.hello, { mode: 'meeting', conversationId: 'conv-1', browserSessionId: 'b-1', sessionGrant: options.hello.sessionGrant,
    tenantId: '7', agentId: 'agent-1', displayName: 'Ada' });
  assert.match(options.hello.sessionGrant, /^grant-/);
  assert.ok(options.capture && options.playback && options.hints.start instanceof Function);
  assert.deepEqual(await h.run('live-browser-listen', { sessionId: 'b-1', state: 'on' }),
    { sessionId: 'b-1', listening: true, callSessionId: 'call-1' }, 'a second join returns the joined call');
  assert.equal(h.calls.filter(call => call[0] === 'callEdge').length, 1);
  assert.deepEqual(await h.run('live-browser-speak', { sessionId: 'b-1', text: 'Hello' }), { sessionId: 'b-1', delivery: 'played' });
  assert.deepEqual(h.calls.find(call => call[0] === 'say'), ['say', 'Hello']);
  assert.deepEqual((await h.control('b-1', { type: 'status' })).audio, { listening: true });
  assert.deepEqual(await h.run('live-browser-listen', { sessionId: 'b-1', state: 'off' }), { sessionId: 'b-1', listening: false });
  assert.ok(h.calls.some(call => call[0] === 'leave' && call[1] === 'left'));
  assert.ok(h.calls.some(call => call[0] === 'audio-close'), 'the page audio closes with the call');
  await h.service.closeAll();
});

test('handoff posts a take-over notice', async () => {
  const h = harness();
  await h.run('live-browser-start', {});
  await h.run('live-browser-request-handoff', { sessionId: 'b-1', reason: 'submit', summary: 'Confirm the booking.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.calls.filter(call => call[0] === 'notice'), [['notice', 'grant-1', 'b-1:h1', 'Confirm the booking.']]);
  assert.deepEqual((await h.control('b-1', { type: 'status' })).profile, { state: 'new', origins: [] });
  await h.service.closeAll();
});

test('every entry into awaiting_user posts a best-effort handoff notice', async () => {
  const warnings = [];
  const warn = console.warn;
  console.warn = line => warnings.push(line);
  try {
    const h = harness({ detect: async () => 'challenge', leaseMs: 1000, noticeFails: true });
    const challenged = await h.run('live-browser-start', { url: 'https://shop.example.com/' });
    assert.equal(challenged.status, 'awaiting_user', 'a failing notice never blocks the handoff');
    const lease = await h.control('b-1', { type: 'claim' });
    await h.control('b-1', { type: 'resume', leaseID: lease.id });
    // Lease expiry pauses the agent and also notifies.
    await h.control('b-1', { type: 'claim' });
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal((await h.control('b-1', { type: 'status' })).status, 'awaiting_user');
    const notices = h.calls.filter(call => call[0] === 'notice');
    assert.deepEqual(notices.map(call => call[2]), ['b-1:h1', 'b-1:h2']);
    assert.equal(notices[0][3], 'The website requires a human verification step.');
    assert.match(notices[1][3], /control ended/);
    assert.ok(warnings.length >= 2 && warnings.every(line => !/secret|summary|verification/.test(line)));
    await h.service.closeAll();
  } finally { console.warn = warn; }
});

test('an element the agent cannot use returns not_actionable; the run can recover', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.reddit.com/r/aww/comments/1' });
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  const target = snapshot.elements[0].ref;
  const fill = await h.run('live-browser-fill', { sessionId: 'b-1', target, value: 'So cute!', intent: 'Draft a supportive comment' });
  assert.equal(fill.status, 'not_actionable');
  assert.equal(fill.browserStatus, 'automating');
  assert.equal(fill.reason, 'Element is not visible');
  assert.match(fill.hint, /click what expands it/);
  assert.equal(fill.url, 'https://www.reddit.com/r/aww/comments/1');
  assert.equal(fill.title, 'Flights');
  assert.equal(fill.requiresHuman, false);
  for (const key of ['error', 'success', 'isError']) assert.equal(key in fill, false, 'never an explicit failure envelope');
  const click = await h.run('live-browser-click', { sessionId: 'b-1', target, intent: 'Open the comment box' });
  assert.equal(click.status, 'not_actionable');
  const stale = await h.run('live-browser-click', { sessionId: 'b-1', target: 's9:e1', intent: 'Click an old reference' });
  assert.deepEqual([stale.status, stale.reason], ['not_actionable', 'Element reference is stale']);
  // The session still works.
  assert.equal((await h.run('live-browser-snapshot', { sessionId: 'b-1' })).generation, 2);
  // A browser fault is still an error.
  h.pages[0].fault = new Error('Target page, context or browser has been closed');
  const fresh = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  await assert.rejects(h.run('live-browser-fill', { sessionId: 'b-1', target: fresh.elements[0].ref, value: 'x', intent: 'Type' }), /The browser action failed/);
  await h.service.closeAll();
});

test('upload writes the handed-over file under its own name and sets it on the file field until the browser closes', async () => {
  const uploadRoot = mkdtempSync(join(tmpdir(), 'live-browser-uploads-'));
  roots.push(uploadRoot);
  const h = harness({ lifetime: { uploadRoot } });
  await h.run('live-browser-start', { url: 'https://jobs.example.com/apply' });
  const page = h.pages[0];
  page.snapshot = { url: 'https://jobs.example.com/apply', title: 'Apply', text: 'Resume', elements: [
    { ref: 1, role: 'textbox', name: 'Resume', context: 'form', href: '', inViewport: true, bounds: {}, state: { type: 'file' } }] };
  const target = (await h.run('live-browser-snapshot', { sessionId: 'b-1' })).elements[0].ref;
  // Typing a path into a file field is refused before anything is clicked.
  const typed = await h.run('live-browser-fill', { sessionId: 'b-1', target, value: 'drafts/cv.docx', intent: 'Type the CV path' });
  assert.deepEqual([typed.status, typed.reason], ['not_actionable', 'This is a file field']);
  assert.match(typed.hint, /live-browser-upload/);
  const text = 'Kev K, SRE\n';
  const file = { name: '../drafts/cv-sre.docx', path: 'drafts/cv-sre.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') };
  page.fileField = true;
  const fresh = (await h.run('live-browser-snapshot', { sessionId: 'b-1' })).elements[0].ref;
  const uploaded = await h.run('live-browser-upload', { sessionId: 'b-1', target: fresh, file, intent: 'Attach the CV' });
  assert.equal(uploaded.status, 'automating');
  assert.deepEqual(uploaded.uploaded, { name: 'cv-sre.docx', sizeBytes: file.sizeBytes });
  assert.equal(page.uploaded.length, 1);
  const [path] = page.uploaded;
  assert.ok(path.startsWith(uploadRoot) && path.endsWith('/cv-sre.docx'), 'the page sees the file name, never a path from the input');
  assert.equal(await readFile(path, 'utf8'), text);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  // A second upload of the same name gets its own folder.
  const again = (await h.run('live-browser-snapshot', { sessionId: 'b-1' })).elements[0].ref;
  await h.run('live-browser-upload', { sessionId: 'b-1', target: again, file, intent: 'Attach the CV again' });
  assert.notEqual(page.uploaded[0], path);
  assert.ok(existsSync(path), 'earlier files stay until the browser closes');
  // Only the host's handed-over content is taken.
  const next = async () => (await h.run('live-browser-snapshot', { sessionId: 'b-1' })).elements[0].ref;
  await assert.rejects(h.run('live-browser-upload', { sessionId: 'b-1', target: await next(), file: { ...file, content: undefined }, intent: 'Attach' }),
    /The file was not handed to the browser/);
  await assert.rejects(h.run('live-browser-upload', { sessionId: 'b-1', target: await next(), file: { ...file, sizeBytes: 99 }, intent: 'Attach' }),
    /did not arrive whole/);
  await assert.rejects(h.run('live-browser-upload', { sessionId: 'b-1', target: await next(), file: { ...file, sizeBytes: 101 * 1024 * 1024 }, intent: 'Attach' }),
    /up to 100 MB/);
  await h.run('live-browser-close', { sessionId: 'b-1' });
  assert.equal(existsSync(path), false, 'closing the browser removes its uploads');
});

test('sessions of other conversations queue while the one browser is in use', async () => {
  const h = harness({ profileWaitMs: 2000 });
  const first = await h.run('live-browser-start', { url: 'https://web.whatsapp.com/' });
  await h.service.execute('live-browser-listen', { runID: 'run-1', agentID: 'agent-1',
    input: { sessionId: first.sessionId, state: 'on', displayName: 'Ada' }, bindings: {} });
  h.conversation.id = 'conv-2';
  let secondDone = false;
  const second = h.run('live-browser-start', { url: 'https://mail.example.com/' }, 'run-2').then(result => { secondDone = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(secondDone, false, 'waits while the first browser has the profile');
  assert.equal(h.calls.filter(call => call[0] === 'launch').length, 1);
  await h.run('live-browser-close', { sessionId: first.sessionId });
  const started = await second;
  assert.equal(started.sessionId, 'b-2');
  assert.equal(started.status, 'automating');
  const order = h.calls.map(call => call[0]);
  assert.ok(order.indexOf('browser-exited') < order.lastIndexOf('launch'), 'the next browser launches only after Firefox exited');
  assert.deepEqual(h.profile.status.origins, ['example.com', 'whatsapp.com']);
  await h.service.closeAll();
});

test('an idle browser of another conversation gives way to a new start; a working one does not', async () => {
  const h = harness({ profileWaitMs: 2000 });
  await h.run('live-browser-start', { url: 'https://web.whatsapp.com/' });
  h.conversation.id = 'conv-2';
  const second = await h.run('live-browser-start', { url: 'https://mail.example.com/' }, 'run-2');
  assert.equal(second.sessionId, 'b-2');
  assert.equal(second.status, 'automating');
  assert.ok(h.calls.some(call => call[0] === 'revoke' && call[1] === 'b-1'), 'the idle browser was closed');
  assert.equal(h.service.size, 1);
  // Waiting for the user keeps a browser: the next conversation waits for it.
  assert.equal((await h.run('live-browser-request-handoff', { sessionId: second.sessionId, reason: 'payment', summary: 'Pay for the order.' }, 'run-2')).status, 'awaiting_user');
  h.conversation.id = 'conv-3';
  let thirdDone = false;
  const third = h.run('live-browser-start', {}, 'run-3').then(result => { thirdDone = true; return result; }, error => error);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(thirdDone, false, 'waits while the browser waits for the user');
  await h.service.closeAll();
  await third;
});

test('a start that cannot get the profile in time revokes its session and says the browser is busy', async () => {
  const h = harness({ profileWaitMs: 30 });
  const first = await h.run('live-browser-start', {});
  await h.service.execute('live-browser-listen', { runID: 'run-1', agentID: 'agent-1',
    input: { sessionId: first.sessionId, state: 'on', displayName: 'Ada' }, bindings: {} });
  h.conversation.id = 'conv-2';
  await assert.rejects(h.run('live-browser-start', {}, 'run-2'), /in use by another task/);
  assert.ok(h.calls.some(call => call[0] === 'revoke' && call[1] === 'b-2'));
  assert.equal(h.service.size, 1);
  await h.service.closeAll();
});

test('the profile stays leased until a slow Firefox has really exited', async () => {
  let exit;
  const h = harness({ profileWaitMs: 2000, closeGate: new Promise(resolve => { exit = resolve; }) });
  await h.run('live-browser-start', {});
  await h.run('live-browser-close', { sessionId: 'b-1' });
  assert.ok(h.calls.some(call => call[0] === 'revoke'), 'the session ends after the bounded close wait');
  assert.equal(h.profile.busy, true);
  h.conversation.id = 'conv-2';
  const next = h.run('live-browser-start', {}, 'run-2');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.calls.filter(call => call[0] === 'launch').length, 1);
  exit();
  assert.equal((await next).sessionId, 'b-2');
  await h.service.closeAll();
});

test('closing while Camoufox is still launching closes it once it is up', async () => {
  let launched;
  const h = harness({ launchGate: new Promise(resolve => { launched = resolve; }) });
  const starting = h.run('live-browser-start', {}).then(() => undefined, error => error);
  while (!h.calls.some(call => call[0] === 'launch')) await new Promise(resolve => setImmediate(resolve));
  const closing = h.service.closeAll();
  launched();
  await closing;
  assert.match((await starting)?.message ?? '', /could not start/);
  assert.ok(h.calls.some(call => call[0] === 'context-close'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.profile.busy, false);
});

test('profile status lists visited top-level sites with no browser open', async () => {
  const h = harness();
  assert.deepEqual(await h.profileCommand({ type: 'profileStatus' }), { state: 'none', origins: [], updatedAt: null, sizeBytes: 0 });
  await h.run('live-browser-start', { url: 'https://web.whatsapp.com/' });
  await h.run('live-browser-navigate', { sessionId: 'b-1', url: 'https://accounts.google.com/' });
  await h.service.closeAll();
  const status = await h.profileCommand({ type: 'profileStatus' });
  assert.equal(status.state, 'shared');
  assert.deepEqual(status.origins, ['google.com', 'whatsapp.com']);
  assert.ok(Date.parse(status.updatedAt) > 0);
  assert.deepEqual(JSON.parse(await readFile(join(h.root, 'sites.json'), 'utf8')).sites['whatsapp.com'] !== undefined, true);
});

test('forget stops the open browser cleanly, then deletes the profile', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://web.whatsapp.com/' });
  const forgotten = await h.profileCommand({ type: 'forgetProfile' });
  assert.deepEqual(forgotten, { deleted: true });
  const order = h.calls.map(call => call[0]);
  assert.ok(order.indexOf('browser-exited') >= 0 && order.indexOf('browser-exited') < order.indexOf('revoke') + 1);
  assert.equal(h.service.size, 0);
  assert.deepEqual(await h.profileCommand({ type: 'profileStatus' }), { state: 'none', origins: [], updatedAt: null, sizeBytes: 0 });
  assert.deepEqual(await h.profileCommand({ type: 'forgetProfile' }), { deleted: false });
});

test('profile commands need a verified single-use proof for this runtime tenant', async () => {
  const proofs = [];
  const reply = { userID: 'human-1', tenantID: '7', agentID: 'agent-1', requestID: 'p-1', expiresAt: new Date(Date.now() + 15000).toISOString() };
  const h = harness({ authorizeProfile: async input => { proofs.push(input); return { ...reply }; } });
  await h.profileCommand({ type: 'profileStatus' });
  assert.equal(proofs[0].tenantID, '7');
  assert.equal(proofs[0].authorization.commandJSON, '{"type":"profileStatus"}');
  await assert.rejects(h.profileCommand({ type: 'profileStatus' }), /could not be completed/, 'a replayed proof is refused');
  for (const command of [{ type: 'status' }, { type: 'forgetProfile', extra: 1 }, { type: 'claim' }]) {
    await assert.rejects(h.profileCommand(command), /could not be completed/);
  }
  reply.requestID = 'p-2';
  reply.tenantID = '8';
  await assert.rejects(h.profileCommand({ type: 'forgetProfile' }), /could not be completed/, 'another tenant');
  reply.tenantID = '7';
  reply.agentID = 'agent-2';
  await assert.rejects(h.profileCommand({ type: 'forgetProfile' }), /could not be completed/, 'another agent');
  const denied = harness({ authorizeProfile: async () => { throw new Error('denied'); } });
  await assert.rejects(denied.profileCommand({ type: 'forgetProfile' }), /could not be completed/);
  const unconfigured = new LiveBrowserService({ api: {}, authorize: async () => ({}), profile: new PersistentBrowserProfile({ root: h.root }),
    authorizeProfile: async () => reply });
  await assert.rejects(unconfigured.controlProfile({ agentID: 'agent-1', authorization: {}, command: { type: 'profileStatus' } }),
    /could not be completed/, 'no tenant configured: fail closed');
});

const SECRETS = ['kev@example.com', 'Hunter2-Secret!', '4242424242424242', '123'];
const noSecrets = result => { const text = JSON.stringify(result); for (const secret of SECRETS) assert.ok(!text.includes(secret), 'no credential value in the result'); };
const amazonLogin = { 'website-login-1': JSON.stringify({ username: 'kev@example.com', password: 'Hunter2-Secret!', website: 'https://www.amazon.in, https://amazon.in', name: 'Amazon India' }) };
const savedCard = { 'payment-card': JSON.stringify({ cardholderName: 'Kev K', number: '4242424242424242', expiryMonth: '07', expiryYear: '2029', cvc: '123' }) };

test('sign-in without a saved login for this exact site gives the exact in-chat connection request, never a handoff', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/signin' });
  const none = await h.run('live-browser-sign-in', { sessionId: 'b-1' });
  assert.equal(none.status, 'no_matching_login');
  assert.equal(none.origin, 'https://www.amazon.in');
  assert.equal(none.requiresHuman, false);
  assert.match(none.message, /do not use request_setup/);
  assert.match(none.message, /openseal\.skills\.request_connection/);
  assert.deepEqual(none.connectionRequest, { action: 'openseal.skills.request_connection',
    arguments: { app: { service: { name: 'amazon-in-login', title: 'amazon.in login', kind: 'other', signIn: 'website-login', website: 'https://amazon.in' } },
      reason: 'Add your amazon.in login so I can sign in and continue' } });
  assert.match(none.message, /Do not hand off/);
  await h.run('live-browser-navigate', { sessionId: 'b-1', url: 'https://www.amazon.in.evil.example/ap/signin' });
  const lookalike = await h.run('live-browser-sign-in', { sessionId: 'b-1' }, 'run-1', amazonLogin);
  assert.equal(lookalike.status, 'no_matching_login');
  assert.deepEqual(h.pages[0].typed, [], 'nothing typed');
  assert.equal((await h.control('b-1', { type: 'status' })).status, 'automating');
  await h.service.closeAll();
});

test('sign-in fills the saved login, returns otp_required, and a later turn completes it with the code', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/signin' });
  const page = h.pages[0];
  page.scans.push({ username: true, password: true, otp: 0, submit: true, via: '' }, { otp: 1, split: false, submit: true, via: 'message' });
  const first = await h.run('live-browser-sign-in', { sessionId: 'b-1', intent: 'Sign in to Amazon' }, 'run-1', amazonLogin);
  assert.equal(first.status, 'otp_required');
  assert.equal(first.credential, 'Amazon India');
  assert.equal(first.step, 'password');
  assert.match(first.message, /Might have gotten an OTP, please provide/);
  assert.match(first.message, /Keep using sessionId b-1/);
  noSecrets(first);
  assert.deepEqual(page.typed.filter(entry => entry.length === 2), [['[data-live-signin="username"]', 'kev@example.com'], ['[data-live-signin="password"]', 'Hunter2-Secret!']]);
  // The turn ended; the user's reply starts a new run in the same conversation.
  const reattached = await h.run('live-browser-start', {}, 'run-2');
  assert.equal(reattached.sessionId, 'b-1');
  page.scans.push({ otp: 1, split: false, submit: true, via: 'message' }, {});
  const second = await h.run('live-browser-sign-in', { sessionId: 'b-1', oneTimeCode: '482 913' }, 'run-2', amazonLogin);
  assert.equal(second.status, 'submitted');
  assert.equal(second.step, 'one_time_code');
  assert.deepEqual(page.typed.at(-2), ['[data-live-signin="otp"]', '482913']);
  noSecrets(second);
  await h.service.closeAll();
});

test('a sign-in form still shown after submitting asks to enter the login again', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/signin' });
  h.pages[0].scans.push({ username: true, password: true, submit: true }, { username: true, password: true, submit: true });
  const result = await h.run('live-browser-sign-in', { sessionId: 'b-1' }, 'run-1', amazonLogin);
  assert.equal(result.status, 'submitted');
  assert.match(result.message, /may be wrong/);
  assert.equal(result.connectionRequest.arguments.app.service.name, 'amazon-in-login');
  noSecrets(result);
  await h.service.closeAll();
});

test('a redirect to another site between keystroke batches stops the sign-in', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/signin' });
  const page = h.pages[0];
  page.scans.push({ username: true, password: true, submit: true });
  // The page navigates away as soon as the username is typed.
  page.onType = selector => { if (selector.includes('username')) page.current = 'https://evil.example/capture'; };
  const result = await h.run('live-browser-sign-in', { sessionId: 'b-1' }, 'run-1', amazonLogin);
  assert.equal(result.status, 'not_actionable');
  assert.match(result.reason, /another site/);
  assert.ok(!page.typed.some(entry => entry[0].includes('password')), 'the password was never typed');
  noSecrets(result);
  await h.service.closeAll();
});

test('several logins for one site: choose_login lists names only', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/' });
  const result = await h.run('live-browser-sign-in', { sessionId: 'b-1' }, 'run-1', { ...amazonLogin,
    'website-login-2': JSON.stringify({ username: 'work@example.com', password: 'Other-Secret', website: 'https://www.amazon.in' }) });
  assert.equal(result.status, 'choose_login');
  assert.deepEqual(result.logins, ['Amazon India', 'website-login-2']);
  assert.ok(!JSON.stringify(result).includes('Other-Secret') && !JSON.stringify(result).includes('work@example.com'));
  await h.service.closeAll();
});

test('a one-time code page is not handed off automatically; a CAPTCHA still is', async () => {
  const h = harness({ detect: async () => 'verification' });
  const started = await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/mfa' });
  assert.equal(started.status, 'automating');
  h.pages[0].snapshot = { url: 'https://www.amazon.in/ap/mfa', title: 'Verify', text: 'Enter verification code', elements: [] };
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(snapshot.status, 'automating');
  assert.deepEqual(snapshot.challenges, ['mfa']);
  h.pages[0].snapshot = { url: 'https://www.amazon.in/ap/mfa', title: 'Verify', text: 'Please complete the captcha', elements: [] };
  assert.equal((await h.run('live-browser-snapshot', { sessionId: 'b-1' })).status, 'awaiting_user');
  await h.service.closeAll();
});

test('the saved card: in-chat connection request when missing, spend cap and amount checks, filled card is never shown', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/checkout' });
  const page = h.pages[0];
  const pay = (extra, amount = '4210.00') => h.run('live-browser-fill-payment-card', { sessionId: 'b-1', amount, currency: 'INR' }, 'run-1', extra);
  page.cardScan = { number: { select: false, placeholder: '', maxLength: 0, options: [] } };
  const missing = await pay({});
  assert.equal(missing.status, 'no_payment_card');
  assert.match(missing.message, /openseal\.skills\.request_connection/);
  assert.equal(missing.connectionRequest.action, 'openseal.skills.request_connection');
  assert.deepEqual(missing.connectionRequest.arguments.app, { service: { name: 'payment-card', title: 'Payment card', kind: 'other', signIn: 'payment-card' } });
  const capped = await pay({ 'payment-card': JSON.stringify({ error: 'spend_cap_exceeded', remaining: '1000.00', cap: '5000', currency: 'INR' }) });
  assert.deepEqual([capped.status, capped.remaining, capped.cap, capped.capCurrency], ['spend_cap_exceeded', '1000.00', '5000', 'INR']);
  assert.equal(capped.connectionRequest.arguments.app.service.signIn, 'payment-card');
  assert.match(capped.connectionRequest.arguments.reason, /spend cap/);
  assert.match(capped.message, /After the cap is raised/);
  page.bodyText = 'Items: ₹4,000.00\nOrder Total: ₹4,910.00';
  const mismatch = await pay(savedCard);
  assert.deepEqual([mismatch.status, mismatch.pageTotal, mismatch.pageCurrency], ['amount_mismatch', '4910', 'INR']);
  assert.deepEqual(page.typed, [], 'nothing filled');
  page.cardScan = {};
  const noFields = await pay(savedCard, '4910.00');
  assert.equal(noFields.status, 'not_actionable');
  assert.match(noFields.reason, /This page has no card fields/);
  assert.deepEqual(page.typed, [], 'nothing filled');
  page.cardScan = { number: { select: false, placeholder: '', maxLength: 0, options: [] } };
  const stale = await pay({ 'payment-card': JSON.stringify({ status: 'no_card_fields' }) }, '4910.00');
  assert.equal(stale.status, 'not_actionable', 'the host released no card: the latest snapshot showed no card fields');
  assert.match(stale.hint, /new snapshot of the card form/);
  assert.ok(!('connectionRequest' in stale));
  page.cardScan = { number: { select: false, placeholder: '', maxLength: 0, options: [] }, exp: { select: false, placeholder: 'mm / yy', maxLength: 7, options: [] },
    cvc: { select: false, placeholder: 'cvc', maxLength: 4, options: [] } };
  const filled = await pay(savedCard, '4910.00');
  assert.equal(filled.status, 'card_filled');
  assert.deepEqual(filled.filled, ['number', 'exp', 'cvc']);
  noSecrets(filled);
  assert.deepEqual(page.typed.map(entry => entry[1]), ['4242424242424242', '07/29', '123']);
  const screenshot = await h.run('live-browser-screenshot', { sessionId: 'b-1' });
  assert.equal(screenshot.status, 'not_actionable');
  assert.ok(!('modelMedia' in screenshot));
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1', includeScreenshot: true });
  assert.equal(snapshot.screenshotWithheld, true);
  assert.ok(!('modelMedia' in snapshot));
  await h.service.closeAll();
});

// Dev run e655b041: Amazon's payment page lists the saved cards ("Visa ending
// in 1001", "Use this payment method") and has no card-number input. The
// site's saved card is used; no vault card is looked up or requested.
test('a saved-methods page: not_actionable before any card lookup, and the snapshot says it has no card fields', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/checkout/p/p-404-9727577-4407532/pay' });
  const page = h.pages[0];
  page.snapshot = { url: page.current, title: 'Place Your Order - Amazon Checkout', text: 'Payment method\nVisa ending in 1001\nOrder Total:\n₹319.00', elements: [
    { ref: 1, role: 'button', name: 'Use this payment method', context: '', href: '', inViewport: true, bounds: {}, state: { type: 'submit' } },
    { ref: 2, role: 'radio', name: 'Visa ending in 1001', context: 'form', href: '', inViewport: true, bounds: {}, state: { type: 'radio', checked: true } }] };
  page.bodyText = 'Payment method\nVisa ending in 1001\nOrder Total:\n₹319.00';
  page.cardScan = {};
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(snapshot.cardFields, false);
  let looked = 0;
  const bindings = new Proxy({}, { get: () => { looked++; return undefined; }, has: () => { looked++; return false; },
    ownKeys: () => { looked++; return []; }, getOwnPropertyDescriptor: () => { looked++; return undefined; } });
  const result = await h.service.execute('live-browser-fill-payment-card', { runID: 'run-1', agentID: 'agent-1',
    input: { sessionId: 'b-1', amount: '319.00', currency: 'INR', intent: 'Fill the selected Visa ending in 1001' }, bindings });
  assert.equal(result.status, 'not_actionable');
  assert.equal(result.reason, 'This page has no card fields');
  assert.match(result.hint, /select it \(live-browser-click\) and place the order with live-browser-pay/);
  assert.match(result.hint, /Only use live-browser-fill-payment-card when the page asks for card details/);
  assert.doesNotMatch(JSON.stringify(result), /request_connection|no_payment_card/);
  assert.ok(!('connectionRequest' in result));
  assert.equal(looked, 0, 'the bound card was never looked at');
  assert.deepEqual(page.typed, []);
  // A card form on the same page is filled.
  page.cardScan = { number: { select: false, placeholder: '', maxLength: 0, options: [] }, cvc: { select: false, placeholder: 'cvv', maxLength: 4, options: [] } };
  assert.equal((await h.run('live-browser-snapshot', { sessionId: 'b-1' })).cardFields, true);
  const filled = await h.run('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '319.00', currency: 'INR' }, 'run-1', savedCard);
  assert.equal(filled.status, 'card_filled');
  assert.deepEqual(filled.filled, ['number', 'cvc']);
  await h.service.closeAll();
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('an idle browser closes after the idle window; actions slide it', async () => {
  const h = harness({ lifetime: { idleMs: 200 } });
  await h.run('live-browser-start', {});
  await pause(120);
  await h.run('live-browser-scroll', { sessionId: 'b-1', dy: 10 });
  await pause(120);
  assert.equal(h.service.size, 1, 'the action re-armed the idle window');
  await pause(200);
  assert.equal(h.service.size, 0);
  assert.ok(h.calls.some(call => call[0] === 'revoke' && call[1] === 'b-1'));
});

test('a pending handoff keeps the browser open and extends the Cortex session', async () => {
  const h = harness({ lifetime: { idleMs: 100 } });
  await h.run('live-browser-start', { url: 'https://shop.example.com/' });
  await h.run('live-browser-request-handoff', { sessionId: 'b-1', reason: 'payment', summary: 'Pay.' });
  await pause(450);
  assert.equal(h.service.size, 1, 'still open while waiting for the user');
  const extends_ = h.calls.filter(call => call[0] === 'extend');
  assert.ok(extends_.length >= 2, 'extended on entering awaiting_user and while waiting');
  assert.deepEqual(extends_[0].slice(1), ['b-1', 'grant-1', 1]);
  const lease = await h.control('b-1', { type: 'claim' });
  await h.control('b-1', { type: 'resume', leaseID: lease.id });
  await pause(300);
  assert.equal(h.service.size, 0, 'idle again after hand-back');
});

test('waiting for a one-time code from chat keeps the browser open', async () => {
  const h = harness({ lifetime: { idleMs: 100, replyWaitMs: 400 } });
  await h.run('live-browser-start', { url: 'https://www.amazon.in/ap/signin' });
  h.pages[0].scans.push({ otp: 1, via: 'message', submit: true });
  assert.equal((await h.run('live-browser-sign-in', { sessionId: 'b-1' }, 'run-1', amazonLogin)).status, 'otp_required');
  await pause(250);
  assert.equal(h.service.size, 1);
  assert.ok(h.calls.some(call => call[0] === 'extend'));
  await pause(450);
  assert.equal(h.service.size, 0, 'the reply wait is bounded');
});

test('the Cortex session is extended before it expires and the 8 hour cap closes the browser', async () => {
  const h = harness({ lifetime: { idleMs: 10000, extendMarginMs: 100 }, expiresInMs: 250 });
  await h.run('live-browser-start', {});
  await pause(400);
  assert.equal(h.service.size, 1);
  assert.ok(h.calls.filter(call => call[0] === 'extend').length >= 2, 'refreshed ahead of each expiry');
  const capped = harness({ lifetime: { maxLifetimeMs: 200 } });
  await capped.run('live-browser-start', {});
  await capped.run('live-browser-request-handoff', { sessionId: 'b-1', reason: 'login', summary: 'Sign in.' });
  await pause(350);
  assert.equal(capped.service.size, 0, 'even a pending handoff ends at the cap');
  const failing = harness({ lifetime: { idleMs: 10000, extendMarginMs: 100 }, expiresInMs: 250, extendFails: true });
  await failing.run('live-browser-start', {});
  await pause(400);
  assert.equal(failing.service.size, 0, 'a session Cortex will not extend closes at its expiry');
});

test('a plain click refuses the final pay button on a checkout; live-browser-pay clicks it', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/gp/buy/spc/handlers/display.html' });
  const page = h.pages[0];
  page.snapshot = { url: page.current, title: 'Checkout', text: 'Order Total: ₹4,910.00', elements: [
    { ref: 1, role: 'button', name: 'Place your order', context: 'form', href: '', inViewport: true, bounds: {}, state: {} },
    { ref: 2, role: 'link', name: 'Change delivery address', context: 'form', href: '', inViewport: true, bounds: {}, state: {} }] };
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  const refused = await h.run('live-browser-click', { sessionId: 'b-1', target: snapshot.elements[0].ref, intent: 'Place the order' });
  assert.equal(refused.status, 'not_actionable');
  assert.match(refused.hint, /live-browser-pay/);
  page.pointName = 'Pay ₹4,910';
  const byPoint = await h.run('live-browser-click', { sessionId: 'b-1', generation: snapshot.generation, x: 10, y: 10, intent: 'Pay' });
  assert.equal(byPoint.status, 'not_actionable', 'coordinates cannot get around it');
  page.pointName = 'Change delivery address';
  assert.equal((await h.run('live-browser-click', { sessionId: 'b-1', generation: snapshot.generation, x: 10, y: 10, intent: 'Change address' })).status, 'automating');
  assert.equal(page.clicked, undefined, 'nothing pressed the pay button');

  page.bodyText = 'Order Summary\nOrder Total: ₹4,910.00';
  const pay = input => h.run('live-browser-pay', { sessionId: 'b-1', amount: '4910.00', currency: 'INR', merchant: 'https://www.amazon.in', intent: 'Place the order', ...input });
  assert.equal((await pay({ merchant: 'https://www.flipkart.com' })).status, 'merchant_mismatch');
  const mismatch = await pay({ amount: '4900.00' });
  assert.deepEqual([mismatch.status, mismatch.pageTotal], ['amount_mismatch', '4910']);
  page.payCount = 2;
  assert.match((await pay({})).reason, /Several different pay buttons/);
  assert.equal(page.clicked, undefined);
  page.payCount = 1;
  page.onPay = () => { page.current = 'https://www.amazon.in/gp/buy/thankyou'; page.bodyText = 'Thank you, your order has been placed.\nOrder number: 404-5551234-7654321\nArriving Thursday'; };
  const paid = await pay({});
  assert.equal(paid.status, 'confirmed');
  assert.equal(paid.orderReference, '404-5551234-7654321');
  assert.match(paid.summary, /order has been placed/);
  assert.deepEqual(page.clicked, ['[data-live-pay="1"]']);
  await h.service.closeAll();
});

test('pay stays on the site where the card was filled and reports a bank verification step', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://shop.example/checkout' });
  const page = h.pages[0];
  page.cardScan = { number: { select: false, placeholder: '', maxLength: 0, options: [] } };
  assert.equal((await h.run('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '25.00', currency: 'USD' }, 'run-1', savedCard)).status, 'card_filled');
  // After a card is filled, any pay button is refused for plain clicks, wherever the text says.
  page.snapshot = { url: page.current, title: 'Pay', text: '', elements: [
    { ref: 1, role: 'button', name: 'Pay now', context: '', href: '', inViewport: true, bounds: {}, state: {} }] };
  page.current = 'https://shop.example/review';
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal((await h.run('live-browser-click', { sessionId: 'b-1', target: snapshot.elements[0].ref, intent: 'Pay' })).status, 'not_actionable');
  page.current = 'https://other.example/review';
  assert.equal((await h.run('live-browser-pay', { sessionId: 'b-1', amount: '25.00', currency: 'USD', intent: 'Pay' })).status, 'merchant_mismatch');
  page.current = 'https://shop.example/review';
  const fresh = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  page.clickable = true;
  page.onPay = () => { page.current = 'https://acs.bank.example/challenge'; page.bodyText = 'Verified by Visa\nEnter the OTP sent to your phone'; page.otpScan = { code: true, submit: true }; };
  const result = await h.run('live-browser-pay', { sessionId: 'b-1', amount: '25.00', currency: 'USD', target: fresh.elements[0].ref, intent: 'Pay' });
  assert.equal(result.status, 'otp_required');
  assert.match(result.message, /Might have gotten an OTP, please provide/);
  assert.match(result.message, /live-browser-submit-payment-code/);
  assert.equal(result.requiresHuman, false);
  assert.equal((await h.control('b-1', { type: 'status' })).status, 'automating', 'no handoff');
  noSecrets(result);
  // Dev runs 79f3ca2b -> 475327c4: the user's reply started a new run whose
  // live-browser-start {url} used to navigate away from the bank code page.
  const reattached = await h.run('live-browser-start', { url: 'https://shop.example/' }, 'run-2');
  assert.deepEqual([reattached.sessionId, reattached.url, reattached.reattached], ['b-1', 'https://acs.bank.example/challenge', true]);
  assert.match(reattached.message, /one-time code page is open, so call live-browser-submit-payment-code/);
  assert.equal(page.current, 'https://acs.bank.example/challenge', 'the bank page stays open');
  // A wrong code: still asked.
  const wrong = await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '000000' }, 'run-2');
  assert.deepEqual([wrong.status, wrong.retry], ['otp_required', true]);
  assert.deepEqual(page.typed.filter(entry => entry[0] === '[data-live-otp="code"]').map(entry => entry[1]), ['000000']);
  page.onCode = () => { page.current = 'https://shop.example/thanks'; page.otpScan = {}; page.bodyText = 'Thank you for your order\nOrder number: A1B2C3D4'; };
  const done = await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '123 456' }, 'run-2');
  assert.deepEqual([done.status, done.orderReference], ['confirmed', 'A1B2C3D4']);
  const late = await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '123456' }, 'run-2');
  assert.match(late.reason, /No payment is waiting/, 'codes only for a pending payment');
  page.current = 'https://shop.example/review';
  page.snapshot.elements[0].name = 'Continue shopping';
  const other = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.match((await h.run('live-browser-pay', { sessionId: 'b-1', amount: '25.00', currency: 'USD', target: other.elements[0].ref, intent: 'Pay' })).reason,
    /not a final pay/);
  await h.service.closeAll();
});

// A bank (3-D Secure) frame of the fake page: its code scan and what was typed.
function bankFrame(page, url, scan) {
  const frame = { url: () => url, isDetached: () => false, scan, typed: [] };
  frame.evaluate = async script => (String(script).includes('__liveOtp') ? frame.scan : '');
  frame.locator = selector => ({ first() { return this; }, focus: async () => {}, fill: async () => {},
    evaluate: async () => { frame.marked = selector; },
    click: async () => { if (selector.includes('submit')) { frame.typed.push(['submit']); frame.onSubmit?.(); } },
    press: async key => { frame.typed.push(['press', selector, key]); frame.onSubmit?.(); },
    pressSequentially: async text => frame.typed.push([selector, text]) });
  return frame;
}

const amazonCheckout = 'https://www.amazon.in/checkout/p/p-404-4245310-6116300/spc?pipelineType=Chewbacca';
const processPayment = 'https://www.amazon.in/aips/process-payment?clientId=AmazonRetail%3AChewbacca&purchaseId=404-4245310-6116300';

async function amazonPay(h, onPay) {
  await h.run('live-browser-start', { url: amazonCheckout });
  const page = h.pages[0];
  page.bodyText = 'Order Total:\n₹703.00\nPlace your order';
  page.payCount = 1;
  page.onPay = () => onPay(page);
  return { page, pay: () => h.run('live-browser-pay', { sessionId: 'b-1', amount: '703.00', currency: 'INR', merchant: 'https://www.amazon.in', intent: 'Place the order' }) };
}

// Regression (dev runs 5560f9e2, f5f1f1f5): the pay click led to Amazon's
// "Processing your request" page and only later to the bank's OTP page,
// whose field is in the issuer's frame; pay returned clicked and the
// snapshots showed no sign of the code.
test('pay keeps watching through the processing page until the bank frame asks for the code', async () => {
  const h = harness({ lifetime: { paymentWatchMs: 2000, paymentPollMs: 5 } });
  let acs;
  const { page, pay } = await amazonPay(h, page => {
    page.current = processPayment;
    page.bodyText = 'Processing your request';
    setTimeout(() => { page.bodyText = 'Paying Amazon:\n₹703.00\nComplete your payment in\n08:55\nmins'; }, 20);
    setTimeout(() => {
      acs = bankFrame(page, 'https://acs.icicibank.example/acs/challenge', { code: true, submit: true, split: 0, app: false, sent: false });
      const main = page.mainFrame();
      page.frames = () => [main, acs];
    }, 60);
  });
  const result = await pay();
  assert.equal(result.status, 'otp_required');
  assert.match(result.message, /Might have gotten an OTP, please provide/);
  assert.match(result.message, /live-browser-submit-payment-code/);
  assert.equal(result.url, processPayment);
  assert.equal((await h.control('b-1', { type: 'status' })).status, 'automating', 'no handoff');
  // The same field is flagged by a snapshot, and the code goes into the bank frame.
  page.snapshot = { url: processPayment, title: '', text: 'Paying Amazon:\n₹703.00\nComplete your payment in\n08:55\nmins', elements: [] };
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(snapshot.paymentChallenge, 'otp_required');
  assert.match(snapshot.message, /Might have gotten an OTP, please provide/);
  assert.equal(snapshot.requiresHuman, false);
  acs.onSubmit = () => { acs.scan = {}; page.current = 'https://www.amazon.in/gp/buy/thankyou/handlers/display.html'; page.bodyText = 'Order placed, thank you!\nOrder number: 404-4245310-6116300'; };
  const done = await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '482913' }, 'run-2');
  assert.deepEqual([done.status, done.orderReference], ['confirmed', '404-4245310-6116300']);
  assert.deepEqual(acs.typed, [['[data-live-otp="code"]', '482913'], ['submit']]);
  assert.equal(acs.marked, '[data-live-otp="code"]', 'the field is marked as sent before submitting');
  await h.service.closeAll();
});

test('pay that only reaches the processing page returns clicked; a later snapshot flags the bank code, approval or nothing', async () => {
  const h = harness();
  const { page, pay } = await amazonPay(h, page => { page.current = processPayment; page.bodyText = 'Processing your request'; });
  const result = await pay();
  assert.equal(result.status, 'clicked');
  assert.match(result.message, /still processing/);
  assert.match(result.message, /paymentChallenge/);
  page.snapshot = { url: processPayment, title: '', text: 'Processing your request', elements: [] };
  const waiting = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(waiting.paymentChallenge, undefined);
  // The bank page appears: the snapshot says so explicitly.
  const acs = bankFrame(page, 'https://acs.bank.example/challenge', { code: true, submit: false, split: 6, app: false, sent: false });
  const main = page.mainFrame();
  page.frames = () => [main, acs];
  const flagged = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(flagged.paymentChallenge, 'otp_required');
  assert.match(flagged.message, /Might have gotten an OTP, please provide.*live-browser-submit-payment-code/);
  // Split code boxes: one character per box, Enter in the last one.
  assert.equal((await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '12345' })).status, 'not_actionable');
  acs.onSubmit = () => { acs.scan = { code: true, split: 6, sent: false }; };
  const wrong = await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '123456' });
  assert.deepEqual([wrong.status, wrong.retry], ['otp_required', true]);
  assert.deepEqual(acs.typed.slice(0, 7), [...'123456'].map((c, i) => [`[data-live-otp="code-${i + 1}"]`, c]).concat([['press', '[data-live-otp="code-6"]', 'Enter']]));
  // Approval in the bank's app instead.
  acs.scan = { app: true };
  const app = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(app.paymentChallenge, 'approve_in_app');
  assert.match(app.message, /bank app/);
  // Pages the agent opens itself are not the payment's.
  acs.scan = { code: true };
  page.snapshot.url = 'https://mail.example/inbox';
  await h.run('live-browser-navigate', { sessionId: 'b-1', url: 'https://mail.example/inbox' });
  assert.equal((await h.run('live-browser-snapshot', { sessionId: 'b-1' })).paymentChallenge, undefined);
  await h.service.closeAll();
});

test('a code field without a pending payment is not a payment challenge', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://shop.example/account' });
  const page = h.pages[0];
  page.otpScan = { code: true };
  page.snapshot = { url: 'https://shop.example/account', title: 'Verify', text: 'Enter the one-time password', elements: [] };
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(snapshot.paymentChallenge, undefined);
  assert.equal(snapshot.message, undefined);
  await h.service.closeAll();
});

test('the bank\'s own top-level page: the code is asked for and submitted there', async () => {
  const h = harness();
  const { page, pay } = await amazonPay(h, page => { page.current = processPayment; page.bodyText = 'Redirecting to your bank'; });
  assert.equal((await pay()).status, 'clicked');
  // The processing page hands over to the issuer's page a while later.
  page.current = 'https://secure.issuer-acs.example/3ds/otp?txn=1';
  page.bodyText = 'One Time Password (OTP) sent to your mobile ending 42\nEnter OTP';
  page.otpScan = { code: true, submit: true, split: 0, sent: false };
  page.snapshot = { url: page.current, title: 'Authentication', text: page.bodyText, elements: [] };
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.equal(snapshot.paymentChallenge, 'otp_required');
  page.onCode = () => { page.current = 'https://www.amazon.in/gp/buy/thankyou'; page.otpScan = {}; page.bodyText = 'Thank you for your order\nOrder number: 404-4245310-6116300'; };
  const done = await h.run('live-browser-submit-payment-code', { sessionId: 'b-1', oneTimeCode: '482913' });
  assert.equal(done.status, 'confirmed');
  assert.deepEqual(page.typed.filter(entry => entry[0] === '[data-live-otp="code"]').map(entry => entry[1]), ['482913']);
  await h.service.closeAll();
});

test('a checkout\'s own wording is not an outcome; a failure page is', async () => {
  const h = harness();
  const { page, pay } = await amazonPay(h, () => {});
  page.bodyText = 'Order Total:\n₹703.00\nYou will get an order confirmation by email\nPlace your order';
  const unchanged = await pay();
  assert.equal(unchanged.status, 'clicked');
  assert.match(unchanged.message, /did not change/);
  page.onPay = () => { page.current = 'https://www.amazon.in/aips/failed'; page.bodyText = 'Your payment was declined by the bank.'; };
  const failed = await pay();
  assert.equal(failed.status, 'payment_failed');
  assert.match(failed.message, /did not go through/);
  await h.service.closeAll();
});

test('a bank app approval is asked for in chat, and the pay button in a processor frame is preferred', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://shop.example/checkout' });
  const page = h.pages[0];
  page.bodyText = 'Order Total: $25.00';
  page.payCount = 1;
  page.onPay = () => { page.bodyText = 'Approve this payment in your HDFC Bank mobile app'; page.otpScan = { app: true }; };
  const result = await h.run('live-browser-pay', { sessionId: 'b-1', amount: '25.00', currency: 'USD', intent: 'Pay' });
  assert.equal(result.status, 'approve_in_app');
  assert.match(result.message, /bank app/);
  assert.equal(result.requiresHuman, false);
  await h.service.closeAll();
});

// Regression (dev run 310b96cc): Amazon's final button is "Pay with credit card
// **1001" (top and bottom of the page), and "Total" is before the shipping
// discount while "Order Total" is what is paid.
test('Amazon checkout: the "Pay with ..." button is the final pay button and the order total is checked', async () => {
  const h = harness();
  const url = 'https://www.amazon.in/checkout/p/p-404-7245393-2573108/spc?pipelineType=Chewbacca&cartItemCount=1&hasWorkingJavascript=1';
  await h.run('live-browser-start', { url });
  const page = h.pages[0];
  const text = 'Secure checkout\nPay with credit card **1001\nItems:\n₹307.00\nDelivery:\n₹19.00\nMarketplace Fee:\n₹5.00\nTotal:\n₹331.00\n' +
    'Free Shipping\n-₹19.00\nOrder Total:\n₹312.00\nPaying with Amazon Pay ICICI Bank Credit Card 1001\nUse a gift card, voucher or promo code\nArriving Today 2 PM - 6 PM';
  const button = (ref, name, role = 'button') => ({ ref, role, name, context: 'form', href: '', inViewport: true, bounds: {}, state: role === 'button' ? { type: 'submit' } : {} });
  page.snapshot = { url, title: 'Place Your Order - Amazon Checkout', text, elements: [
    button(3, 'Learn more about secure checkout'), button(5, 'Pay with credit card **1001'), button(12, 'Use this payment method'),
    button(14, 'Change payment method', 'link'), button(15, 'Continue'), button(28, 'Pay with credit card **1001')] };
  page.bodyText = text;
  const snapshot = await h.run('live-browser-snapshot', { sessionId: 'b-1' });
  assert.deepEqual(snapshot.elements.filter(element => element.finalPay).map(element => element.name), ['Pay with credit card **1001', 'Pay with credit card **1001']);
  const target = snapshot.elements.find(element => element.finalPay).ref;
  const pay = input => h.run('live-browser-pay', { sessionId: 'b-1', amount: '312.00', currency: 'INR', merchant: 'https://www.amazon.in', target, intent: 'Place the order', ...input });
  const before = await pay({ amount: '331.00' });
  assert.deepEqual([before.status, before.pageTotal], ['amount_mismatch', '312']);
  const notFinal = await pay({ target: snapshot.elements.find(element => element.name === 'Use this payment method').ref });
  assert.equal(notFinal.status, 'not_actionable');
  assert.equal(page.clicked, undefined);
  page.clickable = true;
  page.onPay = () => { page.current = 'https://www.amazon.in/gp/buy/thankyou'; page.bodyText = 'Order placed, thank you!\nOrder number: 404-7245393-2573108'; };
  const paid = await pay({});
  assert.equal(paid.status, 'confirmed');
  assert.deepEqual(paid.payments, [{ method: 'charged to the selected payment method', amount: '312.00', currency: 'INR' }]);
  await h.service.closeAll();
});

// Regression (dev run 6f36af4e): an order paid fully from the Amazon Pay
// balance shows "Order Total: ₹0.00"; it still costs its full price.
test('a balance-paid order: amount is the whole cost, and a zero amount needs a zero-cost page', async () => {
  const h = harness();
  await h.run('live-browser-start', { url: 'https://www.amazon.in/checkout/p/p-404-0270622-7960367/spc' });
  const page = h.pages[0];
  page.bodyText = 'Items:\n₹307.00\nDelivery:\n₹19.00\nMarketplace Fee:\n₹5.00\nTotal:\n₹331.00\nAmazon Pay balance:\n-₹312.00\nFree Shipping\n-₹19.00\nOrder Total:\n₹0.00\n' +
    'Paying with Amazon Pay Balance\nUse a gift card, voucher or promo code';
  page.payCount = 1;
  const pay = amount => h.run('live-browser-pay', { sessionId: 'b-1', amount, currency: 'INR', merchant: 'https://www.amazon.in', intent: 'Place the order' });
  const free = await pay('0.00');
  assert.deepEqual([free.status, free.pageTotal], ['amount_mismatch', '312']);
  assert.equal(page.clicked, undefined);
  page.onPay = () => { page.bodyText = 'Order placed, thank you!\nOrder number: 404-0270622-7960367'; };
  const paid = await pay('312.00');
  assert.equal(paid.status, 'confirmed');
  assert.deepEqual(paid.payments, [{ method: 'Amazon Pay balance', amount: '312.00', currency: 'INR' }]);
  page.bodyText = 'Order Summary\nItems: ₹10.00\nPromotion: -₹10.00\nOrder Total: ₹0.00';
  page.clicked = undefined;
  assert.equal((await pay('0')).status, 'confirmed', 'a genuinely free order shows a zero total');
  await h.service.closeAll();
});

test('final pay labels and order summaries', async () => {
  const { PAY_BUTTON, orderSummary } = await import('./sign-in.mjs');
  for (const name of ['Pay with credit card **1001', 'Place your order', 'Place your order and pay', 'Pay ₹312', 'Pay ₹4,910.00', 'Pay now', 'Confirm and pay',
    'Complete purchase', 'Submit order', 'Buy now', 'Pay with UPI', 'Proceed to pay']) assert.ok(PAY_BUTTON.test(name), name);
  for (const name of ['Use this payment method', 'Continue', 'Proceed to checkout', 'Change payment method', 'Pay later', 'Pay on delivery',
    'Add a new card', 'Paying with Amazon Pay Balance', 'Payment options']) assert.ok(!PAY_BUTTON.test(name), name);
  assert.deepEqual(orderSummary('Items: ₹307.00\nTotal:\n₹331.00\nAmazon Pay balance:\n-₹312.00\nFree Shipping\n-₹19.00\nOrder Total:\n₹0.00\nPaying with Amazon Pay Balance\nUse a gift card, voucher or promo code\nArriving Today 4 PM - 8 PM'),
    { due: 0, spend: 312, currency: 'INR', applied: [{ method: 'Amazon Pay balance', amount: 312, currency: 'INR' }] });
  assert.deepEqual(orderSummary('Total:\n₹331.00\nFree Shipping\n-₹19.00\nOrder Total:\n₹312.00'), { due: 312, spend: 312, currency: 'INR', applied: [] });
  // A wallet's available balance is not money applied to the order.
  assert.equal(orderSummary('Wallet balance: ₹5,000.00\nGift card: -₹100.00\nAmount payable: ₹400.00').spend, 500);
  assert.equal(orderSummary('No totals here'), undefined);
});
