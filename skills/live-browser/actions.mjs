// Model-facing input schemas. Keep in sync with skill.yaml (server.test.mjs
// checks the action names and required fields).
const sessionId = { type: 'string', minLength: 1 };
const url = { type: 'string', pattern: '^https?://', maxLength: 8192 };
const intent = { type: 'string', minLength: 3, maxLength: 500 };
const target = { type: 'string', pattern: '^s[1-9][0-9]*:e[1-9][0-9]*$' };
const tab = { type: 'string', minLength: 1, maxLength: 16 };
const label = { type: 'string', minLength: 1, maxLength: 100 };
// A decimal amount; a card charge is more than zero.
const AMOUNT = '^(?:0|[1-9][0-9]{0,11})(?:\\.[0-9]{1,4})?$';
const CHARGE = '^(?:[1-9][0-9]{0,11}(?:\\.[0-9]{1,4})?|0\\.(?:[1-9][0-9]{0,3}|0[1-9][0-9]{0,2}|00[1-9][0-9]?|000[1-9]))$';
const currency = { type: 'string', pattern: '^[A-Z]{3}$' };
const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });

export const REASONS = ['payment', 'submit', 'login', 'personal_data', 'destructive', 'captcha', 'other'];

export const schemas = Object.freeze({
  'live-browser-start': object({ url, intent }),
  'live-browser-navigate': object({ sessionId, url, tab, newTab: { type: 'boolean', default: false }, intent }, ['sessionId', 'url']),
  'live-browser-snapshot': object({ sessionId, tab, includeScreenshot: { type: 'boolean', default: false }, intent }, ['sessionId']),
  'live-browser-click': {
    ...object({ sessionId, target, generation: { type: 'integer', minimum: 1 }, x: { type: 'number', minimum: 0, maximum: 10000 },
      y: { type: 'number', minimum: 0, maximum: 10000 }, intent }, ['sessionId', 'intent']),
    oneOf: [{ required: ['target'] }, { required: ['generation', 'x', 'y'] }],
  },
  'live-browser-fill': object({ sessionId, target, value: { type: 'string', maxLength: 20000 }, intent }, ['sessionId', 'target', 'value', 'intent']),
  // file is a chat file the host hands over (skill.yaml: type: file); the
  // model passes its path and the browser pool puts its bytes in its place.
  'live-browser-upload': object({ sessionId, target, file: { type: 'object' }, intent }, ['sessionId', 'target', 'file', 'intent']),
  'live-browser-select': object({ sessionId, target, value: { type: 'string', minLength: 1, maxLength: 1000 }, intent }, ['sessionId', 'target', 'value', 'intent']),
  'live-browser-scroll': object({ sessionId, tab, dx: { type: 'number', minimum: -10000, maximum: 10000, default: 0 },
    dy: { type: 'number', minimum: -10000, maximum: 10000, default: 0 } }, ['sessionId']),
  'live-browser-screenshot': object({ sessionId, tab, fullPage: { type: 'boolean', default: false } }, ['sessionId']),
  'live-browser-request-handoff': object({ sessionId, reason: { type: 'string', enum: REASONS },
    summary: { type: 'string', minLength: 1, maxLength: 500 } }, ['sessionId', 'reason', 'summary']),
  'live-browser-sign-in': object({ sessionId, credential: { type: 'string', minLength: 1, maxLength: 200 },
    oneTimeCode: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9 -]{2,14}[A-Za-z0-9]$' }, intent }, ['sessionId']),
  'live-browser-fill-payment-card': object({ sessionId, amount: { type: 'string', pattern: CHARGE }, currency, intent }, ['sessionId', 'amount', 'currency']),
  'live-browser-pay': object({ sessionId, amount: { type: 'string', pattern: AMOUNT }, currency,
    merchant: { type: 'string', pattern: '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$', maxLength: 300 },
    paidWith: { type: 'array', maxItems: 4, items: object({ method: { type: 'string', minLength: 2, maxLength: 80, pattern: '^[^\\n\\r]+$' },
      amount: { type: 'string', pattern: AMOUNT } }, ['method', 'amount']) },
    target: { ...target, 'x-openseal-observationRef': { roles: ['button'], requireEnabled: true, requireFlags: ['finalPay'] } }, intent },
  ['sessionId', 'amount', 'currency', 'merchant', 'intent']),
  'live-browser-submit-payment-code': object({ sessionId, oneTimeCode: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9 -]{2,14}[A-Za-z0-9]$' }, intent },
    ['sessionId', 'oneTimeCode']),
  'live-browser-close-tab': object({ sessionId, tab }, ['sessionId', 'tab']),
  'live-browser-close': object({ sessionId }, ['sessionId']),
  'live-browser-listen': object({ sessionId, state: { type: 'string', enum: ['on', 'off'] }, speakerLabel: label, displayName: label,
    wakePhrases: { type: 'array', maxItems: 8, items: label }, speakReplies: { type: 'boolean', default: true },
    transcriptionModel: { type: 'string', minLength: 1, maxLength: 200 },
    speechModel: { type: 'string', minLength: 1, maxLength: 200 }, voice: { type: 'string', minLength: 1, maxLength: 100 } }, ['sessionId', 'state']),
  'live-browser-speak': object({ sessionId, text: { type: 'string', minLength: 1, maxLength: 3000 },
    speechModel: { type: 'string', minLength: 1, maxLength: 200 }, voice: { type: 'string', minLength: 1, maxLength: 100 } }, ['sessionId', 'text']),
});

// Minimal structural validation of model input before it reaches the browser.
export function validateInput(action, input) {
  const schema = schemas[action];
  if (!schema) throw new Error('unknown live browser action');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('input must be an object');
  for (const key of Object.keys(input)) if (!Object.hasOwn(schema.properties, key)) throw new Error(`unknown field ${key}`);
  for (const key of schema.required) if (input[key] === undefined) throw new Error(`${key} is required`);
  for (const [key, value] of Object.entries(input)) {
    const rule = schema.properties[key];
    const kind = rule.type === 'integer' ? Number.isInteger(value) : rule.type === 'number' ? Number.isFinite(value)
      : rule.type === 'array' ? Array.isArray(value) : rule.type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
        : typeof value === rule.type;
    if (!kind) throw new Error(`${key} has the wrong type`);
    if (typeof value === 'string' && ((rule.maxLength && value.length > rule.maxLength) || (rule.minLength && value.length < rule.minLength) ||
      (rule.pattern && !new RegExp(rule.pattern).test(value)) || (rule.enum && !rule.enum.includes(value)))) throw new Error(`${key} is invalid`);
    if (typeof value === 'number' && ((rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum))) {
      throw new Error(`${key} is out of range`);
    }
    if (Array.isArray(value) && (value.length > rule.maxItems || value.some(item => !validItem(rule.items, item)))) {
      throw new Error(`${key} is invalid`);
    }
  }
  if (schema.oneOf && schema.oneOf.filter(option => option.required.every(key => input[key] !== undefined)).length !== 1) {
    throw new Error('provide either target or generation with x and y');
  }
  return input;
}

function validItem(rule, item) {
  if (rule.type === 'object') {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (Object.keys(item).some(key => !Object.hasOwn(rule.properties, key)) || rule.required.some(key => item[key] === undefined)) return false;
    return Object.entries(item).every(([key, value]) => validItem(rule.properties[key], value));
  }
  return validString(rule, item);
}

const validString = (rule, value) => typeof value === 'string' && !(rule.maxLength && value.length > rule.maxLength) &&
  !(rule.minLength !== undefined ? value.length < rule.minLength : !value.length) && !(rule.pattern && !new RegExp(rule.pattern).test(value));
