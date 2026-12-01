'use strict';
// Books a routine visit, texts the owner, and confirms the visit when they
// reply YES. Jobber is called when the shop has connected it; otherwise the
// booking is stored and marked as a mock so a demo still runs.

const store = require('./store');
const jobber = require('./jobber');
const sms = require('./sms');
const brand = require('./brand');
const accounts = require('./accounts');
const { uid, str, clip } = require('./util');
const { toE164 } = require('./forms');

function cleanDetails(input = {}) {
  return {
    clientName: clip(str(input.name || input.clientName), 120),
    phone: toE164(input.phone || '', '+1'),
    address: clip(str(input.address), 200),
    problem: clip(str(input.problem), 500),
    window: clip(str(input.window), 120),
  };
}

async function bookJob({ user, agent, call, details }) {
  const d = cleanDetails(details);
  if (!d.clientName || !d.phone || !d.problem) {
    throw Object.assign(new Error('A booking needs the caller name, phone number and what they need done'), { status: 400 });
  }
  const ownerPhone = agent?.data?.emergencyCell || user.data?.onboarding?.emergencyCell || '';
  const agency = await accounts.agencyFor(user);
  const view = brand.forViewer({ user, agency, actingAsShop: !!agency });
  let remote;
  try {
    remote = await jobber.createBooking(user, { ...d, name: d.clientName }, (updated) => store.saveUser(updated));
  } catch (err) {
    remote = { mocked: false, error: clip(err.message, 400), confirmed: false, kind: 'job' };
  }
  const email = brand.bookingEmail({
    brand: view,
    company: agent?.data?.company || user.data?.onboarding?.businessName || '',
    booking: { data: d },
  });
  const row = await store.saveBooking({
    id: uid('book_'),
    user_id: user.id,
    data: {
      ...d,
      agentId: agent?.id || '',
      callId: call?.id || '',
      ownerPhone,
      status: remote.error ? 'needs_attention' : 'pending',
      jobber: remote,
      email,
      createdAt: new Date().toISOString(),
    },
  });
  if (!remote.error) await sms.sendJobSummary({ user, agent, booking: row });
  return row;
}

async function confirmBooking(booking, { user, agent }) {
  if (!booking || booking.data?.status === 'confirmed') return booking;
  let remote = booking.data.jobber || {};
  try {
    remote = await jobber.confirmBooking(user, remote, (updated) => store.saveUser(updated));
  } catch (err) {
    remote = { ...remote, confirmed: true, confirmError: clip(err.message, 300) };
  }
  const saved = await store.patchBookingData(booking.id, {
    status: 'confirmed',
    confirmedAt: new Date().toISOString(),
    jobber: remote,
  });
  const company = agent?.data?.company || user.data?.onboarding?.businessName || '';
  const agency = await accounts.agencyFor(user);
  const view = brand.forViewer({ user, agency, actingAsShop: !!agency });
  const who = view.hidePlatform ? view.name : company || 'your shop';
  await sms.deliver({
    user,
    from: agent?.data?.phoneNumber || '',
    to: booking.data.ownerPhone || '',
    body: `${who}: Confirmed. ${booking.data.clientName || 'The customer'} is set for ${booking.data.window || 'the time they asked for'}.`,
    kind: 'confirm',
    relatedId: booking.id,
  });
  return saved;
}

async function handleInboundSms({ user, agent, from, to, body }) {
  await sms.record(user, { direction: 'inbound', from, to: agent?.data?.phoneNumber || to || '', body: clip(str(body), 640), kind: 'inbound', status: 'received' });
  const owner = agent?.data?.emergencyCell || user.data?.onboarding?.emergencyCell || '';
  // Anyone but the owner is a customer: the receptionist answers them by text.
  if (!sms.samePhone(from, owner)) {
    // Answered in the background: the model can take longer than Twilio waits for the webhook.
    const ai = agent
      ? require('./texting')
          .handleCustomerText({ owner: user, agent, from, to, body })
          .then((r) => { if (process.env.TEXT_LOG === '1') console.log('[texting]', from, JSON.stringify(r)); return r; })
          .catch((err) => ({ replied: false, reason: 'error', error: err.message }))
      : Promise.resolve({ replied: false, reason: 'no_agent' });
    return { confirmed: false, reason: 'customer', ai };
  }
  if (!sms.isYes(body)) return { confirmed: false, reason: 'not_yes' };
  const pending = await store.latestPendingBooking(user.id);
  if (!pending) return { confirmed: false, reason: 'nothing_pending' };
  const booking = await confirmBooking(pending, { user, agent });
  return { confirmed: true, booking };
}

module.exports = { cleanDetails, bookJob, confirmBooking, handleInboundSms };
