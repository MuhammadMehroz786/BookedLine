'use strict';
// Voice Agent Factory server: accounts, agent builder API, Twilio webhooks, and two WebSocket
// endpoints on the same port: /twilio/media (Twilio Media Streams) and /ws/test (browser test calls).

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const pages = require('./pages');
const store = require('./store');
const S = require('./secrets');
const agents = require('./agents');
const calls = require('./calls');
const tw = require('./twilio');
const live = require('./live');
const forms = require('./forms');
const ghl = require('./ghl');
const llm = require('./llm');
const accounts = require('./accounts');
const brand = require('./brand');
const onboarding = require('./onboarding');
const sms = require('./sms');
const product = require('./product-routes');
const demo = require('./demo');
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
  return {
    id: u.id,
    email: u.email,
    name: u.data?.name || '',
    role: accounts.roleOf(u),
    accountKind: u.data?.accountKind || (accounts.isAgency(u) ? 'agency' : 'shop'),
    agencyId: u.data?.agencyId || null,
  };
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
    emergency: !!d.emergency,
    language: d.language || null,
    live: live.isLive(d),
    spam: !!(d.spam || d.blocked),
    blocked: d.blocked || null,
    voicemail: !!d.voicemail,
    hasRecording: !!d.recordingSid,
    transferMissed: !!d.transferMissed,
    created_at: row.created_at,
  };
  if (full) Object.assign(v, { transcript: d.transcript || [], captured: d.captured || {}, analysis: d.analysis || null, webhook: d.webhook || null, lastError: d.lastError || null, transferredTo: d.transferredTo || null, transferWhisper: d.transferWhisper || '', recordingDurationSec: d.recordingDurationSec || null, emergency: !!d.emergency, emergencyMatch: d.emergencyMatch || null, language: d.language || null, model: d.model, voice: d.voice });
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

app.get('/api/demo', (req, res) => {
  res.set('Cache-Control', 'no-store').json(demo.status());
});

app.get('/api/health', (req, res) => {
  const cap = live.canAccept();
  res.status(cap.reason === 'draining' ? 503 : 200).json({ ok: cap.reason !== 'draining', store: store.kind, activeCalls: live.active.size, maxCalls: live.MAX_ACTIVE, accepting: cap.ok });
});

// Marketing pages. On an agency's own domain the platform site is hidden: '/' is their login.
for (const [route, name] of Object.entries(pages.ROUTES)) {
  app.get(route, wrap(async (req, res) => {
    const agency = await store.findAgencyByDomain(accounts.normalizeDomain(req.hostname));
    if (agency) return route === '/' ? res.sendFile(path.join(PUBLIC, 'login.html')) : res.redirect('/');
    res.type('html').send(pages.render(name));
  }));
}
app.get('/login', (req, res) => res.sendFile(path.join(PUBLIC, 'login.html')));
app.get('/app', (req, res) => res.sendFile(path.join(PUBLIC, 'app.html')));
// Public lead form. Embeddable on the customer's own site (iframe), so framing is allowed here only.
app.get('/f/:id', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.set('Content-Security-Policy', 'frame-ancestors *');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC, 'form.html'));
});
app.use(express.static(PUBLIC, { index: false, maxAge: 0 }));

// ---------- public form API (no login)

async function formCompany(row) {
  const f = forms.normalize(row.data);
  const agent = f.call.agentId ? await store.getAgent(f.call.agentId) : null;
  if (agent && agent.user_id === row.user_id && agent.data.company) return agent.data.company;
  const owner = await store.getUser(row.user_id);
  return owner?.data?.name || '';
}

app.get('/api/public/brand', wrap(async (req, res) => {
  const host = accounts.normalizeDomain(str(req.query.host) || req.hostname);
  const agency = host ? await store.findAgencyByDomain(host) : null;
  const view = agency ? brand.fromAgency(agency) : brand.platform();
  res.set('Cache-Control', 'no-store');
  res.json({ brand: brand.publicBrand(view) });
}));

app.get('/api/public/forms/:id', wrap(async (req, res) => {
  const row = await store.getForm(req.params.id);
  if (!row || !forms.normalize(row.data).active) return res.status(404).json({ error: 'This form is not available' });
  const owner = await store.getUser(row.user_id);
  const agency = owner ? await accounts.agencyFor(owner) : null;
  const view = agency ? brand.fromAgency(agency) : brand.platform();
  res.set('Cache-Control', 'no-store');
  res.json({ ...forms.publicView(row, await formCompany(row)), brand: brand.publicBrand(view) });
}));

app.post('/api/public/forms/:id/submit', wrap(async (req, res) => {
  const row = await store.getForm(req.params.id);
  if (!row) return res.status(404).json({ error: 'This form is not available' });
  // Honeypot: bots fill the hidden "website" field. Pretend success, store nothing.
  if (str(req.body?.website)) return res.json({ ok: true });
  if (rateLimited(`form|${req.ip}`, 10, 10 * 60 * 1000)) throw httpError(429, 'Too many submissions. Please try again in a few minutes.');
  await forms.submit(row, req.body, { ip: req.ip, userAgent: req.get('user-agent') || '', company: await formCompany(row) });
  res.json({ ok: true, thankYou: forms.normalize(row.data).thankYou });
}));

// ---------- auth

app.post('/api/auth/signup', wrap(async (req, res) => {
  if (!ALLOW_SIGNUP) throw httpError(403, 'Sign-ups are closed');
  if (rateLimited(`signup|${req.ip}`, 10, 60 * 60 * 1000)) throw httpError(429, 'Too many attempts, try again later');
  const email = str(req.body?.email).toLowerCase();
  const password = String(req.body?.password || '');
  if (!validEmail(email)) throw httpError(400, 'Enter a valid email');
  if (password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
  if (await store.getUserByEmail(email)) throw httpError(409, 'An account with this email already exists');
  const kind = req.body?.accountType === 'agency' ? 'agency' : 'shop';
  const name = clip(str(req.body?.name), 80);
  const data = { name, role: kind === 'agency' ? 'agency_admin' : 'shop_user', accountKind: kind };
  if (kind === 'agency') {
    data.onboarding = { complete: true, step: 'done' };
    data.brand = { name: name || 'Agency', logoUrl: '', primary: '#dc790a', accent: '#f0a04b', domain: '', hidePlatform: true };
  } else {
    data.onboarding = onboarding.normalize({ businessName: name, step: 'business', complete: false });
    const hostAgency = await store.findAgencyByDomain(accounts.normalizeDomain(req.hostname));
    if (hostAgency) data.agencyId = hostAgency.id;
  }
  const user = await store.saveUser({ id: uid('usr_'), email, password_hash: await S.hashPassword(password), data });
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
  const actor = await userFromCookie(req.headers.cookie);
  if (!actor) throw httpError(401, 'Login required');
  req.actor = actor;
  req.user = actor;
  req.actingAsShop = false;
  if (accounts.isAgency(actor) && actor.data?.activeShopId) {
    const shop = await store.getUser(actor.data.activeShopId);
    if (shop && shop.data?.agencyId === actor.id && accounts.roleOf(shop) === 'shop_user') {
      req.user = shop;
      req.actingAsShop = true;
    }
  }
  next();
}));
app.use('/api', api);

api.get('/me', wrap(async (req, res) => {
  const agency = req.actingAsShop ? req.actor : await accounts.agencyFor(req.user);
  const view = brand.forViewer({ user: req.user, agency, actingAsShop: !!req.actingAsShop });
  const ob = req.user.data?.onboarding || (accounts.isAgency(req.user) ? { complete: true, step: 'done' } : {});
  res.json({
    user: userView(req.user),
    actor: req.actingAsShop ? userView(req.actor) : null,
    actingAsShop: !!req.actingAsShop,
    brand: brand.publicBrand(view),
    onboarding: onboarding.normalize(ob),
    voices: agents.VOICES,
    roles: agents.roleList(),
    models: { live: live.LIVE_MODEL(), delegate: live.DELEGATE_MODEL() },
    baseUrl: baseUrl(req),
  });
}));

// settings

function settingsView(u, agency) {
  const t = u.data?.twilio || {};
  const ownKey = S.decrypt(u.data?.openaiKeyEnc);
  const agencyKey = !!(agency && S.decrypt(agency.data?.openaiKeyEnc));
  const agencyTwilio = !!(agency && tw.creds(agency));
  const j = u.data?.jobber || {};
  return {
    twilio: { connected: !!tw.creds(u), accountSid: t.accountSid || '', friendlyName: t.friendlyName || '', tokenHint: t.tokenHint || '', platform: agencyTwilio && !tw.creds(u) },
    openai: { ownKey: !!ownKey, keyHint: S.hint(ownKey), platformKey: !!process.env.OPENAI_API_KEY || agencyKey, agencyKey, trial: demo.enabled() },
    ghl: { connected: !!ghl.creds(u), locationId: u.data?.ghl?.locationId || '', tokenHint: u.data?.ghl?.tokenHint || '' },
    jobber: { connected: !!(j.accessTokenEnc || j.refreshTokenEnc), configured: !!(process.env.JOBBER_CLIENT_ID && process.env.JOBBER_CLIENT_SECRET), accountName: j.accountName || '' },
  };
}

api.put('/settings/ghl', wrap(async (req, res) => {
  const token = str(req.body?.token);
  const locationId = str(req.body?.locationId);
  if (!token || !locationId) throw httpError(400, 'Private Integration token and Location ID are required');
  await ghl.verify(token, locationId);
  const u = req.user;
  u.data = { ...u.data, ghl: { tokenEnc: S.encrypt(token), tokenHint: S.hint(token), locationId } };
  res.json(settingsView(await store.saveUser(u)));
}));

api.delete('/settings/ghl', wrap(async (req, res) => {
  const u = req.user;
  u.data = { ...u.data, ghl: {} };
  res.json(settingsView(await store.saveUser(u)));
}));

api.get('/settings', wrap(async (req, res) => {
  const agency = await accounts.agencyFor(req.user);
  res.json(settingsView(req.user, agency));
}));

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
    res.json({ numbers: await tw.listNumbers(await accounts.withPlatformKeys(req.user)) });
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
    const apiKey = live.openaiKeyFor(await accounts.withPlatformKeys(req.user)) || (llm.isMock() ? '' : demo.chargeKey('draft'));
    if (!apiKey && !llm.isMock()) throw httpError(400, 'The free trial is used up. Add your OpenAI API key under Credentials first');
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
  if (a.data.phoneNumberSid) await tw.detachNumber(await accounts.withPlatformKeys(req.user), a.data.phoneNumberSid, baseUrl(req), a.id).catch(() => {});
  await store.deleteAgent(a.id);
  res.json({ ok: true });
}));

api.put('/agents/:id/number', wrap(async (req, res) => {
  const a = await ownedAgent(req);
  const base = baseUrl(req);
  if (!/^https:\/\//.test(base) && process.env.TWILIO_SKIP_SIGNATURE !== '1') throw httpError(400, 'Twilio needs a public https URL. Set PUBLIC_BASE_URL (on Railway: your app domain).');
  const sid = str(req.body?.numberSid);
  const platformUser = await accounts.withPlatformKeys(req.user);
  if (a.data.phoneNumberSid && a.data.phoneNumberSid !== sid) await tw.detachNumber(platformUser, a.data.phoneNumberSid, base, a.id).catch(() => {});
  if (!sid) {
    a.data = { ...a.data, phoneNumber: '', phoneNumberSid: '' };
    return res.json({ agent: agentView(await store.saveAgent(a), req) });
  }
  let n;
  try {
    n = await tw.attachNumber(platformUser, sid, base, a.id);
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
    const sid = await tw.placeCall(await accounts.withPlatformKeys(req.user), { from: data.phoneNumber, to, twiml, statusCallback: `${base}/twilio/status/${a.id}`, timeLimitSec: data.maxMinutes * 60 + 30, amdCallback: `${base}/twilio/amd/${a.id}` });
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

// forms (lead capture) + CRM

async function ownedForm(req) {
  const f = await store.getForm(req.params.id);
  if (!f || f.user_id !== req.user.id) throw httpError(404, 'Form not found');
  return f;
}

async function formView(row, req, counts) {
  const f = forms.normalize(row.data);
  const agent = f.call.agentId ? await store.getAgent(f.call.agentId) : null;
  const mine = agent && agent.user_id === row.user_id ? agent : null;
  return {
    id: row.id,
    ...f,
    shareUrl: `${baseUrl(req)}/f/${row.id}`,
    problems: forms.problems(f, mine),
    leads: counts?.[row.id] || 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

api.get('/forms', wrap(async (req, res) => {
  const [list, subs] = await Promise.all([store.listForms(req.user.id), store.listSubmissions(req.user.id, { limit: 5000 })]);
  const counts = {};
  for (const s of subs) counts[s.form_id] = (counts[s.form_id] || 0) + 1;
  res.json({ forms: await Promise.all(list.filter((f) => forms.normalize(f.data).kind !== 'campaign').map((f) => formView(f, req, counts))) });
}));

// ---------- outbound campaigns (a campaign is a form with kind "campaign" and an imported contact list)

async function campaignView(row, subs) {
  const f = forms.normalize(row.data);
  const mine = subs.filter((x) => x.form_id === row.id);
  const by = (st) => mine.filter((x) => x.data?.callStatus === st).length;
  return {
    id: row.id,
    name: f.name,
    agentId: f.call.agentId,
    opening: f.call.opening,
    pitch: f.call.pitch,
    questions: f.call.questions.map((q) => q.question),
    closing: f.call.closing,
    campaign: f.campaign,
    inWindow: forms.inCallingWindow(f.campaign),
    counts: {
      total: mine.length,
      queued: by('scheduled'),
      calling: by('calling'),
      talked: by('completed'),
      noAnswer: by('no_answer'),
      failed: by('failed'),
      booked: mine.filter((x) => x.data?.callOutcome === 'appointment').length,
      doNotCall: mine.filter((x) => x.data?.doNotCall || x.data?.callStatus === 'do_not_call').length,
    },
    created_at: row.created_at,
  };
}

async function ownedCampaign(req) {
  const row = await ownedForm(req);
  if (forms.normalize(row.data).kind !== 'campaign') throw httpError(404, 'Campaign not found');
  return row;
}

api.get('/campaigns', wrap(async (req, res) => {
  const [list, subs] = await Promise.all([store.listForms(req.user.id), store.listSubmissions(req.user.id, { limit: 5000 })]);
  const camps = list.filter((f) => forms.normalize(f.data).kind === 'campaign');
  res.json({
    campaigns: await Promise.all(camps.map((c) => campaignView(c, subs))),
    templates: Object.entries(forms.CAMPAIGN_TEMPLATES).map(([id, t]) => ({ id, label: t.label })),
  });
}));

api.post('/campaigns', wrap(async (req, res) => {
  const t = forms.CAMPAIGN_TEMPLATES[str(req.body?.template)] || forms.CAMPAIGN_TEMPLATES.tuneup;
  const id = forms.CAMPAIGN_TEMPLATES[str(req.body?.template)] ? str(req.body.template) : 'tuneup';
  const agentsList = await store.listAgents(req.user.id);
  const agent = agentsList.find((a) => a.id === str(req.body?.agentId)) || agentsList[0];
  if (!agent) throw httpError(400, 'Set up your receptionist first');
  const data = forms.normalize({
    kind: 'campaign',
    name: clip(str(req.body?.name), 80) || t.name,
    active: false, // never served as a public form
    fields: [],
    ghl: { enabled: false },
    call: { enabled: true, agentId: agent.id, delayMinutes: 0, opening: t.opening, pitch: t.pitch, questions: t.questions, closing: t.closing },
    campaign: { template: id, reason: t.reason, timezone: str(req.body?.timezone) || undefined },
  });
  const row = await store.saveForm({ id: uid('frm_'), user_id: req.user.id, data });
  res.json({ campaign: await campaignView(row, []) });
}));

api.put('/campaigns/:id', wrap(async (req, res) => {
  const row = await ownedCampaign(req);
  const b = req.body || {};
  const call = { ...(row.data.call || {}) };
  for (const k of ['opening', 'pitch', 'closing', 'agentId']) if (b[k] !== undefined) call[k] = b[k];
  if (b.questions !== undefined) call.questions = Array.isArray(b.questions) ? b.questions : String(b.questions).split('\n');
  if (call.agentId) {
    const a = await store.getAgent(call.agentId);
    if (!a || a.user_id !== req.user.id) throw httpError(400, 'Choose one of your receptionists');
  }
  row.data = forms.normalize({ ...row.data, name: b.name ?? row.data.name, call, campaign: { ...(row.data.campaign || {}), ...(b.campaign || {}) } });
  const saved = await store.saveForm(row);
  res.json({ campaign: await campaignView(saved, await store.listSubmissions(req.user.id, { formId: saved.id, limit: 5000 })) });
}));

api.post('/campaigns/:id/contacts', wrap(async (req, res) => {
  const row = await ownedCampaign(req);
  const agent = await store.getAgent(forms.normalize(row.data).call.agentId);
  const blocked = agent ? agents.phoneList(agent.data.blockedNumbers, 500) : [];
  try {
    const out = await forms.importContacts(row, str(req.body?.text), { consent: req.body?.consent === true, blocked });
    res.json(out);
  } catch (err) {
    throw httpError(err.status || 400, err.message);
  }
}));

api.delete('/campaigns/:id', wrap(async (req, res) => {
  const row = await ownedCampaign(req);
  // Stop anything still queued, then remove the campaign.
  for (const sub of await store.listSubmissions(req.user.id, { formId: row.id, limit: 5000 })) {
    if (sub.data?.callStatus === 'scheduled') await store.patchSubmissionData(sub.id, { callStatus: 'off' });
  }
  await store.deleteForm(row.id);
  res.json({ ok: true });
}));

api.post('/forms', wrap(async (req, res) => {
  const firstAgent = (await store.listAgents(req.user.id))[0];
  const data = forms.normalize({ name: str(req.body?.name) || 'New form', call: { ...forms.DEFAULTS.call, agentId: firstAgent?.id || '' } });
  const row = await store.saveForm({ id: uid('frm_'), user_id: req.user.id, data });
  res.json({ form: await formView(row, req) });
}));

api.get('/forms/:id', wrap(async (req, res) => {
  const row = await ownedForm(req);
  const leads = (await store.listSubmissions(req.user.id, { formId: row.id, limit: 5000 })).length;
  res.json({ form: await formView(row, req, { [row.id]: leads }) });
}));

api.put('/forms/:id', wrap(async (req, res) => {
  const row = await ownedForm(req);
  const data = forms.normalize({ ...row.data, ...req.body, call: { ...(row.data.call || {}), ...(req.body?.call || {}) }, ghl: { ...(row.data.ghl || {}), ...(req.body?.ghl || {}) } });
  if (data.call.agentId) {
    const a = await store.getAgent(data.call.agentId);
    if (!a || a.user_id !== req.user.id) throw httpError(400, 'Choose one of your agents for follow-up calls');
  }
  row.data = data;
  res.json({ form: await formView(await store.saveForm(row), req) });
}));

api.delete('/forms/:id', wrap(async (req, res) => {
  const row = await ownedForm(req);
  await store.deleteForm(row.id);
  res.json({ ok: true });
}));

function leadView(s, { full = false } = {}) {
  const d = s.data || {};
  const v = {
    id: s.id,
    formId: s.form_id,
    formName: d.formName,
    contact: d.contact || {},
    callStatus: d.callStatus,
    callAt: d.callAt,
    callAttempts: d.callAttempts || 0,
    callError: d.callError || null,
    callSummary: d.callSummary || '',
    callOutcome: d.callOutcome || null,
    callId: d.callId || null,
    callDurationSec: d.callDurationSec || 0,
    ghl: d.ghl || {},
    created_at: s.created_at,
  };
  if (full) {
    Object.assign(v, {
      answers: (d.fields || []).filter((f) => d.answers?.[f.id] !== undefined).map((f) => ({ label: f.label, value: d.answers[f.id] })),
      callAnswers: d.callAnswers || [],
      consent: d.consent || null,
      callEndedReason: d.callEndedReason || null,
      callFinishedAt: d.callFinishedAt || null,
    });
  }
  return v;
}

async function ownedLead(req) {
  const s = await store.getSubmission(req.params.id);
  if (!s || s.user_id !== req.user.id) throw httpError(404, 'Lead not found');
  return s;
}

api.get('/leads', wrap(async (req, res) => {
  const list = await store.listSubmissions(req.user.id, { formId: str(req.query.formId) || undefined, limit: 500 });
  res.json({ leads: list.map((s) => leadView(s)) });
}));

api.get('/leads/:id', wrap(async (req, res) => res.json({ lead: leadView(await ownedLead(req), { full: true }) })));

api.post('/leads/:id/call', wrap(async (req, res) => {
  const s = await ownedLead(req);
  if (['calling', 'dialing'].includes(s.data.callStatus)) throw httpError(409, 'A call to this lead is already in progress');
  if (!s.data.contact?.phone) throw httpError(400, 'This lead has no valid phone number');
  if (!s.data.consent?.given) throw httpError(400, 'This lead did not consent to calls');
  if (rateLimited(`call|${req.user.id}`, 60, 60 * 60 * 1000)) throw httpError(429, 'Too many calls this hour');
  res.json({ lead: leadView(await forms.scheduleNow(s), { full: true }) });
}));

api.post('/leads/:id/ghl', wrap(async (req, res) => {
  const s = await ownedLead(req);
  if (!ghl.creds(req.user)) throw httpError(400, 'Connect GoHighLevel under Credentials first');
  res.json({ lead: leadView(await forms.syncToGhl(s.id), { full: true }) });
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
  if (c.call_sid) await tw.hangup(await accounts.withPlatformKeys(req.user), c.call_sid).catch((err) => console.warn('[hangup]', err.message));
  live.active.get(c.id)?.stop('hung_up_from_dashboard');
  res.json({ ok: true });
}));

api.get('/calls/:id/recording', wrap(async (req, res) => {
  const c = await store.getCall(req.params.id);
  if (!c || c.user_id !== req.user.id || !c.data.recordingSid) throw httpError(404, 'Recording not found');
  const r = await tw.fetchRecording(await accounts.withPlatformKeys(req.user), c.data.recordingSid).catch((err) => {
    throw httpError(502, err.message);
  });
  res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=3600' });
  res.send(Buffer.from(await r.arrayBuffer()));
}));

// "Block this number": future calls from it are rejected before the AI answers.
api.post('/calls/:id/block', wrap(async (req, res) => {
  const c = await store.getCall(req.params.id);
  if (!c || c.user_id !== req.user.id) throw httpError(404, 'Call not found');
  const number = str(c.data.from).replace(/[\s().-]/g, '');
  if (!agents.E164.test(number)) throw httpError(400, 'This call has no number to block');
  const a = await store.getAgent(c.agent_id);
  if (!a) throw httpError(404, 'Agent not found');
  const list = agents.phoneList(a.data.blockedNumbers, 500);
  if (!list.includes(number)) list.push(number);
  a.data = agents.normalize({ ...a.data, blockedNumbers: list.join('\n') });
  await store.saveAgent(a);
  await calls.patchCall(c.id, { spam: true });
  res.json({ ok: true, blocked: number });
}));

// ---------- Twilio webhooks (signature-checked with the agent owner's auth token)

function spamReason(agentData, from, stirVerstat) {
  const a = agents.normalize(agentData);
  const anonymous = !from || /^(anonymous|restricted|unknown|private|\+?266696687)$/i.test(from) || !/\d{7}/.test(from);
  if (anonymous && a.blockAnonymous) return 'anonymous';
  const num = from.replace(/[\s().-]/g, '');
  if (num && agents.phoneList(a.blockedNumbers, 500).includes(num)) return 'blocked_number';
  return null;
}

async function twilioContext(req) {
  const agent = await store.getAgent(req.params.agentId);
  const owner = agent && (await store.getUser(agent.user_id));
  if (!agent || !owner) return {};
  const user = await accounts.withPlatformKeys(owner);
  const ok = tw.validRequest(user, req, baseUrl(req) + req.originalUrl);
  return ok ? { agent, user, owner } : { invalid: true };
}

app.post('/twilio/voice/:agentId', wrap(async (req, res) => {
  const { agent, user, owner, invalid } = await twilioContext(req);
  res.type('text/xml');
  if (invalid) return res.status(403).send(tw.sayTwiml('Request could not be verified.'));
  if (!agent) return res.send(tw.sayTwiml('Sorry, this number is not configured.'));
  // Spam filter: blocked numbers and (optionally) hidden caller ID are rejected before the AI picks up,
  // so they cost no AI minutes, never page the owner and never get a missed-call text.
  const from = str(req.body.From);
  const blocked = spamReason(agent.data, from, str(req.body.StirVerstat));
  if (blocked) {
    const row = await calls.createCall({ user: owner || user, agent, direction: 'inbound', from, to: str(req.body.To), callSid: str(req.body.CallSid) });
    await calls.patchCall(row.id, { status: 'blocked', blocked: blocked, spam: true, endedReason: 'blocked', endedAt: new Date().toISOString() });
    return res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>');
  }
  if (!live.openaiKeyFor(user)) return res.send(tw.sayTwiml('Sorry, the assistant is not available right now.'));
  if (!live.canAccept().ok) return res.send(tw.sayTwiml('Sorry, all of our lines are busy right now. Please call back in a few minutes.'));
  const call = await calls.createCall({ user: owner || user, agent, direction: 'inbound', from: str(req.body.From), to: str(req.body.To), callSid: str(req.body.CallSid) });
  res.send(tw.streamTwiml(`${wsBase(baseUrl(req))}/twilio/media`, { callId: call.id, token: S.makeToken('stream', call.id, STREAM_TTL) }));
}));

const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

app.post('/twilio/status/:agentId', wrap(async (req, res) => {
  const { agent, owner, invalid } = await twilioContext(req);
  if (invalid || !agent) return res.status(invalid ? 403 : 404).end();
  const call = await store.getCallBySid(str(req.body.CallSid));
  if (call && call.agent_id === agent.id) {
    const status = str(req.body.CallStatus);
    const patch = { twilioStatus: status };
    if (req.body.CallDuration) patch.billedDurationSec = Number(req.body.CallDuration);
    if (req.body.AnsweredBy) patch.answeredBy = str(req.body.AnsweredBy);
    // Calls that never reached the agent (busy, no answer...) end here.
    if (call.data.blocked) {
      // Rejected by the spam filter: keep it marked as blocked.
    } else if (FINAL.has(status) && !call.data.startedAt) Object.assign(patch, { status, endedReason: status, endedAt: new Date().toISOString() });
    else if (status === 'ringing' && !call.data.startedAt) patch.status = 'ringing';
    await calls.patchCall(call.id, patch);
    if (FINAL.has(status) && !call.data.startedAt && !call.data.blocked) calls.finalize(call.id);
    sms.onCallStatus({ call, status, user: owner, agent }).catch((err) => console.warn('[sms]', err.message));
  }
  res.status(204).end();
}));

// Played to the person picking up a transfer, before the caller is connected.
app.post('/twilio/whisper/:agentId', wrap(async (req, res) => {
  const { agent, invalid } = await twilioContext(req);
  res.type('text/xml');
  const call = agent && !invalid ? await store.getCall(str(req.query.call)) : null;
  if (!call || call.agent_id !== agent.id) return res.send('<Response></Response>');
  const text = call.data.transferWhisper || `Call for ${agent.data.company || 'the shop'}. Connecting you now.`;
  res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>${tw.xmlEscape(text)}</Say></Response>`);
}));

// A transfer leg ended: done if it was answered, otherwise try the next backup number.
app.post('/twilio/dial/:agentId', wrap(async (req, res) => {
  const { agent, owner, user, invalid } = await twilioContext(req);
  res.type('text/xml');
  if (invalid || !agent) return res.status(invalid ? 403 : 404).send('<Response></Response>');
  const call = await store.getCall(str(req.query.call));
  if (!call || call.agent_id !== agent.id) return res.send('<Response><Hangup/></Response>');
  const status = str(req.body.DialCallStatus);
  if (status === 'completed' || status === 'answered') return res.send('<Response><Hangup/></Response>');
  const i = Math.max(1, Number(req.query.i) || 1);
  const queue = call.data.transferQueue || [];
  const next = queue[i];
  const pub = baseUrl(req);
  if (next) {
    await calls.patchCall(call.id, { transferredTo: next, transferAttempts: i + 1 });
    return res.send(
      tw.dialTwiml(next, {
        callerId: agent.data.phoneNumber,
        intro: 'Still trying, one moment.',
        whisperUrl: `${pub}/twilio/whisper/${agent.id}?call=${call.id}`,
        actionUrl: `${pub}/twilio/dial/${agent.id}?call=${call.id}&i=${i + 1}`,
      }),
    );
  }
  // Nobody picked up: tell the caller, and text the owner so the lead isn't lost.
  await calls.patchCall(call.id, { transferMissed: true });
  const ownerCell = agent.data.emergencyCell || agent.data.transferNumber;
  if (ownerCell) {
    sms
      .deliver({ user, from: agent.data.phoneNumber, to: ownerCell, kind: 'missed_transfer', relatedId: call.id, body: `Missed transfer: ${call.data.transferWhisper || 'a caller'} Call back ${call.data.from || ''}`.trim() })
      .catch((err) => console.warn('[sms] missed transfer', err.message));
  }
  res.send(tw.sayTwiml("Sorry, nobody could pick up right now. We've sent your details to the team and someone will call you back shortly."));
  void owner;
}));

app.post('/twilio/recording/:agentId', wrap(async (req, res) => {
  const { agent, invalid } = await twilioContext(req);
  if (invalid || !agent) return res.status(invalid ? 403 : 404).end();
  const call = await store.getCallBySid(str(req.body.CallSid));
  if (call && call.agent_id === agent.id && str(req.body.RecordingStatus) === 'completed') {
    await calls.patchCall(call.id, { recordingSid: str(req.body.RecordingSid), recordingDurationSec: Number(req.body.RecordingDuration) || null });
  }
  res.status(204).end();
}));

// Async voicemail detection on outbound calls.
app.post('/twilio/amd/:agentId', wrap(async (req, res) => {
  const { agent, invalid } = await twilioContext(req);
  if (invalid || !agent) return res.status(invalid ? 403 : 404).end();
  const call = await store.getCallBySid(str(req.body.CallSid));
  const answeredBy = str(req.body.AnsweredBy);
  if (call && call.agent_id === agent.id) {
    await calls.patchCall(call.id, { answeredBy });
    if (/^machine|^fax/.test(answeredBy)) live.active.get(call.id)?.voicemail();
  }
  res.status(204).end();
}));

product.register(api, { wrap, httpError, baseUrl, rateLimited });
product.registerPublic(app, { wrap, baseUrl });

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
  if (pathname === '/ws/demo') {
    // Public homepage demo: no login, fixed receptionists, spend and rate limits in demo.js.
    const origin = req.headers.origin;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    let ok = false;
    try {
      ok = !!origin && new URL(origin).host === host;
    } catch {}
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
    const gate = ok && live.canAccept().ok ? demo.admit(ip) : { available: false, reason: ok ? 'busy' : 'forbidden' };
    let owner = null;
    let agent = null;
    try {
      owner = gate.available ? await store.getUser(demo.USER_ID) : null;
      agent = owner ? await store.getAgent(demo.agentFor(searchParams.get('s'))) : null;
    } catch (e) {
      console.error('[demo] lookup failed', e.message);
    }
    if (gate.ticket && !agent) demo.finish(gate.ticket);
    return testWss.handleUpgrade(req, socket, head, (ws) => {
      if (!agent) {
        ws.send(JSON.stringify({ event: 'error', message: DEMO_MESSAGES[gate.reason] || DEMO_MESSAGES.busy }));
        return setTimeout(() => ws.close(), 300);
      }
      ws.on('close', () => demo.finish(gate.ticket));
      onTestCall(ws, owner, agent, { mode: 'inbound', name: '', notes: '', number: '', hd: searchParams.get('hd') !== '0', demo: gate.ticket }).catch((e) => {
        console.error('[demo] call failed', e.message);
        ws.close();
      });
    });
  }
  if (pathname === '/ws/test') {
    if (!live.canAccept().ok) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return socket.destroy();
    }
    try {
      const origin = req.headers.origin;
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      if (!origin || new URL(origin).host !== host) throw new Error('bad origin');
      let user = await userFromCookie(req.headers.cookie);
      if (user && accounts.isAgency(user) && user.data?.activeShopId) {
        const shop = await store.getUser(user.data.activeShopId);
        if (shop && shop.data?.agencyId === user.id && accounts.roleOf(shop) === 'shop_user') user = shop;
      }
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
      // Testing a form's follow-up call: run the form's script as a simulated outbound call.
      const formId = searchParams.get('form');
      if (formId) {
        const formRow = await store.getForm(formId);
        if (!formRow || formRow.user_id !== user.id) throw new Error('forbidden');
        const latest = (await store.listSubmissions(user.id, { formId, limit: 1 }))[0];
        const contact = { name: sim.name || latest?.data?.contact?.name || 'Sam' };
        sim.mode = 'outbound';
        sim.name = contact.name;
        sim.followUp = forms.followUpScript(forms.normalize(formRow.data), { contact, data: latest?.data || null });
      }
      // No OpenAI key of their own (or their agency's): use the shared trial key, within its limits.
      let trial = null;
      if (!live.openaiKeyFor(await accounts.withPlatformKeys(user))) {
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
        trial = demo.admit(ip, user.id);
      }
      return testWss.handleUpgrade(req, socket, head, (ws) => {
        if (trial && !trial.available) {
          ws.send(JSON.stringify({ event: 'error', message: demo.MESSAGES[trial.reason] || demo.MESSAGES.busy }));
          return setTimeout(() => ws.close(), 300);
        }
        if (trial) {
          ws.on('close', () => demo.finish(trial.ticket));
          sim.demo = trial.ticket;
        }
        onTestCall(ws, user, agent, sim).catch((e) => {
          console.error('[test] call failed', e.message);
          ws.close();
        });
      });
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
      const owner = agent && (await store.getUser(agent.user_id));
      const user = owner && (await accounts.withPlatformKeys(owner));
      if (!call || !agent || !user) return ws.close();
      const callSid = m.start?.callSid || call.call_sid;
      if (callSid && callSid !== call.call_sid) await calls.patchCall(call.id, { call_sid: callSid });
      const pub = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
      if (agent.data.recordCalls && callSid && pub) {
        tw.startRecording(user, callSid, `${pub}/twilio/recording/${agent.id}`).catch((err) => console.warn('[record]', err.message));
      }
      bridge = live.startBridge({
        call,
        agent,
        user,
        transport: {
          kind: 'twilio',
          sendAudio: (payload) => sendTw({ event: 'media', streamSid, media: { payload } }),
          clear: () => sendTw({ event: 'clear', streamSid }),
          hangup: () => tw.hangup(user, callSid),
          transfer: async (number, info = {}) => {
            // Warm transfer: the person answering hears who is calling and why, and if they don't pick up
            // the backup numbers are tried in order.
            const queue = [number, ...agents.phoneList(agent.data.backupNumbers, 4).filter((n) => n !== number)];
            await calls.patchCall(call.id, { transferQueue: queue, transferWhisper: info.whisper || '' });
            const pub = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
            const opts = pub
              ? { whisperUrl: `${pub}/twilio/whisper/${agent.id}?call=${call.id}`, actionUrl: `${pub}/twilio/dial/${agent.id}?call=${call.id}&i=1` }
              : {};
            return tw.transfer(user, callSid, number, agent.data.phoneNumber, opts);
          },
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
const DEMO_MESSAGES = {
  off: 'The live demo is switched off right now.',
  budget: 'The live demo has been used up for now. Sign up to try it with your own shop.',
  busy: 'All demo lines are busy. Try again in a minute.',
  limit: 'You have used your 3 demo calls for this hour. Sign up to keep testing.',
  forbidden: 'This demo only runs on our website.',
};

async function onTestCall(ws, owner, agent, sim) {
  let user = await accounts.withPlatformKeys(owner);
  if (sim.demo && !live.openaiKeyFor(user)) user = { ...user, data: { ...user.data, openaiKeyEnc: S.encrypt(demo.KEY()) } };
  // Calls on the shared key are capped at the demo length.
  if (sim.demo) agent = { ...agent, data: { ...agent.data, maxMinutes: Math.min(Number(agent.data.maxMinutes) || 10, demo.MAX_MINUTES()) } };
  const send = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  // Simulated phone call in the browser: same bridge, prompts and tools as a real Twilio call.
  const own = agent.data.phoneNumber || '+15550100000';
  const other = sim.number || '+15550123456';
  let call = await calls.createCall({
    user,
    agent,
    direction: 'web',
    simulate: sim.mode,
    from: sim.mode === 'outbound' ? own : other,
    to: sim.mode === 'outbound' ? other : own,
    contact: sim.mode === 'outbound' ? { name: sim.name, notes: sim.followUp ? `Filled in the "${sim.followUp.formName}" form.` : sim.notes } : null,
  });
  if (sim.followUp) call = await calls.patchCall(call.id, { followUp: sim.followUp });
  if (sim.demo) call = await calls.patchCall(call.id, { trialKey: true });
  send({ event: 'call', callId: call.id });
  if (sim.demo) {
    // Backstop to the receptionist's own max duration: the socket closes regardless.
    const hard = setTimeout(() => ws.close(), (demo.MAX_MINUTES() * 60 + 20) * 1000);
    ws.on('close', () => clearTimeout(hard));
  }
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
  await demo.ensure().catch((e) => console.error('[demo] setup failed', e.message));
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, '0.0.0.0', () => console.log(`[server] listening on :${port} (store: ${store.kind})`));
  forms.startDialer(); // places queued form follow-up calls (safe on every replica)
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
    forms.stopDialer();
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
