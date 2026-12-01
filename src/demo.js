// Public homepage demo: anyone can talk to a fixed sample receptionist in the browser.
// Paid for by DEMO_OPENAI_API_KEY, which is stored only on the demo account (never used as the platform
// fallback key). Spend is estimated from call time and capped by DEMO_BUDGET_USD; once the cap is reached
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
const MAX_CONCURRENT = () => Number(process.env.DEMO_MAX_CONCURRENT) || 2;
const PER_IP_HOUR = () => Number(process.env.DEMO_CALLS_PER_IP_HOUR) || 2;

let spent = 0; // USD, persisted on the demo user row
const live = new Map(); // demo callId -> startedAt
const ipHits = new Map(); // ip -> [timestamps]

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

// Checks every limit and, if the call may go ahead, counts it against this IP.
function admit(ip) {
  const s = status();
  if (!s.available) return s;
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const arr = (ipHits.get(ip) || []).filter((t) => now - t < hour);
  if (arr.length >= PER_IP_HOUR()) return { available: false, reason: 'limit' };
  arr.push(now);
  ipHits.set(ip, arr);
  if (ipHits.size > 5000) for (const [k, v] of ipHits) if (!v.some((t) => now - t < hour)) ipHits.delete(k);
  // Hold the line (and its worst-case spend) from this moment, so simultaneous starts can't overshoot.
  const ticket = `demo_${crypto.randomBytes(6).toString('hex')}`;
  live.set(ticket, now);
  return { ...s, ticket };
}

async function finish(ticket) {
  const started = live.get(ticket);
  if (started === undefined) return;
  live.delete(ticket);
  // Bill at least 15 s per call (session start-up), rounded up to the second.
  const secs = Math.max(15, Math.ceil((Date.now() - started) / 1000));
  spent += (secs / 60) * USD_PER_MIN();
  console.log(`[demo] ${ticket} ${secs}s, est. spend $${spent.toFixed(3)} of $${BUDGET()}`);
  try {
    const u = await store.getUser(USER_ID);
    if (u) await store.saveUser({ ...u, data: { ...u.data, demoSpentUsd: spent } });
  } catch (e) {
    console.error('[demo] could not save spend', e.message);
  }
}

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
    note: 'Play along with whatever routine plumbing or heating job they describe and book it into a window that suits them.',
  },
  emergency: {
    id: 'agt_public_demo_emergency',
    languages: 'both',
    note: 'Pretend it is 2 a.m. on a Saturday and the shop is closed. If they describe an emergency, it is transferred to the owner.',
  },
  spanish: {
    id: 'agt_public_demo_spanish',
    languages: 'es',
    greeting: 'Gracias por llamar a {{company}}, le habla {{agent}}. ¿En qué le puedo ayudar?',
    note: 'The caller wants to hear the Spanish receptionist. Speak Spanish unless they clearly switch to English.',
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
      knowledge: `${patch.knowledge}\nThis is a live demo on the BookedLine website. The caller is trying the receptionist out. ${sc.note}`,
    });
    await store.saveAgent({ id: sc.id, user_id: USER_ID, data: agentData });
  }
  console.log(`[demo] ready, est. spend $${spent.toFixed(3)} of $${BUDGET()}`);
}

module.exports = { USER_ID, SCENARIOS, agentFor, enabled, status, admit, finish, ensure, MAX_MINUTES };
