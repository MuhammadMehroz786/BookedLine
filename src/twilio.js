'use strict';
// Twilio: per-user REST clients built from the user's saved credentials, number setup,
// outbound calls, live-call control (hang up / transfer), TwiML and webhook signature checks.

const twilio = require('twilio');
const { decrypt } = require('./secrets');

function creds(user) {
  const t = user?.data?.twilio || {};
  const authToken = decrypt(t.authTokenEnc);
  return t.accountSid && authToken ? { accountSid: t.accountSid, authToken } : null;
}

function client(user) {
  const c = creds(user);
  if (!c) throw Object.assign(new Error('Connect your Twilio account in Settings first'), { status: 400 });
  return twilio(c.accountSid, c.authToken);
}

// Throws with a readable message if the credentials are wrong.
async function verify(accountSid, authToken) {
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) throw Object.assign(new Error('Account SID should start with "AC" followed by 32 characters'), { status: 400 });
  try {
    const acct = await twilio(accountSid, authToken).api.v2010.accounts(accountSid).fetch();
    return { friendlyName: acct.friendlyName, status: acct.status, type: acct.type };
  } catch (err) {
    throw Object.assign(new Error(err.status === 401 ? 'Twilio rejected these credentials' : `Twilio error: ${err.message}`), { status: 400 });
  }
}

async function listNumbers(user) {
  const list = await client(user).incomingPhoneNumbers.list({ limit: 200 });
  return list.map((n) => ({ sid: n.sid, phoneNumber: n.phoneNumber, friendlyName: n.friendlyName, voiceUrl: n.voiceUrl, voice: n.capabilities?.voice !== false }));
}

// Point a Twilio number's voice webhook at this agent.
async function attachNumber(user, numberSid, base, agentId) {
  const n = await client(user)
    .incomingPhoneNumbers(numberSid)
    .update({
      voiceUrl: `${base}/twilio/voice/${agentId}`,
      voiceMethod: 'POST',
      statusCallback: `${base}/twilio/status/${agentId}`,
      statusCallbackMethod: 'POST',
      smsUrl: `${base}/twilio/sms/${agentId}`,
      smsMethod: 'POST',
    });
  return { sid: n.sid, phoneNumber: n.phoneNumber };
}

// Detach only if the number still points at this agent (don't clobber a number moved elsewhere).
async function detachNumber(user, numberSid, base, agentId) {
  const c = client(user);
  const n = await c.incomingPhoneNumbers(numberSid).fetch();
  if (n.voiceUrl !== `${base}/twilio/voice/${agentId}`) return false;
  await c.incomingPhoneNumbers(numberSid).update({ voiceUrl: '', statusCallback: '', smsUrl: '' });
  return true;
}

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]);
}

function streamTwiml(wsUrl, params) {
  const p = Object.entries(params)
    .map(([k, v]) => `<Parameter name="${xmlEscape(k)}" value="${xmlEscape(v)}"/>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${xmlEscape(wsUrl)}">${p}</Stream></Connect></Response>`;
}

function sayTwiml(text) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${xmlEscape(text)}</Say><Hangup/></Response>`;
}

async function placeCall(user, { from, to, twiml, statusCallback, timeLimitSec, amdCallback }) {
  const opts = {
    from,
    to,
    twiml,
    statusCallback,
    statusCallbackMethod: 'POST',
    statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    timeLimit: timeLimitSec,
  };
  // Voicemail detection runs alongside the call; the result arrives at amdCallback while the agent talks.
  if (amdCallback) Object.assign(opts, { machineDetection: 'DetectMessageEnd', asyncAmd: 'true', asyncAmdStatusCallback: amdCallback, asyncAmdStatusCallbackMethod: 'POST' });
  const call = await client(user).calls.create(opts);
  return call.sid;
}

// Dual-channel recording of a call already in progress (caller and agent on separate channels).
async function startRecording(user, callSid, statusCallback) {
  const rec = await client(user).calls(callSid).recordings.create({
    recordingChannels: 'dual',
    recordingStatusCallback: statusCallback,
    recordingStatusCallbackEvent: ['completed'],
    recordingStatusCallbackMethod: 'POST',
  });
  return rec.sid;
}

// Streams a recording's MP3 (Twilio keeps it behind the account's credentials).
async function fetchRecording(user, recordingSid) {
  const c = creds(user);
  if (!c || !/^RE[0-9a-f]{32}$/i.test(recordingSid)) throw new Error('Recording not available');
  const auth = Buffer.from(`${c.accountSid}:${c.authToken}`).toString('base64');
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}/Recordings/${recordingSid}.mp3`, { headers: { authorization: `Basic ${auth}` } });
  if (!r.ok) throw new Error(`Twilio returned ${r.status}`);
  return r;
}

async function sendSms(user, { from, to, body }) {
  const c = creds(user);
  if (!c) return { ok: false, skipped: 'no_twilio' };
  if (!from || !to || !body) return { ok: false, skipped: 'incomplete' };
  if (process.env.SMS_MOCK === '1') {
    return { ok: true, mocked: true, sid: `SM${Date.now().toString(36)}`, from, to, body };
  }
  const msg = await client(user).messages.create({ from, to, body });
  return { ok: true, sid: msg.sid, from, to, body };
}

async function hangup(user, callSid) {
  await client(user).calls(callSid).update({ status: 'completed' });
}

// Dial one transfer target. whisperUrl is played to the person answering before they are connected
// (who is calling and why); actionUrl decides what happens if they don't pick up (next backup number).
function dialTwiml(number, { callerId, whisperUrl, actionUrl, intro = 'Connecting you now.' } = {}) {
  const attrs = [callerId ? `callerId="${xmlEscape(callerId)}"` : '', actionUrl ? `action="${xmlEscape(actionUrl)}" timeout="20"` : ''].filter(Boolean).join(' ');
  const num = whisperUrl ? `<Number url="${xmlEscape(whisperUrl)}">${xmlEscape(number)}</Number>` : xmlEscape(number);
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${intro ? `<Say>${xmlEscape(intro)}</Say>` : ''}<Dial${attrs ? ' ' + attrs : ''}>${num}</Dial></Response>`;
}

async function transfer(user, callSid, number, callerId, opts = {}) {
  await client(user)
    .calls(callSid)
    .update({ twiml: dialTwiml(number, { callerId, ...opts }) });
}

// Verify X-Twilio-Signature against the user's auth token and the public URL Twilio called.
function validRequest(user, req, publicUrl) {
  if (process.env.TWILIO_SKIP_SIGNATURE === '1') return true;
  const c = creds(user);
  const sig = req.get('x-twilio-signature');
  if (!c || !sig) return false;
  return twilio.validateRequest(c.authToken, sig, publicUrl, req.body || {});
}

module.exports = { creds, client, verify, listNumbers, attachNumber, detachNumber, streamTwiml, sayTwiml, placeCall, startRecording, fetchRecording, sendSms, hangup, transfer, dialTwiml, xmlEscape, validRequest };
