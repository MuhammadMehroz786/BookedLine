'use strict';
// Agency and shop accounts. Shops are users. An agency admin can open one of
// their shops; platform Twilio and OpenAI keys live on the agency and fill in
// only when the shop has not saved its own.

const store = require('./store');
const tw = require('./twilio');
const { decrypt } = require('./secrets');

function roleOf(user) {
  const role = user?.data?.role;
  if (role === 'agency_admin' || role === 'shop_user') return role;
  return 'shop_user';
}

function isAgency(user) {
  return roleOf(user) === 'agency_admin';
}

async function agencyFor(user) {
  const id = user?.data?.agencyId;
  if (!id) return null;
  const agency = await store.getUser(id);
  return agency && isAgency(agency) ? agency : null;
}

// Copy of `user` with the agency's Twilio and OpenAI credentials filled in
// where the shop left them blank. Nothing is written back to the shop.
async function withPlatformKeys(user) {
  if (!user) return user;
  const ownTwilio = !!tw.creds(user);
  const ownKey = !!decrypt(user.data?.openaiKeyEnc);
  if (ownTwilio && ownKey) return user;
  const agency = await agencyFor(user);
  if (!agency) return user;
  const data = { ...user.data };
  if (!ownTwilio && agency.data?.twilio) data.twilio = agency.data.twilio;
  if (!ownKey && agency.data?.openaiKeyEnc) data.openaiKeyEnc = agency.data.openaiKeyEnc;
  return { ...user, data };
}

function appHostname() {
  try {
    return new URL(process.env.PUBLIC_BASE_URL).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Hostnames an agency may claim. Rejects localhost and this app's own host so
// a brand setting cannot take over the BookedLine marketing site.
function normalizeDomain(raw) {
  let s = String(raw || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(s)) return '';
  if (s === 'localhost' || s.endsWith('.localhost') || s === '127.0.0.1') return '';
  const app = appHostname();
  if (app && s === app) return '';
  return s;
}

module.exports = { roleOf, isAgency, agencyFor, withPlatformKeys, normalizeDomain, appHostname };
