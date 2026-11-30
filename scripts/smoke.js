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
  TWILIO_MOCK: '1',
  JOBBER_MOCK: '1',
  MISSED_TEXT_DELAY_MS: '200',
  PUBLIC_BASE_URL: `http://127.0.0.1:${APP_PORT}`,
  PORT: String(APP_PORT),
});
// Runs on the JSON file store by default; set DATABASE_URL to run the same flow against Postgres.
const RUN = Date.now().toString(36);

// ---- mock GPT-Live: greets, echoes a transcript, calls save_details then end_call.
const sessions = [];
let rejectPcm = false;
// Trade-desk calls (book_job tool) are scripted in order: emergency words, tool-only emergency, Spanish, routine booking.
const TRADE_SCENES = ['emergency', 'situation', 'spanish', 'booking'];
let tradeSessions = 0;
const liveWss = new WebSocketServer({ port: LIVE_PORT });
liveWss.on('connection', (ws, req) => {
  const s = { auth: req.headers.authorization, start: null, audioIn: 0, toolOutputs: [], appended: [], scene: '' };
  sessions.push(s);
  const send = (m) => ws.send(JSON.stringify(m));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'session.start') {
      s.start = m.session;
      const names = (m.session.delegation?.responses?.tools || []).map((t) => t.name);
      if (names.includes('book_job')) s.scene = TRADE_SCENES[tradeSessions++] || 'booking';
      if (rejectPcm && m.session.audio.format.type === 'audio/pcm') return send({ type: 'error', error: { message: 'Unsupported audio format: audio/pcm' } });
      send({ type: 'session.started', session: { id: 'sess_1' } });
    } else if (m.type === 'session.instructions.append') {
      s.appended.push(m.content);
    } else if (m.type === 'session.commentary.append') {
      s.opening = m.content;
      send({ type: 'session.output_transcript.delta', delta: 'Hello, ' });
      send({ type: 'session.output_transcript.delta', delta: 'how can I help?' });
      send({ type: 'session.output_audio.delta', delta: Buffer.alloc(800, 0xff).toString('base64') });
    } else if (m.type === 'session.input_audio.append') {
      s.audioIn++;
      if (s.scene === 'emergency') {
        if (s.audioIn === 1) send({ type: 'session.input_transcript.delta', delta: 'My pipe burst and there is no heat, water is everywhere.' });
        return;
      }
      if (s.scene === 'situation') {
        if (s.audioIn === 1) {
          send({ type: 'session.input_transcript.delta', delta: 'Hello, I need someone to take a look.' });
          send({ type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', status: 'completed', call_id: 'c1', name: 'report_situation', arguments: JSON.stringify({ category: 'no_heat', detail: 'the heat is out' }) } } });
        }
        return;
      }
      if (s.scene === 'spanish') {
        if (s.audioIn === 1) send({ type: 'session.input_transcript.delta', delta: 'Hola, necesito un plomero para una llave que gotea.' });
        return;
      }
      if (s.scene === 'booking') {
        if (s.audioIn === 3) {
          send({ type: 'session.input_transcript.delta', delta: 'This is Ana Ruiz. The kitchen faucet drips. Tuesday morning between 8 and 10 works.' });
          send({ type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', status: 'completed', call_id: 'c1', name: 'book_job', arguments: JSON.stringify({ name: 'Ana Ruiz', phone: '+14155550199', address: '12 Oak St, Austin, TX 78701', problem: 'Kitchen faucet drips', window: 'Tuesday 8am to 10am' }) } } });
        }
        return;
      }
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
      // Emergency scenes are ended by the server transfer, not by end_call, so the test can see that path on its own.
      if (s.toolOutputs.length === 1 && s.scene !== 'situation' && s.scene !== 'emergency') {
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

  // ---- BookedLine: emergencies, Spanish, missed-call texts, Jobber booking
  {
    const emergency = require('../src/emergency');
    const smsMod = require('../src/sms');
    const jobber = require('../src/jobber');
    const twilioMod = require('../src/twilio');
    assert.equal(emergency.classify('no heat')?.id, 'no_heat');
    assert.equal(emergency.classify('se reventó la tubería')?.id, 'burst_pipe');
    assert.equal(emergency.classify('no hay calefacción')?.id, 'no_heat');
    assert.equal(emergency.classify('the kitchen faucet drips'), null);
    assert.equal(smsMod.isYes('YES'), true);
    assert.equal(smsMod.isYes('sí'), true);
    assert.equal(smsMod.isYes('yes please'), false);
    assert.equal(smsMod.missedKind('no-answer', { data: { direction: 'inbound', from: '+1555' } }), 'no-answer');
    assert.equal(smsMod.missedKind('canceled', { data: { direction: 'inbound', from: '+1555' } }), 'abandoned');
    assert.equal(smsMod.missedKind('busy', { data: { direction: 'outbound', from: '+1555' } }), null);
    assert.equal(smsMod.missedKind('no-answer', { data: { direction: 'inbound', from: '+1555', startedAt: 'x' } }), null);
    assert.equal(smsMod.missedKind('completed', { data: { direction: 'inbound', from: '+1555' } }), 'abandoned');
    assert.equal(smsMod.missedKind('completed', { data: { direction: 'inbound', from: '+1555', startedAt: 'x' } }), null);
    const addr = jobber.parseAddress('12 Oak St, Austin, TX 78701');
    assert.equal(addr.city, 'Austin');
    assert.equal(addr.province, 'TX');
    assert.equal(addr.postalCode, '78701');
    r = await req('GET', '/api/me');
    assert.ok(r.json.roles.some((role) => role.id === 'hvac' && role.language === 'English and Spanish'));
    assert.ok(r.json.roles.some((role) => role.id === 'plumber'));
    console.log('ok  emergency categories, Spanish phrases, HVAC preset');

    const connect = await fetch(`http://127.0.0.1:${APP_PORT}/api/jobber/connect`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(connect.status, 302);
    r = await req('GET', '/api/settings');
    assert.equal(r.json.jobber.connected, true);
    assert.equal(r.json.jobber.accountName, 'Mock Jobber');
    console.log('ok  Jobber mock connect');

    r = await req('POST', '/api/agents', {
      name: 'Shop line', company: 'Northside Plumbing', role: 'plumber', language: 'English and Spanish',
      goal: 'Book routine visits and transfer emergencies.', transferNumber: '+14155550900',
    });
    assert.equal(r.status, 200, r.text);
    const shop = r.json.agent;
    r = await req('GET', `/api/agents/${shop.id}`);
    assert.ok(r.json.preview.tools.includes('report_situation') && r.json.preview.tools.includes('book_job'));
    assert.match(r.json.preview.prompt, /English and Spanish/);
    assert.match(r.json.preview.prompt, /any hour/);
    const owner = '+14155550900';
    const shopNumber = '+15551230000';

    async function tradeCall(sid, from) {
      const voice = await req('POST', `/twilio/voice/${shop.id}`, { CallSid: sid, From: from, To: shopNumber }, { form: true });
      assert.equal(voice.status, 200, voice.text);
      const callId = voice.text.match(/name="callId" value="([^"]+)"/)[1];
      const token = voice.text.match(/name="token" value="([^"]+)"/)[1];
      const before = sessions.length;
      const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/twilio/media`);
      await new Promise((res) => ws.on('open', res));
      ws.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZ' + sid, callSid: sid, customParameters: { callId, token } } }));
      const session = await until(() => (sessions.length > before && sessions[before].opening ? sessions[before] : null));
      for (let i = 0; i < 4; i++) ws.send(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: Buffer.alloc(160, 0xff).toString('base64') } }));
      return { ws, callId, session };
    }

    const transfersBefore = twilioMod.mockLog.filter((m) => m.type === 'transfer').length;
    const burst = await tradeCall('CAburst', '+15550004444');
    assert.equal(burst.session.scene, 'emergency');
    const burstCall = await until(async () => {
      const x = await req('GET', `/api/calls/${burst.callId}`);
      return x.json.call.endedReason === 'transferred' ? x.json.call : null;
    }, 20000);
    assert.equal(burstCall.emergency.category, 'burst_pipe');
    assert.equal(burstCall.emergency.via, 'transcript');
    assert.equal(burstCall.transferredTo, owner);
    assert.equal(twilioMod.mockLog.filter((m) => m.type === 'transfer').length, transfersBefore + 1);
    assert.match(twilioMod.mockLog.filter((m) => m.type === 'transfer').at(-1).say, /on-call technician/);
    burst.ws.close();
    console.log('ok  emergency transcript always live-transfers (no model tool)');

    const heat = await tradeCall('CAheat', '+15550005555');
    assert.equal(heat.session.scene, 'situation');
    await until(() => heat.session.toolOutputs.length >= 1);
    assert.equal(heat.session.toolOutputs[0].emergency, true);
    assert.equal(heat.session.toolOutputs[0].category, 'no_heat');
    const heatCall = await until(async () => {
      const x = await req('GET', `/api/calls/${heat.callId}`);
      return x.json.call.endedReason === 'transferred' ? x.json.call : null;
    }, 20000);
    assert.equal(heatCall.emergency.via, 'tool');
    assert.equal(heatCall.emergency.category, 'no_heat');
    assert.equal(twilioMod.mockLog.filter((m) => m.type === 'transfer').length, transfersBefore + 2);
    heat.ws.close();
    console.log('ok  report_situation no_heat transfers even without emergency words');

    const spanish = await tradeCall('CAes', '+15550006666');
    assert.equal(spanish.session.scene, 'spanish');
    await until(() => spanish.session.appended.some((line) => /Speak only Spanish/.test(line)));
    const spanishCall = await until(async () => {
      const x = await req('GET', `/api/calls/${spanish.callId}`);
      return x.json.call.language === 'es' ? x.json.call : null;
    });
    assert.notEqual(spanishCall.endedReason, 'transferred');
    assert.equal(twilioMod.mockLog.filter((m) => m.type === 'transfer').length, transfersBefore + 2);
    spanish.ws.close();
    console.log('ok  Spanish caller switches the call to Spanish');

    const booked = await tradeCall('CAbook', '+14155550199');
    assert.equal(booked.session.scene, 'booking');
    await until(() => booked.session.toolOutputs.some((o) => o.ok === true && /Jobber/.test(o.note || '')));
    const pending = await until(async () => {
      const x = await req('GET', `/api/calls/${booked.callId}`);
      return x.json.call.booking?.status === 'pending_owner' ? x.json.call : null;
    }, 20000);
    assert.ok(pending.booking.clientId);
    assert.ok(pending.booking.requestId);
    assert.equal(pending.booking.createdClient, true);
    const ownerText = smsMod.outbox.find((m) => m.to === owner && /Reply YES/.test(m.body));
    assert.ok(ownerText, 'owner job SMS missing');
    assert.match(ownerText.body, /Ana Ruiz/);
    assert.match(ownerText.body, /Tuesday 8am to 10am/);
    const customerYes = await req('POST', `/twilio/sms/${shop.id}`, { From: '+14155550199', To: shopNumber, Body: 'YES' }, { form: true });
    assert.equal(customerYes.status, 200);
    assert.match(customerYes.text, /follow up/);
    assert.doesNotMatch(customerYes.text, /Confirmed/);
    const ownerYes = await req('POST', `/twilio/sms/${shop.id}`, { From: owner, To: shopNumber, Body: 'YES' }, { form: true });
    assert.equal(ownerYes.status, 200, ownerYes.text);
    assert.match(ownerYes.text, /Confirmed/);
    assert.match(ownerYes.text, /Tuesday 8am to 10am/);
    const confirmed = await until(async () => {
      const x = await req('GET', `/api/calls/${booked.callId}`);
      return x.json.call.booking?.status === 'confirmed' ? x.json.call : null;
    });
    assert.ok(confirmed.booking.jobId);
    const againYes = await req('POST', `/twilio/sms/${shop.id}`, { From: owner, To: shopNumber, Body: 'YES' }, { form: true });
    assert.match(againYes.text, /Already confirmed/);
    assert.equal(jobber.mockState().jobs.length, 1);
    assert.ok(jobber.mockState().ops.some((op) => op.op === 'requestCreate'));
    assert.ok(jobber.mockState().ops.some((op) => op.op === 'jobCreate'));
    const storeMod = require('../src/store');
    const shopRow = await storeMod.getAgent(shop.id);
    const ownerUser = await storeMod.getUser(shopRow.user_id);
    const again = await jobber.book(ownerUser, { name: 'Ana Ruiz', phone: '+14155550199', address: '12 Oak St, Austin, TX 78701', problem: 'Same faucet', window: 'Wednesday 9am' });
    assert.equal(again.ok, true);
    assert.equal(again.createdClient, false);
    assert.equal(again.clientId, pending.booking.clientId);
    booked.ws.close();
    console.log('ok  Jobber request, owner SMS, YES confirms the job, same client is reused');

    const miss1 = await req('POST', `/twilio/voice/${shop.id}`, { CallSid: 'CAmiss1', From: '+15550007777', To: shopNumber }, { form: true });
    assert.equal(miss1.status, 200);
    r = await req('POST', `/twilio/status/${shop.id}`, { CallSid: 'CAmiss1', CallStatus: 'no-answer' }, { form: true });
    assert.equal(r.status, 204);
    const miss2 = await req('POST', `/twilio/voice/${shop.id}`, { CallSid: 'CAmiss2', From: '+15550008888', To: shopNumber }, { form: true });
    assert.equal(miss2.status, 200);
    r = await req('POST', `/twilio/status/${shop.id}`, { CallSid: 'CAmiss2', CallStatus: 'canceled' }, { form: true });
    assert.equal(r.status, 204);
    const texts = await until(() => {
      const rows = smsMod.outbox.filter((m) => /missed your call/i.test(m.body));
      return rows.length >= 2 ? rows : null;
    }, 8000);
    assert.ok(texts.some((m) => m.to === '+15550007777'));
    assert.ok(texts.some((m) => m.to === '+15550008888'));
    assert.match(texts[0].body, /Northside Plumbing/);
    assert.match(texts[0].body, /Lo sentimos/);
    console.log('ok  missed-call text-back (no-answer and abandoned)');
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
