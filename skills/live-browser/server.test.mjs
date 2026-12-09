import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { grpc, protoLoader } from '@axiom/live-browser';
import { fileURLToPath } from 'node:url';
import { schemas, validateInput } from './actions.mjs';
import { CARD_SLOT, LOGIN_SLOTS } from './credentials.mjs';
import { CONFIG_SCHEMA, gracefulShutdown, handlers, MAX_REQUEST_BYTES, operatorConfig, serviceOptions, SKILL_ID, SKILL_VERSION } from './server.mjs';
import { MAX_UPLOAD_BYTES } from './service.mjs';

const invoke = (handler, request) => new Promise((resolve, reject) => handler({ request },
  (error, result) => error ? reject(error) : resolve(result)));
const manifest = readFileSync(new URL('./skill.yaml', import.meta.url), 'utf8');

test('the action catalog, identity and version match skill.yaml', () => {
  const declared = [...manifest.matchAll(/^    (live-browser-[a-z-]+):$/gm)].map(match => match[1]);
  assert.deepEqual(declared.sort(), Object.keys(schemas).sort());
  assert.match(manifest, new RegExp(`^  id: ${SKILL_ID}$`, 'm'));
  assert.match(manifest, new RegExp(`^  version: ${SKILL_VERSION.replaceAll('.', '\\.')}$`, 'm'));
  assert.match(manifest, new RegExp(`package: axiomstudio/skill-live-browser:${SKILL_VERSION.replaceAll('.', '\\.')}`));
  assert.match(manifest, /permissions: \[browser:session, network:http, 'host:browser:session', 'host:browser:audio'\]/);
  assert.equal([...manifest.matchAll(/'host:browser:/g)].length, 2, 'only start declares host permissions');
  assert.doesNotMatch(manifest, /host:browser:profile/);
  // Anthropic refuses a tool whose input schema combines at the top level.
  assert.doesNotMatch(manifest, /^        (oneOf|anyOf|allOf):/m);
  assert.doesNotMatch(manifest, /elevenlabs|risk: external|durationMinutes/);
  // Only sign-in and card fill declare (optional) vault credential slots.
  assert.equal([...manifest.matchAll(/^      credentials:$/gm)].length, 2);
  const slots = [...manifest.matchAll(/- kind: (\S+)\n {10}name: (\S+)\n {10}optional: true/g)].map(match => `${match[1]}:${match[2]}`);
  assert.deepEqual(slots, [...LOGIN_SLOTS.map(slot => `http_basic_auth:${slot}`), `payment_card:${CARD_SLOT}`]);
  assert.doesNotMatch(manifest, /host:meet/);
  // actions.mjs and skill.yaml declare the same input fields and required fields.
  for (const [action, schema] of Object.entries(schemas)) {
    const block = manifest.slice(manifest.indexOf(`    ${action}:\n`)).split(/\n    live-browser-/)[0];
    const input = block.slice(block.indexOf('inputSchema:'), block.indexOf('outputSchema:') > 0 ? block.indexOf('outputSchema:') : block.indexOf('permissions:'));
    const fields = [...input.matchAll(/^ {10}('?)([A-Za-z]+)\1:/gm)].map(match => match[2]);
    assert.deepEqual(fields.sort(), Object.keys(schema.properties).sort(), action);
    const required = /^ {8}required: \[([^\]]*)\]/m.exec(input)?.[1].split(',').map(name => name.trim().replace(/'/g, '')).filter(Boolean) ?? [];
    assert.deepEqual(required.sort(), [...schema.required].sort(), action);
  }
  // Only live-browser-pay always needs the user's approval, in every mode.
  assert.deepEqual([...manifest.matchAll(/^ {6}review: always$/gm)].length, 1);
  assert.match(manifest.slice(manifest.indexOf('    live-browser-pay:\n')).split(/\n    live-browser-/)[0], /^ {6}review: always$/m);
  const packageJSON = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
  assert.equal(packageJSON.version, SKILL_VERSION);
});

test('Execute validates input, passes bindings privately and never echoes them', async () => {
  const seen = [];
  const service = { execute: async (action, request) => { seen.push([action, request]); return { sessionId: 'b-1', status: 'automating' }; } };
  const encode = value => Buffer.from(JSON.stringify(value));
  const ok = await invoke(handlers(service).Execute, { node_type: 'live-browser-navigate', context: { run_id: 'run-1', agent_id: 'agent-1' },
    config: { sessionId: encode('b-1'), url: encode('https://example.com/') }, bindings: { CORTEX_HOST_INVOCATIONS: encode('{"host:browser":"secret"}') } });
  assert.equal(JSON.parse(ok.output.status), 'automating');
  assert.equal(seen[0][1].agentID, 'agent-1');
  assert.equal(seen[0][1].bindings.CORTEX_HOST_INVOCATIONS, '{"host:browser":"secret"}');
  const unknown = await invoke(handlers(service).Execute, { node_type: 'camoufox-start' });
  assert.equal(unknown.error.message, 'unknown live browser action');
  const invalid = await invoke(handlers(service).Execute, { node_type: 'live-browser-navigate', context: {},
    config: { sessionId: encode('b-1'), url: encode('file:///etc/passwd') }, bindings: { api_key: encode('vault-secret') } });
  assert.match(invalid.error.message, /url is invalid/);
  const failing = { execute: async () => { throw new Error('The browser action failed'); } };
  const failed = await invoke(handlers(failing).Execute, { node_type: 'live-browser-close', context: {}, config: { sessionId: encode('b-1') },
    bindings: { api_key: encode('vault-secret') } });
  assert.doesNotMatch(JSON.stringify(failed), /vault-secret/);
  const health = await invoke(handlers(service).Health, {});
  assert.deepEqual({ ...health, config: { ...health.config, schema: JSON.parse(health.config.schema) } },
    { healthy: true, skill_id: SKILL_ID, version: SKILL_VERSION, config: { schema: CONFIG_SCHEMA, has_config_check: false } });
  const types = await invoke(handlers(service).GetNodeTypes, {});
  assert.equal(types.node_types.length, 18);
});

test('upload takes the file the host handed over, never a typed path, and a call has room for the largest file', () => {
  const upload = { sessionId: 'b-1', target: 's1:e2', intent: 'Attach the CV' };
  const file = { name: 'cv.docx', path: 'drafts/cv.docx', mediaType: 'application/octet-stream', sizeBytes: 3, content: 'YWJj' };
  assert.equal(validateInput('live-browser-upload', { ...upload, file }).file, file);
  assert.throws(() => validateInput('live-browser-upload', { ...upload, file: 'drafts/cv.docx' }), /file has the wrong type/);
  assert.throws(() => validateInput('live-browser-upload', { ...upload, file: null }), /file has the wrong type/);
  assert.throws(() => validateInput('live-browser-upload', upload), /file is required/);
  const block = manifest.slice(manifest.indexOf('    live-browser-upload:\n')).split(/\n    live-browser-/)[0];
  assert.match(block, /^ {10}file: \{type: file, /m, 'the model passes a chat file path; the host resolves it');
  assert.match(manifest, /^      - live-browser-upload$/m);
  assert.ok(MAX_REQUEST_BYTES >= Buffer.from(new Uint8Array(MAX_UPLOAD_BYTES)).toString('base64').length + 4096);
});

test('payment inputs are validated before the approval is asked', () => {
  const pay = { sessionId: 'b-1', amount: '312.00', currency: 'INR', merchant: 'https://www.amazon.in', intent: 'Place the order' };
  assert.equal(validateInput('live-browser-pay', { ...pay, paidWith: [{ method: 'Amazon Pay balance', amount: '312.00' }] }).amount, '312.00');
  assert.equal(validateInput('live-browser-pay', { ...pay, amount: '0' }).amount, '0', 'a free order is checked against the page');
  for (const [field, value] of [['amount', '-1'], ['amount', '1e3'], ['amount', '012'], ['currency', 'inr'], ['merchant', 'https://u@shop.example'],
    ['merchant', 'https://www.amazon.in/checkout'], ['paidWith', [{ method: 'x', amount: '1' }]], ['paidWith', [{ method: 'Card', amount: '-1' }]]]) {
    assert.throws(() => validateInput('live-browser-pay', { ...pay, [field]: value }), new RegExp(`${field} is invalid`), `${field}=${JSON.stringify(value)}`);
  }
  const { merchant: _, ...noMerchant } = pay;
  assert.throws(() => validateInput('live-browser-pay', noMerchant), /merchant is required/);
  for (const amount of ['0', '0.00', '-5']) {
    assert.throws(() => validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount, currency: 'INR' }), /amount is invalid/);
  }
  assert.equal(validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '0.50', currency: 'INR' }).amount, '0.50');
  // The manifest declares the same patterns and the pre-approval target check.
  const block = manifest.slice(manifest.indexOf('    live-browser-pay:\n')).split(/\n    live-browser-/)[0];
  assert.match(block, /x-openseal-observationRef: \{roles: \[button\], requireEnabled: true, requireFlags: \[finalPay\]\}/);
  assert.deepEqual(schemas['live-browser-pay'].properties.target['x-openseal-observationRef'], { roles: ['button'], requireEnabled: true, requireFlags: ['finalPay'] });
  for (const [action, pattern] of [['live-browser-pay', schemas['live-browser-pay'].properties.amount.pattern], ['live-browser-fill-payment-card', schemas['live-browser-fill-payment-card'].properties.amount.pattern]]) {
    const actionBlock = manifest.slice(manifest.indexOf(`    ${action}:\n`)).split(/\n    live-browser-/)[0];
    assert.ok(actionBlock.includes(`amount: {type: string, pattern: '${pattern}'`), action);
  }
});

test('input validation enforces the declared shapes', () => {
  assert.throws(() => validateInput('live-browser-click', { sessionId: 'b-1', intent: 'Click it' }), /either target/);
  assert.throws(() => validateInput('live-browser-click', { sessionId: 'b-1', intent: 'Click it', target: 's1:e1', generation: 1, x: 1, y: 1 }), /either target/);
  assert.throws(() => validateInput('live-browser-request-handoff', { sessionId: 'b-1', reason: 'whatever', summary: 'x' }), /reason is invalid/);
  assert.throws(() => validateInput('live-browser-fill', { sessionId: 'b-1', target: 's1:e1', value: 'x', intent: 'Type', extra: 1 }), /unknown field/);
  assert.throws(() => validateInput('live-browser-listen', { sessionId: 'b-1', state: 'maybe' }), /state is invalid/);
  assert.throws(() => validateInput('live-browser-scroll', { sessionId: 'b-1', dy: 20000 }), /out of range/);
  assert.equal(validateInput('live-browser-listen', { sessionId: 'b-1', state: 'on', displayName: 'Ada' }).state, 'on');
  for (const removed of ['wakePhrases', 'speakReplies', 'speakerLabel']) {
    assert.throws(() => validateInput('live-browser-listen', { sessionId: 'b-1', state: 'on', [removed]: 'x' }), /unknown field/);
  }
  assert.throws(() => validateInput('live-browser-start', { durationMinutes: 30 }), /unknown field/);
  assert.throws(() => validateInput('live-browser-sign-in', { sessionId: 'b-1', password: 'x' }), /unknown field/);
  assert.throws(() => validateInput('live-browser-sign-in', { sessionId: 'b-1', oneTimeCode: '12' }), /oneTimeCode is invalid/);
  assert.equal(validateInput('live-browser-sign-in', { sessionId: 'b-1', oneTimeCode: '123 456' }).oneTimeCode, '123 456');
  assert.throws(() => validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '10' }), /currency is required/);
  assert.throws(() => validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '1,000', currency: 'INR' }), /amount is invalid/);
  assert.throws(() => validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '10', currency: 'inr' }), /currency is invalid/);
  assert.throws(() => validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '10', currency: 'INR', number: '4242' }), /unknown field/);
  assert.equal(validateInput('live-browser-fill-payment-card', { sessionId: 'b-1', amount: '4210.50', currency: 'INR' }).amount, '4210.50');
});

test('skill and browser-control protocols load', () => {
  const definition = protoLoader.loadSync(fileURLToPath(new URL('./skill.proto', import.meta.url)), { keepCase: true });
  assert.ok(grpc.loadPackageDefinition(definition).axiom.skill.v1.SkillService.service.Execute);
});

test('2.0.0 needs no volume and its image is a browser pool pod running the slot server', () => {
  assert.doesNotMatch(manifest, /^ {4}storage:/m, 'the pool restores and saves the profile; no per-tenant volume');
  assert.doesNotMatch(manifest, /axiom-live-browser/);
  const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
  // A released chat sandbox image, pinned by digest: the slot server with
  // transparent egress (--transparent-egress, Cortex v2.3.162 and later).
  assert.match(dockerfile, /^ARG SLOT_SERVER_IMAGE=docker\.io\/axiomstudio\/openseal-chat-sandbox:v2\.3\.(16[2-9]|1[7-9][0-9])@sha256:[0-9a-f]{64}$/m);
  // nft and ip set up each slot's transparent egress.
  assert.match(dockerfile, /^ {4}nftables iproute2 \\$/m);
  // The slot server mounts each slot's secrets tmpfs there and needs it made.
  assert.match(dockerfile, /^RUN mkdir -p \/workspace \/run\/secrets$/m);
  assert.match(dockerfile, /^FROM \$\{SLOT_SERVER_IMAGE\} AS slot$/m);
  assert.match(dockerfile, /^COPY --from=slot \/usr\/local\/bin\/chat-sandbox \/usr\/local\/bin\/chat-sandbox$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/bin\/tini", "--", "\/usr\/local\/bin\/chat-sandbox"\]$/m);
  assert.match(dockerfile, /^EXPOSE 8080$/m);
  assert.doesNotMatch(dockerfile, /^USER /m, 'the slot server runs as root and drops each slot to its own user');
  assert.doesNotMatch(dockerfile, /\/var\/lib\/axiom-live-browser/);
  // Manifests go in before npm ci, sources after, so source edits keep the npm layer.
  assert.ok(dockerfile.indexOf('&& npm ci') < dockerfile.indexOf('COPY skills/_lib/live-browser/*.mjs'));
  assert.ok(dockerfile.indexOf('COPY --from=manifests') < dockerfile.indexOf('&& npm ci'));
  const entrypoint = readFileSync(new URL('./entrypoint.sh', import.meta.url), 'utf8');
  assert.match(entrypoint, /^export HOME=\/tmp\/home$/m);
  assert.match(entrypoint, /XDG_RUNTIME_DIR:-\/tmp\/run/);
  assert.match(entrypoint, /^pulseaudio --start/m);
  assert.match(entrypoint, /^exec node \/opt\/skill\/live-browser\/server\.mjs$/m);
});

test('in a slot the runtime uses the slot proxy, the slot profile and the relayed Cortex services', async () => {
  const { PROFILE_ROOT } = await import('@axiom/live-browser');
  assert.equal(PROFILE_ROOT, '/tmp/profile');
  assert.deepEqual(serviceOptions({
    CORTEX_TENANT_ID: '42', LIVE_BROWSER_SLOT_PROXY: 'http://127.0.0.1:3128', LIVE_BROWSER_PROFILE_ROOT: '/tmp/profile',
    AXIOM_CALL_ENGINE_URL: 'http://127.0.0.1:8082/rest/v1/openseal/call',
  }), { tenantID: '42', slotProxy: 'http://127.0.0.1:3128', profileRoot: '/tmp/profile', callEngineURL: 'http://127.0.0.1:8082/rest/v1/openseal/call' });
  assert.deepEqual(serviceOptions({ CORTEX_TENANT_ID: '42' }), { tenantID: '42', profileRoot: PROFILE_ROOT });
  assert.throws(() => serviceOptions({ LIVE_BROWSER_SLOT_PROXY: 'http://user:pass@proxy.example:8080' }), /slot proxy is invalid/);
});

test('the version is 2.6.1 in every place a release names it', () => {
  assert.equal(SKILL_VERSION, '2.6.1');
  assert.match(manifest, /^  version: 2\.6\.1$/m);
  assert.match(manifest, /^    resolvedVersion: 2\.6\.1$/m);
  assert.match(manifest, /^      package: axiomstudio\/skill-live-browser:2\.6\.1$/m);
  assert.equal(JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version, SKILL_VERSION);
  const lock = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url)));
  assert.equal(lock.version, SKILL_VERSION);
  assert.equal(lock.packages[''].version, SKILL_VERSION);
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(`-t axiomstudio/skill-live-browser:${SKILL_VERSION} .`));
  assert.ok(readme.includes(`publish-k3d.sh axiomstudio/skill-live-browser:${SKILL_VERSION}`));
});

test('SIGTERM closes every browser before the server stops and the process exits', async () => {
  const order = [];
  let finish;
  const service = { closeAll: () => { order.push('closeAll'); return new Promise(resolve => { finish = resolve; }); } };
  const server = { forceShutdown: () => order.push('forceShutdown') };
  const exited = new Promise(resolve => {
    const shutdown = gracefulShutdown({ service, server, exit: code => { order.push(`exit ${code}`); resolve(); }, timeoutMs: 1000 });
    shutdown();
    shutdown(); // a second signal does not start another shutdown
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ['closeAll'], 'nothing stops while Camoufox is still flushing');
  finish();
  await exited;
  assert.deepEqual(order, ['closeAll', 'forceShutdown', 'exit 0']);
  // A hung browser cannot hold the pod past its grace period.
  const stuck = [];
  await new Promise(resolve => gracefulShutdown({ service: { closeAll: () => new Promise(() => {}) }, server: { forceShutdown: () => stuck.push('force') },
    exit: code => { stuck.push(code); resolve(); }, timeoutMs: 20 })());
  assert.deepEqual(stuck, ['force', 1]);
});

test('the operator config matches skill.yaml and its proxies reach the service', async () => {
  const section = manifest.slice(manifest.indexOf('  config:\n'), manifest.indexOf('  requirements:\n'));
  assert.match(section, /^    scopes: \[global, tenant\]$/m);
  for (const field of CONFIG_SCHEMA.fields) {
    const block = section.slice(section.indexOf(`- key: ${field.key}\n`)).split('\n      - key:')[0];
    assert.ok(block.includes(`label: ${field.label}\n`) && block.includes(`description: '${field.description}'\n`) &&
      block.includes(`type: ${field.type}\n`) && block.includes('summary: true'), field.key);
  }
  const context = { config: { fields: { proxies: { stringValue: 'proxy.example:8080:u:p' }, other: { numberValue: 1 } } } };
  assert.deepEqual(operatorConfig(context), { proxies: 'proxy.example:8080:u:p' });
  assert.deepEqual(operatorConfig({}), { proxies: '' });
  let seen;
  const service = { execute: async (_action, call) => { seen = call; return { sessionId: 'b-1' }; } };
  await invoke(handlers(service).Execute, { node_type: 'live-browser-start', context: { run_id: 'r-1', agent_id: 'a-1', ...context }, config: {}, bindings: {} });
  assert.deepEqual(seen.config, { proxies: 'proxy.example:8080:u:p' });
});
