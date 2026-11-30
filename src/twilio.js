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

function messageTwiml(text) {
  if (!text) return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${xmlEscape(text)}</Message></Response>`;
}

// TWILIO_MOCK=1 records call-control actions and skips the Twilio REST API (smoke tests).
const mockLog = [];

async function placeCall(user, { from, to, twiml, statusCallback, timeLimitSec }) {
  const call = await client(user).calls.create({
    from,
    to,
    twiml,
    statusCallback,
    statusCallbackMethod: 'POST',
    statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    timeLimit: timeLimitSec,
  });
  return call.sid;
}

async function hangup(user, callSid) {
  if (process.env.TWILIO_MOCK === '1') {
    mockLog.push({ type: 'hangup', callSid });
    return;
  }
  await client(user).calls(callSid).update({ status: 'completed' });
}

async function transfer(user, callSid, number, callerId, opts = {}) {
  const say = opts.say || 'Connecting you now.';
  if (process.env.TWILIO_MOCK === '1') {
    mockLog.push({ type: 'transfer', callSid, number, callerId, say });
    return;
  }
  const dial = callerId ? `<Dial callerId="${xmlEscape(callerId)}">` : '<Dial>';
  await client(user)
    .calls(callSid)
    .update({ twiml: `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${xmlEscape(say)}</Say>${dial}${xmlEscape(number)}</Dial></Response>` });
}

// Verify X-Twilio-Signature against the user's auth token and the public URL Twilio called.
function validRequest(user, req, publicUrl) {
  if (process.env.TWILIO_SKIP_SIGNATURE === '1') return true;
  const c = creds(user);
  const sig = req.get('x-twilio-signature');
  if (!c || !sig) return false;
  return twilio.validateRequest(c.authToken, sig, publicUrl, req.body || {});
}

module.exports = { creds, client, verify, listNumbers, attachNumber, detachNumber, streamTwiml, sayTwiml, messageTwiml, placeCall, hangup, transfer, validRequest, mockLog };
