'use strict';
// Jobber GraphQL for a draft app: OAuth, find-or-create a client, create a job
// (or a request when the account has no property yet) and mark it confirmed.
// Tokens and the client secret come from env or the encrypted shop record only.
// https://developer.getjobber.com/docs/

const { encrypt, decrypt } = require('./secrets');

const API_VERSION = () => process.env.JOBBER_API_VERSION || '2025-04-16';
const GRAPHQL_URL = 'https://api.getjobber.com/api/graphql';
const AUTH_URL = 'https://api.getjobber.com/api/oauth/authorize';
const TOKEN_URL = 'https://api.getjobber.com/api/oauth/token';

function configured() {
  return !!(process.env.JOBBER_CLIENT_ID && process.env.JOBBER_CLIENT_SECRET);
}

function shouldMock(user) {
  if (process.env.JOBBER_MOCK === '1') return true;
  const j = user?.data?.jobber || {};
  return !j.accessTokenEnc && !j.refreshTokenEnc;
}

function redirectUri(base) {
  if (process.env.JOBBER_REDIRECT_URI) return process.env.JOBBER_REDIRECT_URI.replace(/\/+$/, '');
  return `${String(base || '').replace(/\/+$/, '')}/api/jobber/callback`;
}

function authorizeUrl({ base, state }) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.JOBBER_CLIENT_ID || '',
    redirect_uri: redirectUri(base),
    state,
  });
  if (process.env.JOBBER_SCOPES) params.set('scope', process.env.JOBBER_SCOPES);
  return `${AUTH_URL}?${params.toString()}`;
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = json.error_description || json.error || `Jobber token HTTP ${res.status}`;
    throw Object.assign(new Error(message), { status: 400 });
  }
  return json;
}

function storeTokens(user, token) {
  const jobber = {
    ...(user.data?.jobber || {}),
    accessTokenEnc: encrypt(token.access_token),
    refreshTokenEnc: token.refresh_token ? encrypt(token.refresh_token) : user.data?.jobber?.refreshTokenEnc || null,
    expiresAt: Date.now() + (Number(token.expires_in) || 3600) * 1000 - 60000,
    accountName: token.account_name || user.data?.jobber?.accountName || '',
    connectedAt: user.data?.jobber?.connectedAt || new Date().toISOString(),
  };
  user.data = { ...user.data, jobber };
  return user;
}

async function exchangeCode(user, code, base) {
  const token = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    client_id: process.env.JOBBER_CLIENT_ID,
    client_secret: process.env.JOBBER_CLIENT_SECRET,
    redirect_uri: redirectUri(base),
  });
  return storeTokens(user, token);
}

async function refresh(user) {
  const refreshToken = decrypt(user.data?.jobber?.refreshTokenEnc);
  if (!refreshToken) throw Object.assign(new Error('Jobber is not connected'), { status: 400 });
  const token = await tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: process.env.JOBBER_CLIENT_ID,
    client_secret: process.env.JOBBER_CLIENT_SECRET,
  });
  return storeTokens(user, token);
}

async function accessToken(user, save) {
  const jobber = user.data?.jobber || {};
  const current = decrypt(jobber.accessTokenEnc);
  if (current && (!jobber.expiresAt || jobber.expiresAt > Date.now())) return current;
  const updated = await refresh(user);
  if (save) await save(updated);
  return decrypt(updated.data.jobber.accessTokenEnc);
}

async function gql(user, query, variables, save) {
  const token = await accessToken(user, save);
  const res = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-jobber-graphql-version': API_VERSION(),
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json?.message || `Jobber HTTP ${res.status}`), { status: 502 });
  if (json.errors?.length) throw Object.assign(new Error(json.errors.map((e) => e.message).join('; ')), { status: 502 });
  return json.data || {};
}

const FIND_CLIENTS = `query FindClients($term: String!) {
  clients(searchTerm: $term, first: 5) {
    nodes { id firstName lastName phone clientProperties(first: 3) { nodes { id } } }
  }
}`;

const CREATE_CLIENT = `mutation ClientCreate($input: ClientCreateInput!) {
  clientCreate(input: $input) {
    client { id firstName lastName clientProperties(first: 3) { nodes { id } } }
    userErrors { message path }
  }
}`;

const CREATE_PROPERTY = `mutation PropertyCreate($clientId: EncodedId!, $input: PropertyCreateInput!) {
  propertyCreate(clientId: $clientId, input: $input) {
    property { id }
    userErrors { message path }
  }
}`;

const CREATE_JOB = `mutation JobCreate($input: JobCreateAttributes!) {
  jobCreate(input: $input) {
    job { id jobNumber title jobStatus }
    userErrors { message path }
  }
}`;

const CREATE_REQUEST = `mutation RequestCreate($input: RequestCreateInput!) {
  requestCreate(input: $input) {
    request { id title }
    userErrors { message path }
  }
}`;

const EDIT_JOB = `mutation JobEdit($jobId: EncodedId!, $input: JobEditInput!) {
  jobEdit(jobId: $jobId, input: $input) {
    job { id instructions }
    userErrors { message path }
  }
}`;

function errorsOf(payload) {
  const errs = payload?.userErrors;
  if (!errs?.length) return '';
  return errs.map((e) => e.message).filter(Boolean).join('; ');
}

function splitName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: 'Caller', lastName: 'Unknown' };
  if (parts.length === 1) return { firstName: parts[0], lastName: 'Caller' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function propertyIdOf(client) {
  return client?.clientProperties?.nodes?.[0]?.id || client?.properties?.[0]?.id || '';
}

function mockId(prefix, seed) {
  const s = String(seed || 'x').replace(/\W+/g, '').slice(-12) || 'x';
  return `${prefix}_${s}`;
}

async function createBooking(user, details, save) {
  const name = details.name || details.clientName || '';
  const phone = details.phone || '';
  const address = details.address || '';
  const problem = details.problem || '';
  const windowText = details.window || '';
  const title = clipTitle(problem || 'Service visit');
  const instructions = [
    `Requested window: ${windowText || 'not given'}`,
    `Problem: ${problem || 'not given'}`,
    address ? `Address: ${address}` : '',
    phone ? `Callback: ${phone}` : '',
    'Booked by the phone receptionist. Waiting for the owner to confirm by texting YES.',
  ]
    .filter(Boolean)
    .join('\n');

  if (shouldMock(user)) {
    return {
      mocked: true,
      kind: 'job',
      clientId: mockId('mock_client', phone || name),
      propertyId: mockId('mock_property', address || phone),
      jobId: mockId('mock_job', `${phone}:${windowText}:${problem}`),
      jobNumber: null,
      title,
      window: windowText,
      instructions,
      confirmed: false,
    };
  }

  const { firstName, lastName } = splitName(name);
  let client = null;
  if (phone) {
    const found = await gql(user, FIND_CLIENTS, { term: phone }, save);
    client = (found.clients?.nodes || []).find((c) => digits(c.phone).endsWith(digits(phone).slice(-10))) || found.clients?.nodes?.[0] || null;
  }
  if (!client) {
    const created = await gql(
      user,
      CREATE_CLIENT,
      {
        input: {
          firstName,
          lastName,
          phones: phone ? [{ number: phone, description: 'MOBILE', primary: true, smsAllowed: true }] : [],
        },
      },
      save,
    );
    const err = errorsOf(created.clientCreate);
    if (err || !created.clientCreate?.client) throw Object.assign(new Error(err || 'Jobber did not return a client'), { status: 502 });
    client = created.clientCreate.client;
  }

  let propertyId = propertyIdOf(client);
  if (!propertyId && address) {
    try {
      const prop = await gql(user, CREATE_PROPERTY, { clientId: client.id, input: { address: { street1: address } } }, save);
      const err = errorsOf(prop.propertyCreate);
      if (!err) propertyId = prop.propertyCreate?.property?.id || '';
    } catch {
      propertyId = '';
    }
  }

  if (propertyId) {
    const job = await gql(
      user,
      CREATE_JOB,
      { input: { propertyId, title, instructions } },
      save,
    );
    const err = errorsOf(job.jobCreate);
    if (err || !job.jobCreate?.job) throw Object.assign(new Error(err || 'Jobber did not return a job'), { status: 502 });
    return {
      mocked: false,
      kind: 'job',
      clientId: client.id,
      propertyId,
      jobId: job.jobCreate.job.id,
      jobNumber: job.jobCreate.job.jobNumber || null,
      title,
      window: windowText,
      instructions,
      confirmed: false,
    };
  }

  const request = await gql(
    user,
    CREATE_REQUEST,
    { input: { clientId: client.id, title, requestDetails: { form: { sections: [], source: 'phone receptionist' } } } },
    save,
  );
  const err = errorsOf(request.requestCreate);
  if (err || !request.requestCreate?.request) throw Object.assign(new Error(err || 'Jobber did not return a request'), { status: 502 });
  return {
    mocked: false,
    kind: 'request',
    clientId: client.id,
    propertyId: '',
    jobId: request.requestCreate.request.id,
    requestId: request.requestCreate.request.id,
    jobNumber: null,
    title,
    window: windowText,
    instructions,
    confirmed: false,
  };
}

async function confirmBooking(user, jobberRecord, save) {
  const record = { ...(jobberRecord || {}) };
  if (record.mocked || shouldMock(user) || !record.jobId) {
    return { ...record, confirmed: true, confirmedAt: new Date().toISOString() };
  }
  if (record.kind === 'request') {
    return { ...record, confirmed: true, confirmedAt: new Date().toISOString(), confirmNote: 'Request left as-is; owner YES is stored on the booking.' };
  }
  const instructions = `CONFIRMED by the owner (they replied YES).\n${record.instructions || ''}`;
  const edited = await gql(user, EDIT_JOB, { jobId: record.jobId, input: { instructions } }, save);
  const err = errorsOf(edited.jobEdit);
  if (err) {
    return { ...record, confirmed: true, confirmedAt: new Date().toISOString(), confirmError: err };
  }
  return { ...record, confirmed: true, confirmedAt: new Date().toISOString(), instructions };
}

function digits(s) {
  return String(s || '').replace(/\D/g, '');
}

function clipTitle(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > 140 ? `${t.slice(0, 139)}…` : t;
}

module.exports = {
  API_VERSION,
  configured,
  shouldMock,
  redirectUri,
  authorizeUrl,
  exchangeCode,
  createBooking,
  confirmBooking,
};
