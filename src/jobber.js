'use strict';
// Jobber GraphQL + OAuth for a draft app (draft apps can connect up to 5 accounts without review).
// Credentials come from JOBBER_CLIENT_ID / JOBBER_CLIENT_SECRET, or from JOBBER_ACCESS_TOKEN for a
// single-shop demo. Nothing here is hardcoded. JOBBER_MOCK=1 keeps an in-memory account for tests.

const crypto = require('crypto');
const store = require('./store');
const secrets = require('./secrets');
const { toE164, samePhone, digits } = require('./phones');

const API_URL = () => process.env.JOBBER_API_URL || 'https://api.getjobber.com/api/graphql';
const TOKEN_URL = () => process.env.JOBBER_TOKEN_URL || 'https://api.getjobber.com/api/oauth/token';
const AUTH_URL = () => process.env.JOBBER_AUTH_URL || 'https://api.getjobber.com/api/oauth/authorize';
const GRAPHQL_VERSION = () => process.env.JOBBER_GRAPHQL_VERSION || '2026-09-25';

const mock = { n: 0, clients: [], requests: [], jobs: [], ops: [] };
// When a deploy uses only env tokens and Jobber rotates the refresh token, the new pair lives here
// until the process restarts. It is never written to disk.
let envCache = null;
let envRefreshWarned = false;

function oauthReady() {
  return !!(process.env.JOBBER_CLIENT_ID && process.env.JOBBER_CLIENT_SECRET);
}

function appCreds() {
  if (!oauthReady()) return null;
  return { clientId: process.env.JOBBER_CLIENT_ID, clientSecret: process.env.JOBBER_CLIENT_SECRET };
}

function redirectUri(base) {
  if (process.env.JOBBER_REDIRECT_URI) return process.env.JOBBER_REDIRECT_URI;
  return `${String(base || '').replace(/\/+$/, '')}/api/jobber/callback`;
}

function connected(user) {
  if (process.env.JOBBER_MOCK === '1') return !!user?.data?.jobber?.connected;
  if (secrets.decrypt(user?.data?.jobber?.accessTokenEnc)) return true;
  return !!(process.env.JOBBER_ACCESS_TOKEN || envCache?.access_token);
}

function userIdFromState(state) {
  const parts = String(state || '').split('.');
  const userId = parts[0];
  const token = parts.slice(1).join('.');
  if (!userId || !secrets.checkToken('jobber', userId, token)) return null;
  return userId;
}

async function saveJobber(userId, patch) {
  const u = await store.getUser(userId);
  if (!u) throw new Error('User not found');
  u.data = { ...u.data, jobber: { ...(u.data.jobber || {}), ...patch } };
  return store.saveUser(u);
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function authorizeUrl(user, base) {
  const creds = appCreds();
  if (!creds) throw Object.assign(new Error('Set JOBBER_CLIENT_ID and JOBBER_CLIENT_SECRET'), { status: 400 });
  const { verifier, challenge } = pkce();
  const state = `${user.id}.${secrets.makeToken('jobber', user.id, 10 * 60 * 1000)}`;
  const redirect = redirectUri(base);
  await saveJobber(user.id, { oauthState: state, oauthVerifierEnc: secrets.encrypt(verifier), oauthRedirect: redirect });
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: creds.clientId,
    redirect_uri: redirect,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL()}?${q}`;
}

async function tokenRequest(params) {
  const creds = appCreds();
  if (!creds) throw new Error('Jobber OAuth client id and secret are not configured');
  const body = new URLSearchParams({ client_id: creds.clientId, client_secret: creds.clientSecret, ...params });
  const res = await fetch(TOKEN_URL(), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || json.error || `Jobber token HTTP ${res.status}`);
  }
  return json;
}

async function persistTokens(userId, tokens, extra = {}) {
  const patch = {
    connected: true,
    mock: false,
    accessTokenEnc: secrets.encrypt(tokens.access_token),
    expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
    oauthState: '',
    oauthVerifierEnc: null,
    ...extra,
  };
  if (tokens.refresh_token) patch.refreshTokenEnc = secrets.encrypt(tokens.refresh_token);
  return saveJobber(userId, patch);
}

async function completeOAuth(user, code, state) {
  const saved = user.data?.jobber || {};
  if (!code) throw Object.assign(new Error('Missing Jobber authorization code'), { status: 400 });
  if (!saved.oauthState || saved.oauthState !== state) throw Object.assign(new Error('Jobber authorization state did not match. Try connecting again.'), { status: 400 });
  const verifier = secrets.decrypt(saved.oauthVerifierEnc);
  if (!verifier) throw Object.assign(new Error('Jobber PKCE verifier expired. Try connecting again.'), { status: 400 });
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: saved.oauthRedirect || redirectUri(process.env.PUBLIC_BASE_URL || ''),
    code_verifier: verifier,
  });
  await persistTokens(user.id, tokens);
  try {
    const account = await accountInfo(await store.getUser(user.id));
    if (account) await saveJobber(user.id, { accountId: account.id || '', accountName: account.name || '' });
  } catch (err) {
    console.warn('[jobber] account lookup failed', err.message);
  }
  return store.getUser(user.id);
}

async function accessToken(user, force) {
  if (process.env.JOBBER_MOCK === '1') return connected(user) ? 'mock' : '';
  const saved = user?.data?.jobber || {};
  const stored = secrets.decrypt(saved.accessTokenEnc);
  const exp = Number(saved.expiresAt) || 0;
  if (!force && stored && Date.now() < exp - 60 * 1000) return stored;
  const refresh = secrets.decrypt(saved.refreshTokenEnc) || (!stored ? envCache?.refresh_token || process.env.JOBBER_REFRESH_TOKEN : '');
  if (refresh && appCreds() && (force || !stored || Date.now() >= exp - 60 * 1000)) {
    const tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });
    if (stored || saved.connected) {
      await persistTokens(user.id, tokens);
      user.data = (await store.getUser(user.id)).data;
    } else {
      envCache = { access_token: tokens.access_token, refresh_token: tokens.refresh_token || refresh, expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000 };
      if (tokens.refresh_token && tokens.refresh_token !== process.env.JOBBER_REFRESH_TOKEN && !envRefreshWarned) {
        envRefreshWarned = true;
        console.warn('[jobber] refresh token rotated in memory only. Update JOBBER_REFRESH_TOKEN before the next restart.');
      }
    }
    return tokens.access_token;
  }
  if (!force && envCache?.access_token && Date.now() < envCache.expiresAt - 60 * 1000) return envCache.access_token;
  return stored || process.env.JOBBER_ACCESS_TOKEN || '';
}

function gqlString(value) {
  return '"' + String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
}

async function gql(user, query, attempt = 0) {
  const token = await accessToken(user, attempt > 0);
  if (!token) throw new Error('Jobber is not connected');
  const res = await fetch(API_URL(), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-jobber-graphql-version': GRAPHQL_VERSION(),
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && attempt === 0) return gql(user, query, 1);
  if (!res.ok || body.errors?.length) {
    const msg = body.errors?.map((e) => e.message).join('; ') || body.message || `Jobber HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return body.data || {};
}

function take(data, key) {
  const node = data?.[key];
  if (!node) throw new Error(`Jobber returned no ${key} payload`);
  if (node.userErrors?.length) throw new Error(node.userErrors.map((e) => e.message).filter(Boolean).join('; ') || `Jobber rejected ${key}`);
  return node;
}

async function accountInfo(user) {
  const data = await gql(user, 'query { account { id name } }');
  return data.account || null;
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || 'Caller', lastName: parts.slice(1).join(' ') || 'Caller' };
}

// "12 Oak St, Austin, TX 78701" → Jobber address fields. A free-form line still books; the street holds it.
function parseAddress(raw) {
  const s = String(raw || '').trim();
  const full = s.match(/^(.*?),\s*([^,]+),\s*([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/);
  if (full) return { street1: full[1].trim(), city: full[2].trim(), province: full[3].toUpperCase(), postalCode: full[4], country: 'US' };
  const cityState = s.match(/^(.*?),\s*([^,]+),\s*([A-Za-z]{2})$/);
  if (cityState) return { street1: cityState[1].trim(), city: cityState[2].trim(), province: cityState[3].toUpperCase(), postalCode: '', country: 'US' };
  return { street1: (s || 'Service address pending').slice(0, 120), city: '', province: '', postalCode: '', country: 'US' };
}

function addressLiteral(addr) {
  const parts = [`street1: ${gqlString(addr.street1)}`, `country: ${gqlString(addr.country || 'US')}`];
  if (addr.city) parts.push(`city: ${gqlString(addr.city)}`);
  if (addr.province) parts.push(`province: ${gqlString(addr.province)}`);
  if (addr.postalCode) parts.push(`postalCode: ${gqlString(addr.postalCode)}`);
  return `{ ${parts.join(', ')} }`;
}

async function findClient(user, phone) {
  const search = digits(phone).slice(-10) || phone;
  const data = await gql(
    user,
    `query { clients(searchTerm: ${gqlString(search)}, first: 8) { nodes { id phones { number } clientProperties(first: 5) { nodes { id } } } } }`,
  );
  const nodes = data.clients?.nodes || [];
  return nodes.find((c) => (c.phones || []).some((p) => samePhone(p.number, phone))) || null;
}

async function createClient(user, input) {
  const { firstName, lastName } = splitName(input.name);
  const phone = toE164(input.phone) || input.phone;
  const addr = parseAddress(input.address);
  const withProperty = `mutation { clientCreate(input: {
    firstName: ${gqlString(firstName)}, lastName: ${gqlString(lastName)},
    phones: [{ number: ${gqlString(phone)}, smsAllowed: true, primary: true, description: MOBILE }],
    properties: [{ address: ${addressLiteral(addr)} }]
  }) { client { id clientProperties(first: 5) { nodes { id } } } userErrors { message path } } }`;
  try {
    const data = await gql(user, withProperty);
    const payload = take(data, 'clientCreate');
    const propertyId = payload.client?.clientProperties?.nodes?.[0]?.id || '';
    return { id: payload.client.id, propertyId };
  } catch (err) {
    const bare = await gql(
      user,
      `mutation { clientCreate(input: {
        firstName: ${gqlString(firstName)}, lastName: ${gqlString(lastName)},
        phones: [{ number: ${gqlString(phone)}, smsAllowed: true, primary: true, description: MOBILE }]
      }) { client { id } userErrors { message path } } }`,
    );
    const payload = take(bare, 'clientCreate');
    const propertyId = await createProperty(user, payload.client.id, addr).catch(() => '');
    if (!propertyId) throw err;
    return { id: payload.client.id, propertyId };
  }
}

async function createProperty(user, clientId, addr) {
  const data = await gql(
    user,
    `mutation { propertyCreate(clientId: ${gqlString(clientId)}, input: { properties: [{ address: ${addressLiteral(addr)} }] }) {
      properties { id } userErrors { message path }
    } }`,
  );
  const payload = take(data, 'propertyCreate');
  return payload.properties?.[0]?.id || '';
}

async function liveBook(user, input) {
  const phone = toE164(input.phone) || String(input.phone || '');
  let createdClient = false;
  let found = await findClient(user, phone);
  let clientId = found?.id || '';
  let propertyId = found?.clientProperties?.nodes?.[0]?.id || '';
  if (!clientId) {
    const made = await createClient(user, input);
    clientId = made.id;
    propertyId = made.propertyId;
    createdClient = true;
  } else if (!propertyId) {
    propertyId = await createProperty(user, clientId, parseAddress(input.address));
  }
  if (!propertyId) throw new Error('Jobber client has no property to attach the request to');
  const title = `${input.problem} — requested ${input.window}`.slice(0, 240);
  const data = await gql(
    user,
    `mutation { requestCreate(input: { clientId: ${gqlString(clientId)}, propertyId: ${gqlString(propertyId)}, title: ${gqlString(title)} }) {
      request { id requestStatus } userErrors { message path }
    } }`,
  );
  const payload = take(data, 'requestCreate');
  return {
    ok: true,
    clientId,
    propertyId,
    requestId: payload.request.id,
    requestStatus: payload.request.requestStatus || '',
    createdClient,
    name: input.name,
    phone,
    address: input.address,
    problem: input.problem,
    window: input.window,
  };
}

async function liveJob(user, booking) {
  const title = `Confirmed: ${booking.problem || 'Service call'}`.slice(0, 240);
  const instructions = `BookedLine: the shop owner confirmed by SMS (YES). Requested window: ${booking.window || 'unspecified'}. Caller ${booking.name || ''} ${booking.phone || ''}. ${booking.address || ''}`.slice(0, 2000);
  const input = `{ clientId: ${gqlString(booking.clientId)}, propertyId: ${gqlString(booking.propertyId)}, title: ${gqlString(title)}, instructions: ${gqlString(instructions)} }`;
  try {
    const data = await gql(user, `mutation { jobCreate(input: ${input}) { job { id jobNumber jobStatus } userErrors { message path } } }`);
    return take(data, 'jobCreate').job;
  } catch (err) {
    if (!/clientId/i.test(err.message)) throw err;
    const data = await gql(
      user,
      `mutation { jobCreate(input: { propertyId: ${gqlString(booking.propertyId)}, title: ${gqlString(title)}, instructions: ${gqlString(instructions)} }) { job { id jobNumber jobStatus } userErrors { message path } } }`,
    );
    return take(data, 'jobCreate').job;
  }
}

async function liveNote(user, booking, job) {
  const message = `BookedLine confirmed this visit after the owner replied YES. Job ${job.jobNumber || job.id}. Window: ${booking.window || ''}.`;
  const data = await gql(
    user,
    `mutation { clientCreateNote(clientId: ${gqlString(booking.clientId)}, input: { message: ${gqlString(message)} }) { clientNote { id } userErrors { message path } } }`,
  );
  take(data, 'clientCreateNote');
}

function mockBook(input) {
  const phone = toE164(input.phone) || String(input.phone || '');
  let client = mock.clients.find((c) => samePhone(c.phone, phone));
  let createdClient = false;
  if (!client) {
    client = { id: 'cl_' + ++mock.n, name: input.name, phone, properties: [] };
    mock.clients.push(client);
    createdClient = true;
    mock.ops.push({ op: 'clientCreate', phone });
  } else {
    mock.ops.push({ op: 'clientFind', id: client.id });
  }
  let property = client.properties[0];
  if (!property) {
    property = { id: 'pr_' + ++mock.n, address: input.address || '' };
    client.properties.push(property);
    mock.ops.push({ op: 'propertyCreate', id: property.id });
  }
  const request = {
    id: 'rq_' + ++mock.n,
    clientId: client.id,
    propertyId: property.id,
    title: `${input.problem} — ${input.window}`,
    status: 'pending',
  };
  mock.requests.push(request);
  mock.ops.push({ op: 'requestCreate', id: request.id });
  return {
    ok: true,
    clientId: client.id,
    propertyId: property.id,
    requestId: request.id,
    requestStatus: 'pending',
    createdClient,
    name: input.name,
    phone,
    address: input.address,
    problem: input.problem,
    window: input.window,
  };
}

function mockConfirm(booking) {
  const job = {
    id: 'jb_' + ++mock.n,
    jobNumber: String(1000 + mock.jobs.length + 1),
    clientId: booking.clientId,
    propertyId: booking.propertyId,
    requestId: booking.requestId || '',
    status: 'confirmed',
  };
  mock.jobs.push(job);
  mock.ops.push({ op: 'jobCreate', id: job.id });
  mock.ops.push({ op: 'clientCreateNote', clientId: booking.clientId });
  return { ok: true, jobId: job.id, jobNumber: job.jobNumber };
}

async function book(user, input) {
  if (!connected(user)) return { ok: false, error: 'Jobber is not connected' };
  if (process.env.JOBBER_MOCK === '1') return mockBook(input);
  return liveBook(user, input);
}

async function confirm(user, booking) {
  if (!connected(user)) return { ok: false, error: 'Jobber is not connected' };
  let ids = booking || {};
  if (!ids.clientId || !ids.propertyId) {
    const made = await book(user, ids);
    if (!made.ok) return made;
    ids = { ...ids, ...made };
  }
  if (process.env.JOBBER_MOCK === '1') {
    return { ...mockConfirm(ids), clientId: ids.clientId, propertyId: ids.propertyId, requestId: ids.requestId || '' };
  }
  const job = await liveJob(user, ids);
  await liveNote(user, ids, job).catch((err) => console.warn('[jobber] confirmation note failed', err.message));
  return { ok: true, jobId: job.id, jobNumber: job.jobNumber || '', clientId: ids.clientId, propertyId: ids.propertyId, requestId: ids.requestId || '' };
}

async function disconnect(user) {
  if (process.env.JOBBER_MOCK !== '1' && connected(user)) {
    try {
      await gql(user, 'mutation { appDisconnect { app { name } userErrors { message } } }');
    } catch (err) {
      console.warn('[jobber] appDisconnect', err.message);
    }
  }
  return saveJobber(user.id, {
    connected: false,
    mock: false,
    accessTokenEnc: null,
    refreshTokenEnc: null,
    accountId: '',
    accountName: '',
    expiresAt: 0,
  });
}

function mockState() {
  return mock;
}

module.exports = {
  oauthReady,
  connected,
  redirectUri,
  authorizeUrl,
  completeOAuth,
  userIdFromState,
  book,
  confirm,
  disconnect,
  parseAddress,
  mockState,
  GRAPHQL_VERSION,
};
