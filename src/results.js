// Outcome numbers for a shop: what the receptionist actually did for the business over a period.
// Shared by the shop's Today page and the agency's client list.
const store = require('./store');
const agents = require('./agents');

const DAY = 24 * 60 * 60 * 1000;

// Outside 7 a.m. to 6 p.m., or on a weekend (shop-local time is unknown, so the server's clock is used).
function afterHours(iso) {
  const d = new Date(iso);
  const h = d.getHours();
  const wd = d.getDay();
  return wd === 0 || wd === 6 || h < 7 || h >= 18;
}

async function forUser(userId, { days = 30 } = {}) {
  const since = Date.now() - days * DAY;
  const inRange = (r) => Date.parse(r.created_at) >= since;
  const [callRows, bookingRows, messageRows, agentRows] = await Promise.all([
    store.listCalls(userId, { limit: 2000 }),
    store.listBookings(userId, { limit: 1000 }),
    store.listMessages(userId, { limit: 1000 }),
    store.listAgents(userId),
  ]);
  const calls = callRows.filter(inRange).filter((c) => c.data?.direction !== 'web');
  const spam = calls.filter((c) => c.data?.blocked || c.data?.spam);
  const real = calls.filter((c) => !(c.data?.blocked || c.data?.spam));
  const inbound = real.filter((c) => c.data?.direction === 'inbound');
  const answered = inbound.filter((c) => c.data?.startedAt);
  const missed = inbound.filter((c) => !c.data?.startedAt && c.data?.endedAt);
  const bookings = bookingRows.filter(inRange).filter((b) => ['pending', 'confirmed'].includes(b.data?.status || 'pending'));
  const confirmed = bookings.filter((b) => b.data?.status === 'confirmed');
  const emergencies = real.filter((c) => c.data?.emergency);
  const transferMissed = real.filter((c) => c.data?.transferMissed);
  const textBacks = messageRows.filter(inRange).filter((m) => m.data?.kind === 'missed_call' && ['sent', 'mocked'].includes(m.data?.status));
  const avgJob = Math.max(0, ...agentRows.map((a) => agents.normalize(a.data).avgJobValue || 0));
  const talked = answered.filter((c) => c.data?.durationSec);
  const outcomes = {};
  for (const c of answered) {
    const o = c.data?.analysis?.outcome;
    if (o) outcomes[o] = (outcomes[o] || 0) + 1;
  }
  return {
    days,
    calls: real.length,
    answered: answered.length,
    answerRate: inbound.length ? answered.length / inbound.length : null,
    afterHours: answered.filter((c) => afterHours(c.data.startedAt)).length,
    booked: bookings.length,
    confirmed: confirmed.length,
    bookingRate: answered.length ? Math.min(1, bookings.length / answered.length) : null,
    avgJobValue: avgJob || null,
    bookedRevenue: avgJob ? bookings.length * avgJob : null,
    emergencies: emergencies.length,
    transferMissed: transferMissed.length,
    missedCalls: missed.length,
    textBacks: textBacks.length,
    spamBlocked: spam.length,
    spanish: answered.filter((c) => c.data?.language === 'es').length,
    avgDurationSec: talked.length ? Math.round(talked.reduce((s, c) => s + c.data.durationSec, 0) / talked.length) : null,
    outcomes,
  };
}

module.exports = { forUser, afterHours };
