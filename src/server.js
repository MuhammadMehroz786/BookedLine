'use strict';
// Voice Agent Factory server: accounts, agent builder API, Twilio webhooks, and two WebSocket
// endpoints on the same port: /twilio/media (Twilio Media Streams) and /ws/test (browser test calls).

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const store = require('./store');
const S = require('./secrets');
const agents = require('./agents');
const calls = require('./calls');
const tw = require('./twilio');
const live = require('./live');
const llm = require('./llm');
const { uid, str, clip, validEmail } = require('./util');

const PUBLIC = path.join(__dirname, '..', 'public');
const COOKIE = 'vaf_session';
const SESSION_TTL = 1000 * 60 * 60 * 24 * 14;
const STREAM_TTL = 1000 * 60 * 60 * 2;
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== '0';

if (!process.env.PUBLIC_BASE_URL) console.warn('[config] PUBLIC_BASE_URL is not set: Twilio URLs are derived from request headers.');
if (process.env.OPENAI_API_KEY) console.warn('[config] OPENAI_API_KEY is set: it is used for any user who has not saved their own key.');
if (llm.isMock()) console.warn('[llm] LLM_MOCK=1: drafts and call summaries use mock outputs.');

// ---------------------------------------------------------------- helpers

function baseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}
const wsBase = (base) => base.replace(/^http/, 'ws');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function userFromCookie(cookieHeader) {
  const id = S.readSession(parseCookies(cookieHeader)[COOKIE]);
  return id ? store.getUser(id) : null;
}

function setSession(req, res, userId) {
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `${COOKIE}=${encodeURIComponent(S.makeSession(userId, SESSION_TTL))}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}`);
}

const hits = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  return arr.length > limit;
}

function userView(u) {
  return { id: u.id, email: u.email, name: u.data?.name || '' };
}

function agentView(row, req) {
  const base = baseUrl(req);
  return {
    id: row.id,
    ...agents.normalize(row.data),
    created_at: row.created_at,
    updated_at: row.updated_at,
    webhooks: { voiceUrl: `${base}/twilio/voice/${row.id}`, statusUrl: `${base}/twilio/status/${row.id}` },
  };
}

function callView(row, { full = false } = {}) {
  const d = row.data || {};
  const v = {
    id: row.id,
    agentId: row.agent_id,
    agentName: d.agentName,
    callSid: row.call_sid,
    direction: d.direction,
    simulate: d.simulate || null,
    from: d.from,
    to: d.to,
    contact: d.contact,
    status: d.status,
    twilioStatus: d.twilioStatus,
    startedAt: d.startedAt,
    endedAt: d.endedAt,
    durationSec: d.durationSec,
    endedReason: d.endedReason,
    outcome: d.analysis?.outcome || null,
    summary: d.analysis?.summary || '',
    live: live.isLive(d),
    created_at: row.created_at,
  };
  if (full) Object.assign(v, { transcript: d.transcript || [], captured: d.captured || {}, analysis: d.analysis || null, webhook: d.webhook || null, lastError: d.lastError || null, transferredTo: d.transferredTo || null, model: d.model, voice: d.voice });
  return v;
}

async function ownedAgent(req) {
  const a = await store.getAgent(req.params.id);
  if (!a || a.user_id !== req.user.id) throw httpError(404, 'Agent not found');
  return a;
}

// ---------------------------------------------------------------- app

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '256kb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('X-Frame-Options', 'DENY');
  next();
});

app.get('/api/health', (req, res) => {
  const cap = live.canAccept();
  res.status(cap.reason === 'draining' ? 503 : 200).json({ ok: cap.reason !== 'draining', store: store.kind, activeCalls: live.active.size, maxCalls: live.MAX_ACTIVE, accepting: cap.ok });
});

app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'index.html')));
app.get('/app', (req, res) => res.sendFile(path.join(PUBLIC, 'app.html')));
app.use(express.static(PUBLIC, { index: false, maxAge: 0 }));

// ---------- auth

app.post('/api/auth/signup', wrap(async (req, res) => {
  if (!ALLOW_SIGNUP) throw httpError(403, 'Sign-ups are closed');
  if (rateLimited(`signup|${req.ip}`, 10, 60 * 60 * 1000)) throw httpError(429, 'Too many attempts, try again later');
  const email = str(req.body?.email).toLowerCase();
  const password = String(req.body?.password || '');
  if (!validEmail(email)) throw httpError(400, 'Enter a valid email');
  if (password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
  if (await store.getUserByEmail(email)) throw httpError(409, 'An account with this email already exists');
  const user = await store.saveUser({ id: uid('usr_'), email, password_hash: await S.hashPassword(password), data: { name: clip(str(req.body?.name), 80) } });
  setSession(req, res, user.id);
  res.json({ user: userView(user) });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  if (rateLimited(`login|${req.ip}`, 20, 15 * 60 * 1000)) throw httpError(429, 'Too many attempts, try again later');
  const user = await store.getUserByEmail(str(req.body?.email).toLowerCase());
  if (!user || !(await S.verifyPassword(String(req.body?.password || ''), user.password_hash))) throw httpError(401, 'Wrong email or password');
  setSession(req, res, user.id);
  res.json({ user: userView(user) });
}));

app.post('/api/auth/logout', (req, res) => {
  res.set('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/auth/config', (req, res) => res.json({ allowSignup: ALLOW_SIGNUP }));

// Checks the key works and can use the voice model before saving it.
async function verifyOpenAIKey(key) {
  if (llm.isMock() && key.startsWith('sk-test')) return;
  let r;
  try {
    r = await fetch(`https://api.openai.com/v1/models/${encodeURIComponent(live.LIVE_MODEL())}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
  } catch {
    throw httpError(502, 'Could not reach OpenAI to verify the key. Try again.');
  }
  if (r.status === 401) throw httpError(400, 'OpenAI rejected this key');
  if (r.status === 404 || r.status === 403) throw httpError(400, `This key has no access to ${live.LIVE_MODEL()}. Enable it in your OpenAI project.`);
  if (!r.ok) throw httpError(400, `OpenAI returned HTTP ${r.status} while verifying the key`);
}

// ---------- authenticated API

const api = express.Router();
api.use(wrap(async (req, res, next) => {
  req.user = await userFromCookie(req.headers.cookie);
  if (!req.user) throw httpError(401, 'Login required');
  next();
}));
app.use('/api', api);

api.get('/me', (req, res) => {
  res.json({ user: userView(req.user), voices: agents.VOICES, roles: agents.roleList(), models: { live: live.LIVE_MODEL(), delegate: live.DELEGATE_MODEL() }, baseUrl: baseUrl(req) });
});

// settings

function settingsView(u) {
  const t = u.data?.twilio || {};
  const ownKey = S.decrypt(u.data?.openaiKeyEnc);
  return {
    twilio: { connected: !!tw.creds(u), accountSid: t.accountSid || '', friendlyName: t.friendlyName || '', tokenHint: t.tokenHint || '' },
    openai: { ownKey: !!ownKey, keyHint: S.hint(ownKey), platformKey: !!process.env.OPENAI_API_KEY },
  };
}

api.get('/settings', (req, res) => res.json(settingsView(req.user)));

api.put('/settings/twilio', wrap(async (req, res) => {
  const accountSid = str(req.body?.accountSid);
  const authToken = str(req.body?.authToken);
  if (!accountSid || !authToken) throw httpError(400, 'Account SID and Auth Token are required');
  const info = await tw.verify(accountSid, authToken);
  const u = req.user;
  u.data = { ...u.data, twilio: { accountSid, authTokenEnc: S.encrypt(authToken), tokenHint: S.hint(authToken), friendlyName: info.friendlyName } };
  res.json(settingsView(await store.saveUser(u)));
}));

api.delete('/settings/twilio', wrap(async (req, res) => {
  const u = req.user;
  u.data = { ...u.data, twilio: {} };
  res.json(settingsView(await store.saveUser(u)));
}));

api.put('/settings/openai', wrap(async (req, res) => {
  const key = str(req.body?.apiKey);
  if (key && !/^sk-/.test(key)) throw httpError(400, 'OpenAI keys start with "sk-"');
  if (key) await verifyOpenAIKey(key);
  const u = req.user;
  u.data = { ...u.data, openaiKeyEnc: key ? S.encrypt(key) : null };
  res.json(settingsView(await store.saveUser(u)));
}));

api.get('/twilio/numbers', wrap(async (req, res) => {
  try {
    res.json({ numbers: await tw.listNumbers(req.user) });
  } catch (err) {
    throw httpError(err.status || 502, err.message);
  }
}));

// agents

api.get('/agents', wrap(async (req, res) => {
  const list = await store.listAgents(req.user.id);
  const tested = new Set((await store.listCalls(req.user.id, { limit: 500 })).filter((c) => c.data?.direction === 'web').map((c) => c.agent_id));
  res.json({ agents: list.map((a) => ({ ...agentView(a, req), tested: tested.has(a.id) })) });
}));

api.post('/agents', wrap(async (req, res) => {
  const data = agents.normalize(req.body || {});
  data.phoneNumber = '';
  data.phoneNumberSid = '';
  const row = await store.saveAgent({ id: uid('agt_'), user_id: req.user.id, data });
  res.json({ agent: agentView(row, req) });
}));

api.post('/agents/draft', wrap(async (req, res) => {
  if (rateLimited(`draft|${req.user.id}`, 15, 60 * 60 * 1000)) throw httpError(429, 'Too many website imports, try again later');
  const website = str(req.body?.website);
  if (!website) throw httpError(400, 'Enter a website');
  try {
    const apiKey = live.openaiKeyFor(req.user);
    if (!apiKey && !llm.isMock()) throw httpError(400, 'Add your OpenAI API key under Credentials first');
    res.json(await agents.draftFromWebsite({ website, role: str(req.body?.role), customRole: clip(str(req.body?.customRole), 300), goalHint: clip(str(req.body?.goal), 500), apiKey }));
  } catch (err) {
    throw httpError(err.status || 422, `Could not build from that website: ${err.message}`);
  }
}));

api.get('/agents/:id', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  const n = agents.normalize(a.data);
  const ctx = { direction: 'inbound', from: '+15550000000' };
  res.json({ agent: agentView(a, req), preview: { opening: agents.opening(n, ctx), outboundOpening: agents.opening(n, { direction: 'outbound', contact: { name: 'Sam' } }), prompt: agents.voicePrompt(n, ctx), tools: agents.tools(n).map((t) => t.name || t.type) } });
}));

api.put('/agents/:id', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  // The phone number is managed through /number so Twilio stays in sync.
  const { phoneNumber, phoneNumberSid, ...patch } = req.body || {};
  a.data = agents.normalize({ ...a.data, ...patch });
  res.json({ agent: agentView(await store.saveAgent(a), req) });
}));

api.delete('/agents/:id', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  if (a.data.phoneNumberSid) await tw.detachNumber(req.user, a.data.phoneNumberSid, baseUrl(req), a.id).catch(() => {});
  await store.deleteAgent(a.id);
  res.json({ ok: true });
}));

api.put('/agents/:id/number', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  const base = baseUrl(req);
  if (!/^https:\/\//.test(base) && process.env.TWILIO_SKIP_SIGNATURE !== '1') throw httpError(400, 'Twilio needs a public https URL. Set PUBLIC_BASE_URL (on Railway: your app domain).');
  const sid = str(req.body?.numberSid);
  if (a.data.phoneNumberSid && a.data.phoneNumberSid !== sid) await tw.detachNumber(req.user, a.data.phoneNumberSid, base, a.id).catch(() => {});
  if (!sid) {
    a.data = { ...a.data, phoneNumber: '', phoneNumberSid: '' };
    return res.json({ agent: agentView(await store.saveAgent(a), req) });
  }
  let n;
  try {
    n = await tw.attachNumber(req.user, sid, base, a.id);
  } catch (err) {
    throw httpError(err.status && err.status < 500 ? 400 : 502, `Twilio: ${err.message}`);
  }
  // A number belongs to one agent: release it from this user's other agents.
  for (const other of await store.listAgents(req.user.id)) {
    if (other.id !== a.id && other.data.phoneNumberSid === sid) {
      other.data = { ...other.data, phoneNumber: '', phoneNumberSid: '' };
      await store.saveAgent(other);
    }
  }
  a.data = { ...a.data, phoneNumber: n.phoneNumber, phoneNumberSid: n.sid };
  res.json({ agent: agentView(await store.saveAgent(a), req) });
}));

api.post('/agents/:id/call', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  const data = agents.normalize(a.data);
  const errs = agents.validate(data);
  if (errs.length) throw httpError(400, errs.join('. '));
  if (!data.phoneNumber) throw httpError(400, 'Attach a Twilio phone number to this agent first');
  const to = str(req.body?.to).replace(/[\s()-]/g, '');
  if (!agents.E164.test(to)) throw httpError(400, 'Enter the number in international format, e.g. +14155550123');
  if (rateLimited(`call|${req.user.id}`, 60, 60 * 60 * 1000)) throw httpError(429, 'Too many outbound calls this hour');
  if (!live.canAccept().ok) throw httpError(503, 'The server is at capacity right now. Try again in a minute.');
  const base = baseUrl(req);
  const contact = { name: clip(str(req.body?.name), 80), notes: clip(str(req.body?.notes), 1000) };
  const call = await calls.createCall({ user: req.user, agent: a, direction: 'outbound', from: data.phoneNumber, to, contact });
  const twiml = tw.streamTwiml(`${wsBase(base)}/twilio/media`, { callId: call.id, token: S.makeToken('stream', call.id, STREAM_TTL) });
  try {
    const sid = await tw.placeCall(req.user, { from: data.phoneNumber, to, twiml, statusCallback: `${base}/twilio/status/${a.id}`, timeLimitSec: data.maxMinutes * 60 + 30 });
    const saved = await calls.patchCall(call.id, { call_sid: sid, status: 'dialing' });
    res.json({ call: callView(saved) });
  } catch (err) {
    await calls.patchCall(call.id, { status: 'failed', lastError: clip(err.message, 300) });
    throw httpError(400, `Twilio could not place the call: ${err.message}`);
  }
}));

api.post('/agents/:id/test-webhook', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  if (!a.data.webhookUrl) throw httpError(400, 'Save a webhook URL first');
  const sample = {
    id: 'call_test',
    data: {
      direction: 'inbound', from: '+15550001111', to: a.data.phoneNumber || '+15550002222', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationSec: 42, endedReason: 'agent_ended',
      captured: { name: 'Test Caller', phone: '+15550001111', reason: 'Testing the webhook' },
      analysis: { summary: 'This is a test delivery from Voice Agent Factory.', outcome: 'message_taken', sentiment: 'positive', followUp: '' },
      transcript: [{ role: 'agent', text: 'Hello, this is a test.', at: 0 }, { role: 'caller', text: 'Great, it works.', at: 1500 }],
    },
  };
  try {
    res.json(await calls.postWebhook(a.data.webhookUrl, { ...calls.webhookPayload(sample, a), test: true }));
  } catch (err) {
    throw httpError(400, `Webhook failed: ${err.message}`);
  }
}));

// calls

api.get('/calls', wrap(async (req, res) => {
  const list = await store.listCalls(req.user.id, { agentId: str(req.query.agentId) || undefined, limit: 200 });
  res.json({ calls: list.map((c) => callView(c)) });
}));

api.get('/calls/:id', wrap(async (req, res) => {
  const c = await store.getCall(req.params.id);
  if (!c || c.user_id !== req.user.id) throw httpError(404, 'Call not found');
  res.json({ call: callView(c, { full: true }) });
}));

api.post('/calls/:id/hangup', wrap(async (req, res) => {
  const c = await store.getCall(req.params.id);
  if (!c || c.user_id !== req.user.id) throw httpError(404, 'Call not found');
  if (c.call_sid) await tw.hangup(req.user, c.call_sid).catch((err) => console.warn('[hangup]', err.message));
  live.active.get(c.id)?.stop('hung_up_from_dashboard');
  res.json({ ok: true });
}));

// ---------- Twilio webhooks (signature-checked with the agent owner's auth token)

async function twilioContext(req) {
  const agent = await store.getAgent(req.params.agentId);
  const user = agent && (await store.getUser(agent.user_id));
  if (!agent || !user) return {};
  const ok = tw.validRequest(user, req, baseUrl(req) + req.originalUrl);
  return ok ? { agent, user } : { invalid: true };
}

app.post('/twilio/voice/:agentId', wrap(async (req, res) => {
  const { agent, user, invalid } = await twilioContext(req);
  res.type('text/xml');
  if (invalid) return res.status(403).send(tw.sayTwiml('Request could not be verified.'));
  if (!agent) return res.send(tw.sayTwiml('Sorry, this number is not configured.'));
  if (!live.openaiKeyFor(user)) return res.send(tw.sayTwiml('Sorry, the assistant is not available right now.'));
  if (!live.canAccept().ok) return res.send(tw.sayTwiml('Sorry, all of our lines are busy right now. Please call back in a few minutes.'));
  const call = await calls.createCall({ user, agent, direction: 'inbound', from: str(req.body.From), to: str(req.body.To), callSid: str(req.body.CallSid) });
  res.send(tw.streamTwiml(`${wsBase(baseUrl(req))}/twilio/media`, { callId: call.id, token: S.makeToken('stream', call.id, STREAM_TTL) }));
}));

const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

app.post('/twilio/status/:agentId', wrap(async (req, res) => {
  const { agent, invalid } = await twilioContext(req);
  if (invalid || !agent) return res.status(invalid ? 403 : 404).end();
  const call = await store.getCallBySid(str(req.body.CallSid));
  if (call && call.agent_id === agent.id) {
    const status = str(req.body.CallStatus);
    const patch = { twilioStatus: status };
    if (req.body.CallDuration) patch.billedDurationSec = Number(req.body.CallDuration);
    if (req.body.AnsweredBy) patch.answeredBy = str(req.body.AnsweredBy);
    // Calls that never reached the agent (busy, no answer...) end here.
    if (FINAL.has(status) && !call.data.startedAt) Object.assign(patch, { status, endedReason: status, endedAt: new Date().toISOString() });
    else if (status === 'ringing' && !call.data.startedAt) patch.status = 'ringing';
    await calls.patchCall(call.id, patch);
    if (FINAL.has(status) && !call.data.startedAt) calls.finalize(call.id);
  }
  res.status(204).end();
}));

// ---------- errors

app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error('[error]', req.method, req.originalUrl, err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong' : err.message });
});

// ---------------------------------------------------------------- WebSockets

const server = http.createServer(app);
const twilioWss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
const testWss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });

server.on('upgrade', async (req, socket, head) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  if (pathname === '/twilio/media') return twilioWss.handleUpgrade(req, socket, head, (ws) => onTwilioStream(ws));
  if (pathname === '/ws/test') {
    if (!live.canAccept().ok) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return socket.destroy();
    }
    try {
      const origin = req.headers.origin;
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      if (!origin || new URL(origin).host !== host) throw new Error('bad origin');
      const user = await userFromCookie(req.headers.cookie);
      const agent = user && (await store.getAgent(searchParams.get('agent') || ''));
      if (!agent || agent.user_id !== user.id) throw new Error('forbidden');
      const sim = {
        mode: searchParams.get('mode') === 'outbound' ? 'outbound' : 'inbound',
        name: clip(str(searchParams.get('name')), 80),
        notes: clip(str(searchParams.get('notes')), 1000),
        number: clip(str(searchParams.get('number')).replace(/[^+\d]/g, ''), 20),
        // HD browser audio by default; hd=0 simulates the 8 kHz phone line exactly.
        hd: searchParams.get('hd') !== '0',
      };
      return testWss.handleUpgrade(req, socket, head, (ws) => onTestCall(ws, user, agent, sim));
    } catch {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
  }
  socket.destroy();
});

// Twilio Media Streams: connected -> start (customParameters carry callId + signed token) -> media... -> stop
function onTwilioStream(ws) {
  let bridge = null;
  let streamSid = null;
  const sendTw = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));

  ws.on('message', async (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.event === 'media') {
      if (bridge && (!m.media.track || m.media.track === 'inbound')) bridge.pushAudio(m.media.payload);
      return;
    }
    if (m.event === 'start') {
      streamSid = m.start?.streamSid;
      const p = m.start?.customParameters || {};
      if (!S.checkToken('stream', p.callId, p.token)) {
        console.warn('[twilio] media stream with an invalid token, closing');
        return ws.close();
      }
      const call = await store.getCall(p.callId);
      const agent = call && (await store.getAgent(call.agent_id));
      const user = agent && (await store.getUser(agent.user_id));
      if (!call || !agent || !user) return ws.close();
      const callSid = m.start?.callSid || call.call_sid;
      if (callSid && callSid !== call.call_sid) await calls.patchCall(call.id, { call_sid: callSid });
      bridge = live.startBridge({
        call,
        agent,
        user,
        transport: {
          kind: 'twilio',
          sendAudio: (payload) => sendTw({ event: 'media', streamSid, media: { payload } }),
          clear: () => sendTw({ event: 'clear', streamSid }),
          hangup: () => tw.hangup(user, callSid),
          transfer: (number) => tw.transfer(user, callSid, number, agent.data.phoneNumber),
          fail: () => tw.client(user).calls(callSid).update({ twiml: tw.sayTwiml('Sorry, the assistant is unavailable right now. Please try again later.') }).catch(() => {}),
        },
      });
      return;
    }
    if (m.event === 'stop') bridge?.stop('caller_hung_up');
  });
  ws.on('close', () => bridge?.stop('caller_hung_up'));
  ws.on('error', () => bridge?.stop('stream_error'));
}

// Browser test call: same bridge, the browser speaks mu-law over a small JSON protocol.
async function onTestCall(ws, user, agent, sim) {
  const send = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  // Simulated phone call in the browser: same bridge, prompts and tools as a real Twilio call.
  const own = agent.data.phoneNumber || '+15550100000';
  const other = sim.number || '+15550123456';
  const call = await calls.createCall({
    user,
    agent,
    direction: 'web',
    simulate: sim.mode,
    from: sim.mode === 'outbound' ? own : other,
    to: sim.mode === 'outbound' ? other : own,
    contact: sim.mode === 'outbound' ? { name: sim.name, notes: sim.notes } : null,
  });
  send({ event: 'call', callId: call.id });
  const bridge = live.startBridge({
    call,
    agent,
    user,
    transport: {
      kind: 'web',
      format: sim.hd ? live.HD_PCM : live.PCMU,
      onFormat: (format) => send({ event: 'format', format }),
      sendAudio: (payload) => send({ event: 'media', payload }),
      clear: () => send({ event: 'clear' }),
      hangup: async (reason) => {
        send({ event: 'hangup', reason });
        setTimeout(() => ws.close(), 300);
      },
      transfer: async (number) => {
        send({ event: 'hangup', reason: `transferred to ${number} (not dialled in test mode)` });
        setTimeout(() => ws.close(), 300);
      },
      onTranscript: (role, text, index) => send({ event: 'transcript', role, text, index }),
      onTool: (name, args) => send({ event: 'tool', name, args }),
      onStatus: (status) => send({ event: 'status', status }),
      fail: (message) => {
        send({ event: 'error', message });
        setTimeout(() => ws.close(), 300);
      },
    },
  });
  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.event === 'media' && typeof m.payload === 'string') bridge.pushAudio(m.payload);
    else if (m.event === 'stop') bridge.stop('caller_hung_up');
  });
  ws.on('close', () => bridge.stop('caller_hung_up'));
}

// ---------------------------------------------------------------- boot

async function main() {
  await store.init();
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, '0.0.0.0', () => console.log(`[server] listening on :${port} (store: ${store.kind})`));
  // Graceful shutdown (deploys): stop taking new calls, let live calls finish within the drain window that
  // Railway allows (RAILWAY_DEPLOYMENT_DRAINING_SECONDS / drainingSeconds), then end any stragglers.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Matches the RAILWAY_DEPLOYMENT_DRAINING_SECONDS service variable (900) set on Railway.
    const windowSec = Number(process.env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS || process.env.DRAIN_SECONDS || 900);
    const waitMs = Math.max(0, windowSec - 5) * 1000;
    console.log(`[server] ${signal}: draining ${live.active.size} live call(s) for up to ${waitMs / 1000}s`);
    const left = await live.drain(signal === 'SIGINT' ? 0 : waitMs);
    for (const b of live.active.values()) b.stop('server_shutdown');
    if (left) console.log(`[server] ended ${left} call(s) still live at shutdown`);
    server.close();
    await new Promise((r) => setTimeout(r, 1500)); // let final saves and summaries start
    await store.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) main();

module.exports = { app, server, main };
