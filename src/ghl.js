'use strict';
// GoHighLevel (LeadConnector API v2) with a sub-account Private Integration token.
// Needs scopes: contacts.readonly, contacts.write. Contacts are upserted (matched by email/phone per the
// location's duplicate settings); tags are added separately because tags on an upsert replace existing ones.

const { decrypt } = require('./secrets');
const { clip } = require('./util');

const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';

function creds(user) {
  const g = user?.data?.ghl || {};
  const token = decrypt(g.tokenEnc);
  return token && g.locationId ? { token, locationId: g.locationId } : null;
}

async function request(token, method, path, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(BASE + path, {
      method,
      signal: ctrl.signal,
      headers: { authorization: `Bearer ${token}`, version: VERSION, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (!res.ok) {
      const msg = json?.message ? [].concat(json.message).join('; ') : text.slice(0, 200);
      throw Object.assign(new Error(`GoHighLevel ${res.status}: ${msg}`), { status: res.status });
    }
    return json;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('GoHighLevel did not respond in time');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Throws a readable error if the token or location is wrong / lacks contact scopes.
async function verify(token, locationId) {
  try {
    await request(token, 'GET', `/contacts/?locationId=${encodeURIComponent(locationId)}&limit=1`);
  } catch (err) {
    if (err.status === 401) throw Object.assign(new Error('GoHighLevel rejected this token'), { status: 400 });
    if (err.status === 403) throw Object.assign(new Error('This token cannot read contacts for that location. Give it the contacts.readonly and contacts.write scopes, and check the Location ID.'), { status: 400 });
    throw Object.assign(new Error(err.message), { status: 400 });
  }
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') };
}

// Returns the contact id.
async function upsertContact(user, { name, email, phone, source }) {
  const c = creds(user);
  if (!c) throw new Error('GoHighLevel is not connected');
  const { firstName, lastName } = splitName(name);
  const body = { locationId: c.locationId, source: clip(source || 'Voice Agent Factory', 100) };
  if (firstName) body.firstName = firstName;
  if (lastName) body.lastName = lastName;
  if (email) body.email = email;
  if (phone) body.phone = phone;
  const out = await request(c.token, 'POST', '/contacts/upsert', body);
  const id = out?.contact?.id || out?.id;
  if (!id) throw new Error('GoHighLevel did not return a contact id');
  return id;
}

async function addTags(user, contactId, tags) {
  const c = creds(user);
  const list = (tags || []).map((t) => String(t).trim()).filter(Boolean);
  if (!c || !list.length) return;
  await request(c.token, 'POST', `/contacts/${encodeURIComponent(contactId)}/tags`, { tags: list });
}

async function addNote(user, contactId, body) {
  const c = creds(user);
  if (!c) return;
  await request(c.token, 'POST', `/contacts/${encodeURIComponent(contactId)}/notes`, { body: clip(body, 60000) });
}

module.exports = { creds, verify, upsertContact, addTags, addNote, splitName };
