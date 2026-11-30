'use strict';
// Shop-number SMS: missed-call text-back and the owner job summary.
// TWILIO_MOCK=1 records messages in `outbox` and does not call Twilio.

const tw = require('./twilio');
const store = require('./store');
const { toE164 } = require('./phones');

const outbox = [];

// Twilio terminal statuses that mean the caller never reached the receptionist.
// `canceled` (caller hung up before answer) is treated as abandoned. There is no hours gate.
const MISSED = {
  'no-answer': 'no-answer',
  busy: 'busy',
  failed: 'failed',
  canceled: 'abandoned',
  cancelled: 'abandoned',
  abandoned: 'abandoned',
};

function missedKind(status, call) {
  const d = call?.data || {};
  if (d.direction !== 'inbound' || d.startedAt || !d.from) return null;
  if (MISSED[status]) return MISSED[status];
  // A call Twilio marks completed, but that never reached the receptionist (busy message, or the
  // caller hung up during connect), is an abandoned call. The sender re-checks startedAt after a
  // short delay so a real conversation is not texted.
  if (status === 'completed') return 'abandoned';
  return null;
}

function isYes(body) {
  const folded = String(body || '').normalize('NFD').replace(/\p{M}/gu, '');
  return /^\s*(yes|si|confirm|confirmed)\s*[.!]?\s*$/i.test(folded);
}

function missedBody(company) {
  const name = company || 'the shop';
  return `Sorry we missed your call at ${name}. Lo sentimos, no pudimos contestar. Reply here or call back and we'll get you scheduled.`;
}

function ownerJobBody({ company, name, problem, address, window, jobberOk }) {
  const who = company || 'BookedLine';
  const lead = jobberOk ? `${who}: new Jobber request.` : `${who}: new job request (Jobber was not updated).`;
  return `${lead} ${name} — ${problem}. ${address}. Window: ${window}. Reply YES to confirm.`.slice(0, 640);
}

async function sendSms(user, { from, to, body }) {
  const toNum = toE164(to) || to;
  const fromNum = toE164(from) || from;
  if (!fromNum || !toNum) throw new Error('SMS needs a from and to number');
  if (!body) throw new Error('SMS body is empty');
  if (process.env.TWILIO_MOCK === '1') {
    const msg = { sid: 'SM' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), from: fromNum, to: toNum, body, at: new Date().toISOString() };
    outbox.push(msg);
    return msg;
  }
  const sent = await tw.client(user).messages.create({ from: fromNum, to: toNum, body });
  return { sid: sent.sid, from: fromNum, to: toNum, body };
}

// Claim the call, wait briefly so a late "answered" status can cancel the text, then send once.
function scheduleMissedText({ user, agent, call, reason }) {
  const delay = Number(process.env.MISSED_TEXT_DELAY_MS || 1500);
  store.claimCallFlag(call.id, 'missedTextAt', new Date().toISOString()).then((claimed) => {
    if (!claimed) return;
    setTimeout(async () => {
      try {
        const fresh = await store.getCall(call.id);
        if (!fresh || fresh.data?.startedAt || fresh.data?.missedTextSid) return;
        const to = fresh.data.from;
        const from = agent.data.phoneNumber || fresh.data.to;
        const body = missedBody(agent.data.company);
        const msg = await sendSms(user, { from, to, body });
        await store.patchCallData(call.id, { missedTextSid: msg.sid, missedTextReason: reason, missedTextTo: msg.to });
      } catch (err) {
        console.warn('[sms] missed-call text failed', err.message);
        await store.patchCallData(call.id, { missedTextError: String(err.message || err).slice(0, 300) }).catch(() => {});
      }
    }, delay);
  }).catch((err) => console.warn('[sms] missed-call claim failed', err.message));
}

module.exports = { outbox, missedKind, isYes, missedBody, ownerJobBody, sendSms, scheduleMissedText };
