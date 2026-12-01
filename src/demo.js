// Public homepage demo: anyone can talk to a fixed sample receptionist in the browser.
// The same key also covers signed-up accounts that have no OpenAI key of their own (browser test calls,
// website drafts, call summaries; never real phone calls). Paid for by DEMO_OPENAI_API_KEY, which is never
// used as the platform fallback key. Spend is estimated from call time and capped by DEMO_BUDGET_USD; once the cap is reached
// the demo switches itself off until the counter is reset.
const crypto = require('crypto');
const store = require('./store');
const S = require('./secrets');
const agents = require('./agents');
const onboarding = require('./onboarding');

const USER_ID = 'usr_public_demo';
const KEY = () => process.env.DEMO_OPENAI_API_KEY || '';
const BUDGET = () => Number(process.env.DEMO_BUDGET_USD) || 2;
// GPT-Live is $0.05/min of session time; the delegate model and the post-call summary are billed on top.
// $0.10/min is a deliberately high estimate so the real bill stays under the cap.
const USD_PER_MIN = () => Number(process.env.DEMO_USD_PER_MIN) || 0.1;
const MAX_MINUTES = () => Number(process.env.DEMO_MAX_MINUTES) || 3;
const MAX_CONCURRENT = () => Number(process.env.DEMO_MAX_CONCURRENT) || 3;
// Calls per hour, counted separately per visitor IP and per signed-up account.
const PER_HOUR = () => Number(process.env.DEMO_CALLS_PER_HOUR) || 3;
// Flat estimates for text-model work billed to the shared key.
const DRAFT_USD = 0.05;
const SUMMARY_USD = 0.01;

let spent = 0; // USD, persisted on the demo user row
const live = new Map(); // demo callId -> startedAt
const hits = new Map(); // 'ip|..' or 'acct|..' -> [timestamps]

function enabled() {
  return !!KEY();
}

// Spend still counts calls in progress, at their worst case (the full max duration).
function committed() {
  return spent + live.size * MAX_MINUTES() * USD_PER_MIN();
}

function status() {
  if (!enabled()) return { available: false, reason: 'off' };
  if (committed() + MAX_MINUTES() * USD_PER_MIN() > BUDGET()) return { available: false, reason: 'budget' };
  if (live.size >= MAX_CONCURRENT()) return { available: false, reason: 'busy' };
  return { available: true, maxMinutes: MAX_MINUTES() };
}

const HOUR = 60 * 60 * 1000;
function recent(key, now) {
  return (hits.get(key) || []).filter((t) => now - t < HOUR);
}

// Checks every limit and, if the call may go ahead, counts it against this IP (and account, for signed-up
// users) and holds a line.
function admit(ip, accountId) {
  const s = status();
  if (!s.available) return s;
  const now = Date.now();
  const keys = [`ip|${ip}`].concat(accountId ? [`acct|${accountId}`] : []);
  if (keys.some((k) => recent(k, now).length >= PER_HOUR())) return { available: false, reason: 'limit' };
  for (const k of keys) hits.set(k, recent(k, now).concat(now));
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < HOUR)) hits.delete(k);
  // Hold the line (and its worst-case spend) from this moment, so simultaneous starts can't overshoot.
  const ticket = `demo_${crypto.randomBytes(6).toString('hex')}`;
  live.set(ticket, now);
  return { ...s, ticket };
}

async function save() {
  try {
    const u = await store.getUser(USER_ID);
    if (u) await store.saveUser({ ...u, data: { ...u.data, demoSpentUsd: spent } });
  } catch (e) {
    console.error('[demo] could not save spend', e.message);
  }
}

async function finish(ticket) {
  const started = live.get(ticket);
  if (started === undefined) return;
  live.delete(ticket);
  // Bill at least 15 s per call (session start-up), rounded up to the second.
  const secs = Math.max(15, Math.ceil((Date.now() - started) / 1000));
  spent += (secs / 60) * USD_PER_MIN();
  console.log(`[demo] ${ticket} ${secs}s, est. spend $${spent.toFixed(3)} of $${BUDGET()}`);
  await save();
}

// Text-model work on the shared key (website draft, call summary). Returns the key, or '' when the
// budget can't cover it.
function chargeKey(kind) {
  const usd = kind === 'draft' ? DRAFT_USD : SUMMARY_USD;
  if (!enabled() || committed() + usd > BUDGET()) return '';
  spent += usd;
  console.log(`[demo] ${kind}, est. spend $${spent.toFixed(3)} of $${BUDGET()}`);
  save();
  return KEY();
}

const MESSAGES = {
  off: 'The free trial line is switched off. Add your OpenAI API key under Credentials to keep testing.',
  budget: 'The free trial minutes are used up. Add your OpenAI API key under Credentials to keep testing.',
  busy: 'All trial lines are busy. Try again in a minute.',
  limit: 'You have used your 3 free test calls for this hour. Try again later, or add your OpenAI API key under Credentials.',
  forbidden: 'This demo only runs on our website.',
};

// Rich, concrete facts so demo callers get real answers (prices, windows, policies) instead of "we'll follow up".
const FACTS = `# Company facts
- Rivera Plumbing & Heating is family owned. Marco Rivera started it in 2009 and still runs it; his daughter Elena manages the office.
- Licensed and insured in Texas, 9 technicians, 4.9 stars from about 1,200 Google reviews.
- Service area: Austin, Round Rock, Cedar Park, Pflugerville, Georgetown and Kyle.

# Prices (say "about" and that the tech confirms on site)
- Service call: $89, waived if we do the repair.
- Drain or toilet clog: from $189. Main sewer line clearing: from $349.
- Leak repair under a sink or behind a toilet: usually $150 to $300.
- Water heater flush: $149. New 50-gallon gas water heater, installed: from $1,650. Tankless: from $3,900.
- Furnace or AC tune-up: $129. Furnace or AC repair diagnostic: $89, waived with the repair.
- After-hours emergency visit: $149 trip fee on top of the repair.

# Booking
- Arrival windows are 2 hours: 8 to 10, 10 to 12, 1 to 3 and 3 to 5, Monday to Friday; Saturday 8 to 10 and 10 to 12.
- Today is usually full; tomorrow and the rest of the week have openings. Offer two windows to choose from.
- Before booking, read back the name, address, problem and window in one sentence, then book it.
- The tech calls about 30 minutes before arriving. Card, cash and checks accepted; financing on installs over $1,000.
- 1-year warranty on labor, manufacturer warranty on parts.
- Comfort Club membership: $14 a month, two tune-ups a year, no service call fees, priority booking.`;

const SHOP = {
  businessName: 'Rivera Plumbing & Heating',
  trade: 'plumbing',
  city: 'Austin, Texas',
  hours: 'Monday to Friday 7 a.m. to 6 p.m., Saturday 8 a.m. to 1 p.m.',
  services: ['Leak repair', 'Water heaters', 'Drain cleaning', 'Furnace repair', 'AC tune-ups'],
  emergencyCell: '+15550100199',
};

// The three homepage scenarios, each its own receptionist so prompts and greetings fit the tab.
const SCENARIOS = {
  routine: {
    id: 'agt_public_demo_routine',
    languages: 'both',
    greeting: 'Good morning, {{company}}, this is {{agent}}. How can I help?',
    note: 'It is a weekday morning. Help with whatever plumbing or heating job they describe: answer price questions from the facts, offer two arrival windows, read the details back and book it.',
  },
  emergency: {
    id: 'agt_public_demo_emergency',
    languages: 'both',
    greeting: "You've reached the {{company}} after-hours line, this is {{agent}}. What's going on?",
    note: 'It is 2 a.m. on a Saturday and the office is closed, but Marco is on call for emergencies. Answer like an after-hours line that still helps. For a real emergency (burst pipe, flooding, sewage backup, gas smell, no heat in freezing weather) stay calm, give one safety step and say you are connecting them to Marco right now. For anything routine, offer the first window on Monday.',
  },
  spanish: {
    id: 'agt_public_demo_spanish',
    languages: 'es',
    greeting: 'Gracias por llamar a {{company}}, le habla {{agent}}. ¿En qué le puedo ayudar?',
    note: 'It is early evening. Speak natural, friendly Latin American Spanish the whole call, unless the caller clearly switches to English. Say prices and times the way a Spanish speaker would. Help them and book a visit just like a routine call.',
  },
};

function agentFor(scenario) {
  return (SCENARIOS[scenario] || SCENARIOS.routine).id;
}

// Creates or refreshes the demo account and receptionists. The account has a random password nobody knows.
async function ensure() {
  if (!enabled()) return;
  let u = await store.getUser(USER_ID);
  const data = { ...(u?.data || {}), name: 'Public demo', accountKind: 'shop', demo: true, openaiKeyEnc: S.encrypt(KEY()) };
  if (process.env.DEMO_RESET_SPEND === '1') data.demoSpentUsd = 0;
  u = await store.saveUser({
    id: USER_ID,
    email: 'public-demo@bookedline.invalid',
    password_hash: u?.password_hash || (await S.hashPassword(crypto.randomBytes(32).toString('hex'))),
    data,
  });
  spent = Number(u.data?.demoSpentUsd) || 0;
  for (const [key, sc] of Object.entries(SCENARIOS)) {
    const patch = onboarding.toAgentPatch({ ...SHOP, languages: sc.languages });
    const agentData = agents.normalize({
      ...patch,
      ...(sc.greeting ? { greeting: sc.greeting } : {}),
      name: `Homepage demo: ${key}`,
      maxMinutes: MAX_MINUTES(),
      knowledge: `${patch.knowledge}\n\n${FACTS}\n\n# This call\nThis is a live demo on the BookedLine website: the caller is a business owner trying you out. Treat them exactly like a real customer and stay in character. Be quick, warm and decisive, like the best front desk person they have ever called. ${sc.note}`,
      rules: `${patch.rules}\nKeep every turn to one or two short sentences.\nIf the caller interrupts, stop and listen.\nNever say you are in a demo unless asked.`,
    });
    await store.saveAgent({ id: sc.id, user_id: USER_ID, data: agentData });
  }
  console.log(`[demo] ready, est. spend $${spent.toFixed(3)} of $${BUDGET()}`);
}

module.exports = { USER_ID, SCENARIOS, agentFor, enabled, status, admit, finish, chargeKey, ensure, MAX_MINUTES, MESSAGES, KEY };
