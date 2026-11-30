'use strict';
// OpenAI Chat Completions via fetch, structured JSON only.
// json({model, system, user|messages, schema, name, effort, maxTokens, mock, timeoutMs})
// - response_format json_schema (strict) when `schema` is given, json_object otherwise
// - never sends temperature; uses max_completion_tokens
// - handles refusal, finish_reason "length" (retries once with a larger budget), bad JSON, 429/5xx
// - LLM_MOCK=1: returns `mock(ctx)` (validated against the schema) so the whole flow runs offline

const MODELS = {
  chat: () => process.env.CHAT_MODEL || 'gpt-6-luna',
  build: () => process.env.BUILD_MODEL || 'gpt-6-luna',
  qa: () => process.env.QA_MODEL || 'gpt-6-luna',
};

const isMock = () => process.env.LLM_MOCK === '1' || process.env.LLM_MOCK === 'true';

class LLMError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'LLMError';
    Object.assign(this, info);
  }
}

// ---------------------------------------------------------------- schema helpers

// Checks a schema satisfies OpenAI strict mode: every object has additionalProperties:false
// and lists every property in `required`. Returns a list of problems (empty = OK).
function strictProblems(schema, at = '$') {
  const out = [];
  if (!schema || typeof schema !== 'object') return out;
  const types = [].concat(schema.type || []);
  if (types.includes('object')) {
    if (schema.additionalProperties !== false) out.push(`${at}: additionalProperties must be false`);
    const props = Object.keys(schema.properties || {});
    const req = new Set(schema.required || []);
    for (const p of props) if (!req.has(p)) out.push(`${at}.${p}: not in required`);
    for (const r of req) if (!props.includes(r)) out.push(`${at}: required "${r}" missing from properties`);
    for (const p of props) out.push(...strictProblems(schema.properties[p], `${at}.${p}`));
  }
  if (types.includes('array')) {
    if (!schema.items) out.push(`${at}: array without items`);
    else out.push(...strictProblems(schema.items, `${at}[]`));
  }
  for (const k of ['minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'format', 'default']) {
    if (k in schema) out.push(`${at}: avoid "${k}" (enforce in code)`);
  }
  if (Array.isArray(schema.anyOf)) schema.anyOf.forEach((s, i) => out.push(...strictProblems(s, `${at}|${i}`)));
  return out;
}

// Minimal validator for the subset of JSON Schema we use. Returns list of errors.
function validate(schema, value, at = '$') {
  const errs = [];
  if (!schema) return errs;
  const types = [].concat(schema.type || []);
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  const t = typeOf(value);
  if (types.length) {
    const ok = types.some((x) => x === t || (x === 'number' && t === 'integer'));
    if (!ok) {
      errs.push(`${at}: expected ${types.join('|')}, got ${t}`);
      return errs;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at}: ${JSON.stringify(value)} not in enum`);
  if (t === 'object' && schema.properties) {
    for (const r of schema.required || []) if (!(r in value)) errs.push(`${at}: missing ${r}`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties[k]) errs.push(...validate(schema.properties[k], v, `${at}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${at}: unexpected ${k}`);
    }
  }
  if (t === 'array' && schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, `${at}[${i}]`)));
  return errs;
}

// Schema-building shorthands (all strict-friendly).
const S = {
  str: (description) => (description ? { type: 'string', description } : { type: 'string' }),
  nstr: (description) => (description ? { type: ['string', 'null'], description } : { type: ['string', 'null'] }),
  bool: (description) => (description ? { type: 'boolean', description } : { type: 'boolean' }),
  enum: (values, description) => ({ type: 'string', enum: values, ...(description ? { description } : {}) }),
  nenum: (values, description) => ({ type: ['string', 'null'], enum: [...values, null], ...(description ? { description } : {}) }),
  arr: (items, description) => ({ type: 'array', items, ...(description ? { description } : {}) }),
  obj: (properties, description) => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
    ...(description ? { description } : {}),
  }),
};

// ---------------------------------------------------------------- calls

let stats = { calls: 0, mockCalls: 0, errors: 0 };

async function callOnce({ apiKey, model, messages, schema, name, effort, maxTokens, timeoutMs }) {
  const body = {
    model,
    messages,
    max_completion_tokens: maxTokens,
    response_format: schema
      ? { type: 'json_schema', json_schema: { name: name || 'output', strict: true, schema } }
      : { type: 'json_object' },
  };
  if (effort) body.reasoning_effort = effort;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch((process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new LLMError(err.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : `network: ${err.message}`, { retryable: true });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 400);
    try {
      msg = JSON.parse(text).error?.message || msg;
    } catch {}
    throw new LLMError(`OpenAI ${res.status}: ${msg}`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  const data = JSON.parse(text);
  const choice = data.choices?.[0] || {};
  const msg = choice.message || {};
  if (msg.refusal) throw new LLMError(`refusal: ${String(msg.refusal).slice(0, 200)}`, { refusal: true, retryable: true });
  if (choice.finish_reason === 'length') throw new LLMError('truncated (finish_reason=length)', { truncated: true, retryable: true });
  let parsed;
  try {
    parsed = JSON.parse(msg.content || '');
  } catch {
    throw new LLMError('invalid JSON in model output', { badJson: true, retryable: true });
  }
  if (schema) {
    const errs = validate(schema, parsed);
    if (errs.length) throw new LLMError('schema mismatch: ' + errs.slice(0, 3).join('; '), { badJson: true, retryable: true });
  }
  return { parsed, usage: data.usage };
}

async function json(opts) {
  const {
    model = MODELS.build(),
    system,
    user,
    messages: extra,
    schema,
    name,
    effort,
    maxTokens = 4000,
    mock,
    timeoutMs = 120000,
    label = name || 'llm',
    apiKey = process.env.OPENAI_API_KEY,
  } = opts;

  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  if (extra) messages.push(...extra);
  if (user) messages.push({ role: 'user', content: typeof user === 'string' ? user : JSON.stringify(user) });

  if (isMock()) {
    stats.mockCalls++;
    if (typeof mock !== 'function') throw new LLMError(`no mock provided for ${label}`);
    const out = await mock({ system, user, messages });
    if (schema) {
      const errs = validate(schema, out);
      if (errs.length) throw new LLMError(`mock for ${label} violates schema: ${errs.slice(0, 5).join('; ')}`);
    }
    return out;
  }

  if (!apiKey) throw new LLMError('No OpenAI API key. Add yours under Credentials.', { status: 400, noKey: true });

  let budget = maxTokens;
  let lastErr;
  let lengthRetried = false;
  let contentRetried = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    stats.calls++;
    const started = Date.now();
    try {
      const { parsed, usage } = await callOnce({ apiKey, model, messages, schema, name, effort, maxTokens: budget, timeoutMs });
      if (process.env.LLM_LOG === '1') {
        console.log(`[llm] ${label} ${model} ${Date.now() - started}ms in=${usage?.prompt_tokens} out=${usage?.completion_tokens}`);
      }
      return parsed;
    } catch (err) {
      stats.errors++;
      lastErr = err;
      console.warn(`[llm] ${label} ${model} attempt ${attempt + 1} failed: ${err.message}`);
      if (!err.retryable) break;
      if (err.truncated) {
        if (lengthRetried) break;
        lengthRetried = true;
        budget = Math.min(Math.round(budget * 2), 64000);
        continue;
      }
      if (err.refusal || err.badJson) {
        if (contentRetried) break;
        contentRetried = true;
        continue;
      }
      // network / 429 / 5xx: back off
      await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

module.exports = { json, MODELS, isMock, S, validate, strictProblems, LLMError, stats: () => ({ ...stats }) };
