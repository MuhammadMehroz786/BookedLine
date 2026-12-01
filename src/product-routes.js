'use strict';
// BookedLine routes: onboarding, agency shops, branding, platform keys,
// Jobber OAuth, bookings, texts and the billing placeholder.

const results = require('./results');
const store = require('./store');
const S = require('./secrets');
const tw = require('./twilio');
const accounts = require('./accounts');
const brand = require('./brand');
const onboarding = require('./onboarding');
const jobber = require('./jobber');
const receptionist = require('./receptionist');
const billing = require('./billing');
const agents = require('./agents');
const llm = require('./llm');
const { uid, str, clip, validEmail } = require('./util');

const LIVE_MODEL = () => process.env.LIVE_MODEL || 'gpt-live-1.1';

function bookingView(row, { full = false } = {}) {
  const d = row.data || {};
  const v = {
    id: row.id,
    clientName: d.clientName || '',
    phone: d.phone || '',
    address: d.address || '',
    problem: d.problem || '',
    window: d.window || '',
    status: d.status || 'pending',
    ownerPhone: d.ownerPhone || '',
    agentId: d.agentId || '',
    callId: d.callId || '',
    jobber: {
      mocked: !!d.jobber?.mocked,
      kind: d.jobber?.kind || null,
      clientId: d.jobber?.clientId || null,
      jobId: d.jobber?.jobId || null,
      confirmed: !!d.jobber?.confirmed,
      error: d.jobber?.error || d.jobber?.confirmError || null,
    },
    created_at: row.created_at,
  };
  if (full) v.email = d.email || null;
  return v;
}

function messageView(row) {
  const d = row.data || {};
  return {
    id: row.id,
    direction: d.direction,
    from: d.from,
    to: d.to,
    body: d.body,
    kind: d.kind,
    status: d.status,
    relatedId: d.relatedId || null,
    at: d.at,
    created_at: row.created_at,
  };
}

async function verifyOpenAIKey(key) {
  if (llm.isMock() && key.startsWith('sk-test')) return;
  let r;
  try {
    r = await fetch(`https://api.openai.com/v1/models/${encodeURIComponent(LIVE_MODEL())}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error('Could not reach OpenAI to verify the key. Try again.'), { status: 502 });
  }
  if (r.status === 401) throw Object.assign(new Error('OpenAI rejected this key'), { status: 400 });
  if (r.status === 404 || r.status === 403) throw Object.assign(new Error(`This key has no access to ${LIVE_MODEL()}.`), { status: 400 });
  if (!r.ok) throw Object.assign(new Error(`OpenAI returned HTTP ${r.status} while verifying the key`), { status: 400 });
}

function register(api, { wrap, httpError, baseUrl, rateLimited }) {
  const requireAgency = (req) => {
    if (!accounts.isAgency(req.actor)) throw httpError(403, 'Only an agency admin can do that');
  };

  api.get('/onboarding', (req, res) => {
    res.json({
      onboarding: onboarding.normalize(req.user.data?.onboarding || {}),
      steps: onboarding.STEPS,
      serviceChoices: onboarding.SERVICES,
    });
  });

  api.put('/onboarding', wrap(async (req, res) => {
    if (accounts.isAgency(req.actor) && !req.actingAsShop) throw httpError(400, 'Open a client shop before setting up its receptionist');
    const next = onboarding.normalize(req.body || {}, req.user.data?.onboarding || {});
    req.user.data = { ...req.user.data, onboarding: next, name: req.user.data?.name || next.businessName };
    const saved = await store.saveUser(req.user);
    res.json({ onboarding: onboarding.normalize(saved.data.onboarding) });
  }));

  api.post('/onboarding/finish', wrap(async (req, res) => {
    if (accounts.isAgency(req.actor) && !req.actingAsShop) throw httpError(400, 'Open a client shop before setting up its receptionist');
    const state = onboarding.normalize({ ...(req.user.data?.onboarding || {}), ...(req.body || {}) });
    const errs = onboarding.problems(state);
    if (errs.length) throw httpError(400, errs[0]);
    state.complete = true;
    state.step = 'done';
    req.user.data = { ...req.user.data, onboarding: state, name: req.user.data?.name || state.businessName };
    await store.saveUser(req.user);
    const patch = onboarding.toAgentPatch(state);
    const list = await store.listAgents(req.user.id);
    const existing = list.find((a) => a.data?.bookJobs || a.data?.role === 'plumber' || a.data?.role === 'hvac') || list[0];
    let row;
    if (existing) {
      existing.data = agents.normalize({
        ...existing.data,
        ...patch,
        phoneNumber: existing.data.phoneNumber,
        phoneNumberSid: existing.data.phoneNumberSid,
      });
      row = await store.saveAgent(existing);
    } else {
      row = await store.saveAgent({ id: uid('agt_'), user_id: req.user.id, data: agents.normalize(patch) });
    }
    res.json({ onboarding: state, agentId: row.id });
  }));

  api.get('/agency/shops', wrap(async (req, res) => {
    requireAgency(req);
    const shops = await store.listUsersByAgency(req.actor.id);
    const out = [];
    for (const s of shops) {
      const calls = await store.listCalls(s.id, { limit: 200 });
      const r = await results.forUser(s.id, { days: 30 });
      out.push({
        results30: { answered: r.answered, booked: r.booked, bookingRate: r.bookingRate, bookedRevenue: r.bookedRevenue, emergencies: r.emergencies, spamBlocked: r.spamBlocked },
        id: s.id,
        email: s.email,
        name: s.data?.name || '',
        trade: s.data?.onboarding?.trade || '',
        onboardingComplete: !!s.data?.onboarding?.complete,
        calls: calls.length,
        active: req.actor.data?.activeShopId === s.id,
      });
    }
    res.json({ shops: out });
  }));

  api.post('/agency/shops', wrap(async (req, res) => {
    requireAgency(req);
    if (rateLimited(`shop|${req.actor.id}`, 30, 60 * 60 * 1000)) throw httpError(429, 'Too many shops created this hour');
    const email = str(req.body?.email).toLowerCase();
    const password = String(req.body?.password || '');
    const name = clip(str(req.body?.name), 80);
    if (!name) throw httpError(400, 'Name the shop');
    if (!validEmail(email)) throw httpError(400, 'Enter a valid email for the shop');
    if (password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
    if (await store.getUserByEmail(email)) throw httpError(409, 'An account with this email already exists');
    const trade = req.body?.trade === 'hvac' ? 'hvac' : 'plumbing';
    const shop = await store.saveUser({
      id: uid('usr_'),
      email,
      password_hash: await S.hashPassword(password),
      data: {
        name,
        role: 'shop_user',
        accountKind: 'shop',
        agencyId: req.actor.id,
        onboarding: onboarding.normalize({ trade, businessName: name, step: 'business', complete: false }),
      },
    });
    res.json({ shop: { id: shop.id, email: shop.email, name, trade } });
  }));

  api.post('/agency/shops/close', wrap(async (req, res) => {
    requireAgency(req);
    const data = { ...req.actor.data };
    delete data.activeShopId;
    req.actor.data = data;
    await store.saveUser(req.actor);
    res.json({ ok: true });
  }));

  api.post('/agency/shops/:id/open', wrap(async (req, res) => {
    requireAgency(req);
    const shop = await store.getUser(req.params.id);
    if (!shop || shop.data?.agencyId !== req.actor.id || accounts.roleOf(shop) !== 'shop_user') throw httpError(404, 'Shop not found');
    req.actor.data = { ...req.actor.data, activeShopId: shop.id };
    await store.saveUser(req.actor);
    res.json({ ok: true, shopId: shop.id });
  }));

  api.get('/agency/shops/:id/calls', wrap(async (req, res) => {
    requireAgency(req);
    const shop = await store.getUser(req.params.id);
    if (!shop || shop.data?.agencyId !== req.actor.id) throw httpError(404, 'Shop not found');
    const calls = await store.listCalls(shop.id, { limit: 100 });
    res.json({
      calls: calls.map((c) => ({
        id: c.id,
        from: c.data?.from || '',
        to: c.data?.to || '',
        status: c.data?.status || '',
        summary: c.data?.analysis?.summary || '',
        emergency: !!c.data?.emergency,
        language: c.data?.language || null,
        startedAt: c.data?.startedAt || null,
        created_at: c.created_at,
      })),
    });
  }));

  api.get('/agency/brand', wrap(async (req, res) => {
    requireAgency(req);
    res.json({ brand: brand.publicBrand(brand.fromAgency(req.actor)) });
  }));

  api.put('/agency/brand', wrap(async (req, res) => {
    requireAgency(req);
    const current = req.actor.data?.brand || {};
    const domain = req.body?.domain != null ? accounts.normalizeDomain(req.body.domain) : current.domain || '';
    if (str(req.body?.domain) && !domain) throw httpError(400, 'Enter a domain like calls.youragency.com');
    if (domain) {
      const taken = await store.findAgencyByDomain(domain);
      if (taken && taken.id !== req.actor.id) throw httpError(409, 'Another agency already uses that domain');
    }
    const name = clip(str(req.body?.name != null ? req.body.name : current.name), 80);
    if (!name) throw httpError(400, 'Brand name is required');
    const logoUrl = req.body?.logoUrl != null ? brand.safeLogo(req.body.logoUrl) : current.logoUrl || '';
    if (str(req.body?.logoUrl) && !logoUrl) throw httpError(400, 'Logo must be an https link');
    req.actor.data = {
      ...req.actor.data,
      brand: {
        name,
        logoUrl,
        primary: brand.safeColor(req.body?.primary != null ? req.body.primary : current.primary, '#dc790a'),
        accent: brand.safeColor(req.body?.accent != null ? req.body.accent : current.accent, '#f0a04b'),
        domain,
        hidePlatform: true,
      },
    };
    await store.saveUser(req.actor);
    res.json({ brand: brand.publicBrand(brand.fromAgency(req.actor)) });
  }));

  api.put('/agency/platform', wrap(async (req, res) => {
    requireAgency(req);
    const data = { ...req.actor.data };
    const accountSid = str(req.body?.accountSid);
    const authToken = str(req.body?.authToken);
    const apiKey = str(req.body?.apiKey);
    if (req.body?.clearTwilio) data.twilio = {};
    if (accountSid || authToken) {
      if (!accountSid || !authToken) throw httpError(400, 'Account SID and Auth Token are both required');
      const info = await tw.verify(accountSid, authToken);
      data.twilio = { accountSid, authTokenEnc: S.encrypt(authToken), tokenHint: S.hint(authToken), friendlyName: info.friendlyName };
    }
    if (req.body?.clearOpenAI) data.openaiKeyEnc = null;
    if (apiKey) {
      if (!/^sk-/.test(apiKey)) throw httpError(400, 'OpenAI keys start with "sk-"');
      await verifyOpenAIKey(apiKey);
      data.openaiKeyEnc = S.encrypt(apiKey);
    }
    req.actor.data = data;
    const saved = await store.saveUser(req.actor);
    res.json({
      twilio: !!tw.creds(saved),
      openai: !!S.decrypt(saved.data?.openaiKeyEnc),
      tokenHint: saved.data?.twilio?.tokenHint || '',
      keyHint: S.hint(S.decrypt(saved.data?.openaiKeyEnc)),
    });
  }));

  api.get('/jobber', (req, res) => {
    const j = req.user.data?.jobber || {};
    res.json({
      connected: !!(j.accessTokenEnc || j.refreshTokenEnc),
      configured: jobber.configured(),
      mocked: jobber.shouldMock(req.user),
      accountName: j.accountName || '',
    });
  });

  api.get('/jobber/connect', wrap(async (req, res) => {
    if (!jobber.configured()) throw httpError(400, 'Jobber is not configured on this server yet. Add JOBBER_CLIENT_ID and JOBBER_CLIENT_SECRET.');
    const state = `${req.user.id}.${S.makeToken('jobber', req.user.id, 1000 * 60 * 15)}`;
    res.redirect(jobber.authorizeUrl({ base: baseUrl(req), state }));
  }));

  api.get('/jobber/callback', wrap(async (req, res) => {
    const parts = String(req.query.state || '').split('.');
    const userId = parts[0];
    const token = parts.slice(1).join('.');
    if (!userId || !S.checkToken('jobber', userId, token)) throw httpError(400, 'Jobber connection expired. Try again.');
    if (req.user.id !== userId) throw httpError(403, 'This Jobber connection was started by a different account');
    if (!str(req.query.code)) throw httpError(400, 'Jobber did not return a code');
    const updated = await jobber.exchangeCode(req.user, str(req.query.code), baseUrl(req));
    await store.saveUser(updated);
    res.redirect('/app#setup');
  }));

  api.delete('/jobber', wrap(async (req, res) => {
    req.user.data = { ...req.user.data, jobber: {} };
    await store.saveUser(req.user);
    res.json({ ok: true });
  }));

  api.get('/bookings', wrap(async (req, res) => {
    const list = await store.listBookings(req.user.id, { limit: 100 });
    res.json({ bookings: list.map((b) => bookingView(b)) });
  }));

  api.get('/bookings/:id', wrap(async (req, res) => {
    const row = await store.getBooking(req.params.id);
    if (!row || row.user_id !== req.user.id) throw httpError(404, 'Booking not found');
    res.json({ booking: bookingView(row, { full: true }) });
  }));

  api.post('/bookings', wrap(async (req, res) => {
    const list = await store.listAgents(req.user.id);
    const agent = list.find((a) => a.id === str(req.body?.agentId)) || list.find((a) => a.data?.bookJobs) || list[0];
    if (!agent || agent.user_id !== req.user.id) throw httpError(400, 'Set up the receptionist before booking a job');
    const booking = await receptionist.bookJob({ user: req.user, agent, details: req.body || {} });
    res.json({ booking: bookingView(booking, { full: true }) });
  }));

  api.get('/results', wrap(async (req, res) => {
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    res.json(await results.forUser(req.user.id, { days }));
  }));

  api.get('/messages', wrap(async (req, res) => {
    const list = await store.listMessages(req.user.id, { limit: 100 });
    res.json({ messages: list.map(messageView) });
  }));

  api.get('/billing', wrap(async (req, res) => {
    res.json(await billing.view({ actor: req.actor, user: req.user, actingAsShop: !!req.actingAsShop }));
  }));
}

function registerPublic(app, { wrap, baseUrl }) {
  app.post('/twilio/sms/:agentId', wrap(async (req, res) => {
    const agent = await store.getAgent(req.params.agentId);
    const owner = agent && (await store.getUser(agent.user_id));
    res.type('text/xml');
    if (!agent || !owner) return res.status(404).send('<Response></Response>');
    const platform = await accounts.withPlatformKeys(owner);
    const url = baseUrl(req) + req.originalUrl;
    if (!tw.validRequest(platform, req, url)) return res.status(403).send('<Response></Response>');
    await receptionist.handleInboundSms({ user: owner, agent, from: str(req.body.From), to: str(req.body.To), body: str(req.body.Body) });
    res.send('<Response></Response>');
  }));
}

module.exports = { register, registerPublic, bookingView };
