'use strict';
// Routine Jobber booking and the owner's YES confirmation. Emergencies never reach this as a booking.

const store = require('./store');
const calls = require('./calls');
const jobber = require('./jobber');
const sms = require('./sms');
const { toE164, samePhone } = require('./phones');
const { clip, str } = require('./util');

async function create({ user, config, call, args }) {
  const name = clip(str(args.name), 120);
  const phone = toE164(args.phone) || clip(str(args.phone), 20);
  const address = clip(str(args.address), 200);
  const problem = clip(str(args.problem), 300);
  const window = clip(str(args.window), 120);
  if (!name || !phone || !address || !problem || !window) {
    return { ok: false, error: 'Need the caller name, phone, service address, problem, and time window before booking.' };
  }
  const owner = (await store.getUser(user.id)) || user;
  let result = { ok: false, error: 'Jobber is not connected' };
  if (jobber.connected(owner)) {
    try {
      result = await jobber.book(owner, { name, phone, address, problem, window });
    } catch (err) {
      result = { ok: false, error: err.message };
    }
  }
  const booking = {
    status: 'pending_owner',
    name,
    phone,
    address,
    problem,
    window,
    clientId: result.clientId || '',
    propertyId: result.propertyId || '',
    requestId: result.requestId || '',
    createdClient: !!result.createdClient,
    jobberOk: !!result.ok,
    error: result.ok ? '' : result.error || '',
    ownerPhone: config.transferNumber || '',
    createdAt: new Date().toISOString(),
  };
  const from = config.phoneNumber || call.data?.to || '';
  if (config.transferNumber && from) {
    try {
      const msg = await sms.sendSms(owner, {
        from,
        to: config.transferNumber,
        body: sms.ownerJobBody({ company: config.company, name, problem, address, window, jobberOk: booking.jobberOk }),
      });
      booking.ownerSmsSid = msg.sid;
    } catch (err) {
      booking.smsError = clip(err.message, 300);
    }
  } else if (!config.transferNumber) {
    booking.smsError = 'No owner number to text';
  } else {
    booking.smsError = 'No shop number to text from';
  }
  await calls.patchCall(call.id, { booking });
  const note = booking.jobberOk
    ? 'Request saved in Jobber. The owner was texted to reply YES to confirm the window. Tell the caller it is requested, not final, until the owner confirms.'
    : `The visit was recorded, but Jobber was not updated (${booking.error}). ${booking.ownerSmsSid ? 'The owner was still texted.' : ''}`.trim();
  return {
    ok: !!booking.jobberOk,
    note,
    saved: { name, phone, reason: problem, notes: `${address}; ${window}` },
  };
}

async function handleSms({ user, agent, from, body }) {
  const cfg = require('./agents').normalize(agent.data);
  if (!samePhone(from, cfg.transferNumber)) return 'Thanks, we got your message and will follow up shortly.';
  if (!sms.isYes(body)) return 'Reply YES to confirm the latest job request.';
  const latest = await store.latestBookingCall(agent.id);
  const current = latest?.data?.booking;
  if (!current) return 'No job is waiting for confirmation.';
  if (current.status === 'confirmed') return `Already confirmed. ${current.name} is booked for ${current.window}.`;
  if (current.status === 'confirming') return 'Confirmation is already in progress.';
  const claimed = await store.claimBookingConfirm(latest.id);
  if (!claimed) return 'No job is waiting for confirmation.';
  const owner = (await store.getUser(user.id)) || user;
  let result;
  try {
    result = await jobber.confirm(owner, claimed.data.booking);
  } catch (err) {
    result = { ok: false, error: err.message };
  }
  if (!result.ok) {
    await calls.patchCall(latest.id, { booking: { ...claimed.data.booking, status: 'pending_owner', error: clip(result.error || 'confirm failed', 300) } });
    return `Could not confirm in Jobber yet (${result.error || 'unknown error'}). Reply YES to try again.`;
  }
  await calls.patchCall(latest.id, {
    booking: {
      ...claimed.data.booking,
      status: 'confirmed',
      clientId: result.clientId || claimed.data.booking.clientId,
      propertyId: result.propertyId || claimed.data.booking.propertyId,
      requestId: result.requestId || claimed.data.booking.requestId,
      jobId: result.jobId || '',
      jobNumber: result.jobNumber || '',
      confirmedAt: new Date().toISOString(),
      error: '',
    },
  });
  return `Confirmed. ${claimed.data.booking.name} is booked for ${claimed.data.booking.window}.`;
}

module.exports = { create, handleSms };
