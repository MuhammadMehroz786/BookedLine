'use strict';
// Texts on the shop's Twilio number: missed-call text-back, a job summary to
// the owner, and the owner's YES reply. Messages are stored even when Twilio
// is not connected, so the flow can be reviewed without sending anything.

const store = require('./store');
const tw = require('./twilio');
const accounts = require('./accounts');
const brand = require('./brand');
const { uid, clip } = require('./util');

const MISSED_STATUSES = new Set(['busy', 'no-answer', 'failed', 'canceled']);

function samePhone(a, b) {
  const da = String(a || '').replace(/\D/g, '');
  const db = String(b || '').replace(/\D/g, '');
  if (!da || !db) return false;
  return da === db || da.slice(-10) === db.slice(-10);
}

function isYes(body) {
  const s = String(body || '')
    .trim()
    .replace(/[!.,]+$/g, '')
    .toLowerCase();
  return /^(yes|y|si|sí|confirm|confirmed)$/i.test(s);
}

function isMissed(call, status) {
  if (call?.data?.direction && call.data.direction !== 'inbound') return false;
  if (call?.data?.blocked || call?.data?.spam) return false; // never text spam or blocked callers
  if (MISSED_STATUSES.has(status)) return true;
  return status === 'completed' && !call?.data?.startedAt;
}

async function record(user, data) {
  return store.saveMessage({
    id: uid('msg_'),
    user_id: user.id,
    data: { ...data, at: new Date().toISOString() },
  });
}

async function deliver({ user, from, to, body, kind, relatedId }) {
  const text = clip(body, 640);
  if (!from || !to || !text) {
    return record(user, { direction: 'outbound', from: from || '', to: to || '', body: text, kind, relatedId: relatedId || null, status: 'skipped', error: 'Missing the shop number or the destination' });
  }
  const platform = await accounts.withPlatformKeys(user);
  let result;
  try {
    result = await tw.sendSms(platform, { from, to, body: text });
  } catch (err) {
    result = { ok: false, error: err.message };
  }
  const status = result.ok ? (result.mocked ? 'mocked' : 'sent') : result.skipped || 'failed';
  return record(user, {
    direction: 'outbound',
    from,
    to,
    body: text,
    kind,
    relatedId: relatedId || null,
    status,
    sid: result.sid || null,
    error: result.error || null,
  });
}

async function missedCallText({ user, agent, call }) {
  const agency = await accounts.agencyFor(user);
  const who = brand.signature(brand.forViewer({ user, agency, actingAsShop: !!agency }), agent?.data?.company || user.data?.onboarding?.businessName || '');
  const caller = call.data?.from || '';
  const shopNumber = agent?.data?.phoneNumber || call.data?.to || '';
  const body = `Sorry we missed your call to ${who}. Reply with what you need and we will get back to you. If this is an emergency (no heat or a burst pipe), call again and we will transfer you to the owner right away.`;
  return deliver({ user, from: shopNumber, to: caller, body, kind: 'missed_call', relatedId: call.id });
}

async function onCallStatus({ call, status, user, agent }) {
  if (!call || !isMissed(call, status)) return null;
  const claimed = await store.claimCallFlag(call.id, 'missedTextAt', new Date().toISOString());
  if (!claimed) return null;
  return missedCallText({ user, agent, call });
}

function jobSummaryBody({ brandName, company, booking }) {
  const d = booking.data || {};
  const who = brandName || company || 'Your shop';
  return `${who}: New job for ${company || 'your shop'}. ${d.clientName || 'A caller'} — ${d.problem || 'service visit'}. Address: ${d.address || 'not given'}. Window: ${d.window || 'not given'}. Reply YES to confirm.`;
}

async function sendJobSummary({ user, agent, booking }) {
  const agency = await accounts.agencyFor(user);
  const view = brand.forViewer({ user, agency, actingAsShop: !!agency });
  const company = agent?.data?.company || user.data?.onboarding?.businessName || '';
  const to = booking.data?.ownerPhone || agent?.data?.emergencyCell || user.data?.onboarding?.emergencyCell || '';
  const from = agent?.data?.phoneNumber || '';
  const body = jobSummaryBody({ brandName: view.hidePlatform ? view.name : '', company, booking });
  if (view.hidePlatform && /\bBookedLine\b/.test(body)) {
    throw new Error('White-label SMS included the platform name');
  }
  return deliver({ user, from, to, body, kind: 'job_summary', relatedId: booking.id });
}

module.exports = { samePhone, isYes, isMissed, deliver, onCallStatus, sendJobSummary, jobSummaryBody, record };
