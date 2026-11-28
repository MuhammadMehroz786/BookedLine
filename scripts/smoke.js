'use strict';
// Offline end-to-end smoke test. Starts a mock GPT-Live server and the app (file store, mock LLM),
// then: sign up, create agent, inbound Twilio webhook -> media stream -> bridge -> tools -> transcript,
// a browser test call, call logs, and the post-call summary.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { WebSocketServer, WebSocket } = require('ws');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vaf-'));
const LIVE_PORT = 5961;
const APP_PORT = 5962;
Object.assign(process.env, {
  DATA_FILE: path.join(tmp, 'db.json'),
  LLM_MOCK: '1',
  SESSION_SECRET: 'smoke-secret',
  OPENAI_API_KEY: 'sk-test',
  OPENAI_LIVE_URL: `ws://127.0.0.1:${LIVE_PORT}`,
  TWILIO_SKIP_SIGNATURE: '1',
  PUBLIC_BASE_URL: `http://127.0.0.1:${APP_PORT}`,
  PORT: String(APP_PORT),
});
// Runs on the JSON file store by default; set DATABASE_URL to run the same flow against Postgres.
const RUN = Date.now().toString(36);

// ---- mock GPT-Live: greets, echoes a transcript, calls save_details then end_call.
const sessions = [];
let rejectPcm = false;
const liveWss = new WebSocketServer({ port: LIVE_PORT });
liveWss.on('connection', (ws, req) => {
  const s = { auth: req.headers.authorization, start: null, audioIn: 0, toolOutputs: [] };
  sessions.push(s);
  const send = (m) => ws.send(JSON.stringify(m));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'session.start') {
      s.start = m.session;
      if (rejectPcm && m.session.audio.format.type === 'audio/pcm') return send({ type: 'error', error: { message: 'Unsupported audio format: audio/pcm' } });
      send({ type: 'session.started', session: { id: 'sess_1' } });
    } else if (m.type === 'session.commentary.append') {
      s.opening = m.content;
      send({ type: 'session.output_transcript.delta', delta: 'Hello, ' });
      send({ type: 'session.output_transcript.delta', delta: 'how can I help?' });
      send({ type: 'session.output_audio.delta', delta: Buffer.alloc(800, 0xff).toString('base64') });
    } else if (m.type === 'session.input_audio.append') {
      s.audioIn++;
      const followUp = (s.start.delegation?.responses?.tools || []).some((t) => t.name === 'save_answers');
      if (s.audioIn === 3 && followUp) {
        // Form follow-up call: the caller answers the script questions.
        send({ type: 'session.input_transcript.delta', delta: 'We expect 120 guests and about 20k.' });
        send({ type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', status: 'completed', call_id: 'c1', name: 'save_answers', arguments: JSON.stringify({ q1: '120 guests', q2: 'About 20k' }) } } });
      } else if (s.audioIn === 3) {
        send({ type: 'session.input_transcript.delta', delta: 'Hi, this is Sam, call me back on 555 0100.' });
        send({ type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', status: 'completed', call_id: 'c1', name: 'save_details', arguments: JSON.stringify({ name: 'Sam', phone: '5550100', email: '', reason: 'callback', notes: '' }) } } });
      }
    } else if (m.type === 'response.item.create') {
      s.toolOutputs.push(JSON.parse(m.item.output));
      if (s.toolOutputs.length === 1) {
        send({ type: 'session.output_transcript.delta', delta: 'Thanks Sam, goodbye!' });
        send({ type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', status: 'completed', call_id: 'c2', name: 'end_call', arguments: '{"reason":"done"}' } } });
      }
    }
  });
});

let cookie = '';
async function req(method, url, body, { form } = {}) {
  const headers = { cookie };
  let payload;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(body).toString();
  } else if (body) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${url}`, { method, headers, body: payload });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error('timed out waiting');
}

async function main() {
  const { main: start, server } = require('../src/server');
  await start();
  await sleep(200);

  // auth
  let r = await req('POST', '/api/auth/signup', { email: `owner-${RUN}@example.com`, password: 'password123', name: 'Owner' });
  assert.equal(r.status, 200, r.text);
  r = await req('GET', '/api/me');
  assert.equal(r.json.user.email, `owner-${RUN}@example.com`);
  console.log('ok  signup + session');

  // agent
  r = await req('POST', '/api/agents', { name: 'Front desk', company: 'Acme Dental', goal: 'Book cleanings and take messages.', transferNumber: '+14155550123', knowledge: 'Open Mon-Fri 9-5.' });
  assert.equal(r.status, 200, r.text);
  const agent = r.json.agent;
  r = await req('GET', `/api/agents/${agent.id}`);
  assert.match(r.json.preview.opening, /Acme Dental/);
  assert.deepEqual(r.json.preview.tools, ['save_details', 'end_call', 'transfer_call']);
  console.log('ok  create agent + prompt preview');

  // inbound webhook
  r = await req('POST', `/twilio/voice/${agent.id}`, { CallSid: 'CA123', From: '+15550001111', To: '+15550002222' }, { form: true });
  assert.equal(r.status, 200);
  const callId = r.text.match(/name="callId" value="([^"]+)"/)[1];
  const token = r.text.match(/name="token" value="([^"]+)"/)[1];
  assert.match(r.text, /<Connect><Stream url="ws:\/\/127\.0\.0\.1:5962\/twilio\/media">/);
  console.log('ok  inbound TwiML');

  // bad token is rejected
  {
    const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/twilio/media`);
    await new Promise((res) => ws.on('open', res));
    ws.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZ0', callSid: 'CA0', customParameters: { callId, token: '1.bad' } } }));
    await new Promise((res) => ws.on('close', res));
    console.log('ok  forged stream token rejected');
  }

  // media stream
  const tw = new WebSocket(`ws://127.0.0.1:${APP_PORT}/twilio/media`);
  const fromApp = [];
  tw.on('message', (m) => fromApp.push(JSON.parse(m)));
  await new Promise((res) => tw.on('open', res));
  tw.send(JSON.stringify({ event: 'connected' }));
  tw.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZ1', callSid: 'CA123', customParameters: { callId, token } } }));
  await until(() => sessions[0]?.opening);
  const s = sessions[0];
  assert.equal(s.auth, 'Bearer sk-test');
  assert.equal(s.start.model, 'gpt-live-1.1');
  assert.deepEqual(s.start.audio.format, { type: 'audio/pcmu', rate: 8000 });
  assert.match(s.start.instructions, /Acme Dental/);
  assert.equal(s.start.delegation.responses.tools.length, 3);
  assert.match(s.opening, /Thanks for calling Acme Dental/);
  for (let i = 0; i < 4; i++) tw.send(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: Buffer.alloc(160, 0xff).toString('base64') } }));
  await until(() => fromApp.some((m) => m.event === 'media' && m.streamSid === 'MZ1'));
  await until(() => s.toolOutputs.length >= 2);
  assert.equal(s.toolOutputs[0].ok, true);
  console.log('ok  audio both ways + tools (save_details, end_call)');

  // end_call -> hang up attempt (no Twilio creds here, so it is logged) -> bridge stops -> finalize
  const done = await until(async () => {
    const x = await req('GET', `/api/calls/${callId}`);
    return x.json.call.analysis ? x.json.call : null;
  }, 20000);
  assert.equal(done.endedReason, 'agent_ended');
  assert.equal(done.captured.name, 'Sam');
  assert.equal(done.transcript[0].role, 'agent');
  assert.match(done.transcript[0].text, /^Hello, how can I help?/);
  assert.ok(done.transcript.some((t) => t.role === 'caller' && /Sam/.test(t.text)));
  assert.ok(done.analysis.summary);
  tw.close();
  console.log('ok  call finalized: transcript, captured details, summary');

  // status callback for a call that never connected
  r = await req('POST', `/twilio/status/${agent.id}`, { CallSid: 'CA123', CallStatus: 'completed', CallDuration: '12' }, { form: true });
  assert.equal(r.status, 204);

  // browser test call (cookie + origin required)
  {
    const bad = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws/test?agent=${agent.id}`);
    await new Promise((res) => bad.on('error', res).on('close', res));
    const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws/test?agent=${agent.id}`, { headers: { cookie, origin: `http://127.0.0.1:${APP_PORT}` } });
    const got = [];
    ws.on('message', (m) => got.push(JSON.parse(m)));
    await new Promise((res) => ws.on('open', res));
    await until(() => got.some((m) => m.event === 'status' && m.status === 'live'));
    for (let i = 0; i < 4; i++) ws.send(JSON.stringify({ event: 'media', payload: Buffer.alloc(160, 0xff).toString('base64') }));
    await until(() => got.some((m) => m.event === 'hangup'), 15000);
    assert.ok(got.some((m) => m.event === 'transcript' && m.role === 'agent'));
    assert.ok(got.some((m) => m.event === 'media'));
    assert.ok(got.some((m) => m.event === 'tool' && m.name === 'save_details' && m.args.name === 'Sam'));
    assert.deepEqual(got.find((m) => m.event === 'format').format, { type: 'audio/pcm', rate: 24000 });
    assert.deepEqual(sessions[1].start.audio.format, { type: 'audio/pcm', rate: 24000 });
    console.log('ok  browser test call (auth, HD 24 kHz audio, transcript, tool events, hangup)');
  }

  // bring-your-own-key: a saved user key is encrypted, never echoed, and used instead of the server key
  r = await req('PUT', '/api/settings/openai', { apiKey: 'sk-test-own-key-1234' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.openai.ownKey, true);
  assert.equal(r.json.openai.keyHint, '••••1234');
  assert.ok(!JSON.stringify(r.json).includes('sk-test-own'));
  r = await req('PUT', '/api/settings/openai', { apiKey: 'not-a-key' });
  assert.equal(r.status, 400);
  console.log('ok  user OpenAI key saved (encrypted, hinted, validated)');

  // simulated outbound test call: outbound opener + contact context reach the model
  {
    const q = new URLSearchParams({ agent: agent.id, mode: 'outbound', name: 'Jordan', notes: 'Asked for a whitening quote', number: '+14155550199' });
    const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws/test?${q}`, { headers: { cookie, origin: `http://127.0.0.1:${APP_PORT}` } });
    const got = [];
    ws.on('message', (m) => got.push(JSON.parse(m)));
    await new Promise((res) => ws.on('open', res));
    rejectPcm = true;
    const before = sessions.length;
    await until(() => sessions.length === before + 2 && sessions[before + 1].opening);
    const s2 = sessions[before + 1];
    assert.deepEqual(s2.start.audio.format, { type: 'audio/pcmu', rate: 8000 });
    await until(() => got.some((m) => m.event === 'format'));
    assert.equal(got.find((m) => m.event === 'format').format.type, 'audio/pcmu');
    assert.match(s2.opening, /Hi Jordan, this is Alex calling from Acme Dental/);
    assert.match(s2.start.instructions, /OUTBOUND call/);
    assert.match(s2.start.instructions, /whitening quote/);
    assert.equal(s2.auth, 'Bearer sk-test-own-key-1234');
    ws.close();
    await sleep(300);
    console.log('ok  simulated outbound call (opener, contact context, HD to mu-law fallback)');
  }

  r = await req('GET', '/api/calls');
  assert.equal(r.json.calls.length, 3);
  assert.equal(r.json.calls[0].simulate, 'outbound');
  r = await req('GET', '/api/agents');
  assert.equal(r.json.agents[0].tested, true);
  console.log('ok  call logs');

  // ---- lead forms: builder, public form, CRM, call queue, follow-up call
  r = await req('POST', '/api/forms', { name: 'Event inquiry' });
  assert.equal(r.status, 200, r.text);
  let form = r.json.form;
  assert.equal(form.call.agentId, agent.id);
  assert.deepEqual(form.fields.map((f) => f.type), ['text', 'phone', 'email']);
  r = await req('PUT', `/api/forms/${form.id}`, {
    ...form,
    title: 'Plan your event',
    fields: [...form.fields, { label: 'Event type', type: 'select', options: ['Wedding', 'Corporate'], required: true }],
    call: { ...form.call, delayMinutes: 0, questions: [{ question: 'How many guests?' }, { question: 'What is your budget?' }] },
    ghl: { enabled: true, tags: 'test' },
  });
  assert.equal(r.status, 200, r.text);
  form = r.json.form;
  assert.equal(form.fields[3].id, 'event_type');
  assert.deepEqual(form.call.questions.map((q) => q.id), ['q1', 'q2']);
  assert.ok(form.problems.some((p) => /no Twilio number/.test(p)));
  console.log('ok  form builder (fields, questions, problems)');

  r = await req('GET', `/api/public/forms/${form.id}`);
  assert.equal(r.json.title, 'Plan your event');
  assert.match(r.json.consent, /Acme Dental/);
  assert.ok(!('call' in r.json) && !('ghl' in r.json), 'public view hides settings');
  const submit = (body) => req('POST', `/api/public/forms/${form.id}/submit`, body);
  r = await submit({ answers: { name: 'Lee', phone: '4155550100', event_type: 'Wedding' } });
  assert.equal(r.status, 400, 'consent required');
  r = await submit({ answers: { name: 'Lee', phone: 'abc', event_type: 'Wedding' }, consent: true });
  assert.equal(r.status, 400, 'bad phone rejected');
  r = await submit({ answers: { name: 'Lee', phone: '4155550100', event_type: 'Party' }, consent: true });
  assert.equal(r.status, 400, 'select option enforced');
  r = await submit({ answers: { name: 'Spam', phone: '4155550100', event_type: 'Wedding' }, consent: true, website: 'http://spam' });
  assert.equal(r.status, 200, 'honeypot answers ok');
  r = await submit({ answers: { name: 'Lee Park', phone: '(415) 555-0100', email: 'lee@example.com', event_type: 'Wedding' }, consent: true });
  assert.equal(r.status, 200, r.text);
  r = await req('GET', '/api/leads');
  assert.equal(r.json.leads.length, 1, 'honeypot stored nothing');
  const lead = r.json.leads[0];
  assert.equal(lead.contact.phone, '+14155550100');
  console.log('ok  public form: consent, validation, honeypot, phone normalised to E.164');

  // Delay 0: the dialer claims it immediately; the agent has no Twilio number, so it fails with a clear reason.
  const afterDial = await until(async () => {
    const x = (await req('GET', `/api/leads/${lead.id}`)).json.lead;
    return x.callStatus === 'failed' && x.ghl.status === 'not_connected' ? x : null;
  }, 15000);
  assert.match(afterDial.callError, /no Twilio number/);
  assert.equal(afterDial.answers.find((a) => a.label === 'Event type').value, 'Wedding');
  assert.ok(afterDial.consent.at);
  console.log('ok  CRM lead: queue claimed it, failure reason recorded, GHL status tracked');

  // Browser test of the follow-up script
  {
    const before = sessions.length;
    const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws/test?agent=${agent.id}&form=${form.id}`, { headers: { cookie, origin: `http://127.0.0.1:${APP_PORT}` } });
    await new Promise((res) => ws.on('open', res));
    await until(() => sessions.length > before && sessions[sessions.length - 1].opening);
    const s3 = sessions[sessions.length - 1];
    assert.match(s3.opening, /Lee Park.*Event inquiry/);
    assert.match(s3.start.instructions, /form follow-up/);
    assert.match(s3.start.instructions, /How many guests\?/);
    assert.ok(s3.start.delegation.responses.tools.some((t) => t.name === 'save_answers'));
    ws.close();
    await sleep(300);
    console.log('ok  follow-up script test call (opening, questions, save_answers tool)');
  }

  // A follow-up phone call reports its answers back to the CRM lead.
  {
    const storeMod = require('../src/store');
    const callsMod = require('../src/calls');
    const formsMod = require('../src/forms');
    const secretsMod = require('../src/secrets');
    const leadRow = await storeMod.getSubmission(lead.id);
    const fcall = await callsMod.createCall({ user: await storeMod.getUser(leadRow.user_id), agent: await storeMod.getAgent(agent.id), direction: 'outbound', from: '+15550002222', to: leadRow.data.contact.phone, contact: { name: 'Lee Park' } });
    await callsMod.patchCall(fcall.id, { followUp: formsMod.followUpScript(formsMod.normalize((await storeMod.getForm(form.id)).data), { submissionId: lead.id, contact: leadRow.data.contact, data: leadRow.data }) });
    await storeMod.patchSubmissionData(lead.id, { callStatus: 'calling', callId: fcall.id });
    const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/twilio/media`);
    await new Promise((res) => ws.on('open', res));
    ws.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZf', callSid: 'CAfollow', customParameters: { callId: fcall.id, token: secretsMod.makeToken('stream', fcall.id, 60000) } } }));
    const iv = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: Buffer.alloc(160, 0xff).toString('base64') } })), 20);
    const done = await until(async () => {
      const x = (await req('GET', `/api/leads/${lead.id}`)).json.lead;
      return x.callStatus === 'completed' ? x : null;
    }, 20000);
    clearInterval(iv);
    ws.close();
    assert.deepEqual(done.callAnswers.map((a) => a.answer), ['120 guests', 'About 20k']);
    assert.equal(done.callAnswers[0].question, 'How many guests?');
    assert.ok(done.callSummary);
    console.log('ok  follow-up call: answers + summary written back to the CRM lead');
  }

  // isolation: a second user cannot see the first user's agent
  cookie = '';
  await req('POST', '/api/auth/signup', { email: `other-${RUN}@example.com`, password: 'password123' });
  r = await req('GET', `/api/agents/${agent.id}`);
  assert.equal(r.status, 404);
  r = await req('GET', `/api/calls/${callId}`);
  assert.equal(r.status, 404);
  r = await req('GET', `/api/forms/${form.id}`);
  assert.equal(r.status, 404);
  r = await req('GET', `/api/leads/${lead.id}`);
  assert.equal(r.status, 404);
  r = await req('POST', `/api/leads/${lead.id}/call`, {});
  assert.equal(r.status, 404);
  r = await req('GET', '/api/leads');
  assert.equal(r.json.leads.length, 0);
  console.log('ok  tenant isolation (agents, calls, forms, leads)');

  console.log('\nsmoke: all passed');
  server.close();
  liveWss.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('smoke FAILED:', err);
  process.exit(1);
});
