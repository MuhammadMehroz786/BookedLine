'use strict';
// Two-way AI texting: when a customer texts the shop's number, the receptionist answers by text with the
// same knowledge as on the phone, books routine visits, and alerts the owner straight away about
// emergencies. Uses the shop's own (or agency) OpenAI key; the free trial key never pays for real texts.

const store = require('./store');
const sms = require('./sms');
const llm = require('./llm');
const live = require('./live');
const agents = require('./agents');
const accounts = require('./accounts');
const emergency = require('./emergency');
const { clip, str } = require('./util');

const PER_NUMBER_DAY = 15; // AI replies to one customer per day
const PER_SHOP_DAY = 300; // AI replies per shop per day
const DAY = 24 * 60 * 60 * 1000;
const KEYWORDS = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|start|unstop|help|info)\s*$/i;

const REPLY_SCHEMA = llm.S.obj({
  reply: llm.S.str('The text message to send back: plain text, 1 to 3 short sentences, no emojis'),
  booking: llm.S.obj(
    {
      ready: llm.S.bool('True only when name, address, problem and a time window are all known and the customer agreed to the visit'),
      name: llm.S.str('Customer name, empty if unknown'),
      address: llm.S.str('Service address, empty if unknown'),
      problem: llm.S.str('What needs doing, empty if unknown'),
      window: llm.S.str('Agreed arrival window, empty if not agreed'),
    },
    'Visit details gathered so far',
  ),
});

function systemPrompt(a, { alreadyBooked }) {
  return [
    `You are ${a.agentName}, texting customers for ${a.company}. You are ${agents.roleDesc(a)}.`,
    a.languages === 'es' ? 'Text in Spanish.' : 'Reply in the language the customer writes in (English or Spanish).',
    '',
    '# How to text',
    '- This is SMS: 1 to 3 short sentences, plain text, friendly and direct. No emojis, no lists, no links.',
    '- Ask for one thing at a time. Never repeat a question they already answered.',
    '- Only state facts from the business knowledge. Never invent prices, availability or policies; if unsure, say the team will confirm.',
    '- For a visit, collect: name, service address, the problem, and an arrival window. Offer two windows that fit the business hours.',
    '- When you have everything and they agree, set booking.ready to true and say the request is booked and the owner will confirm by text.',
    alreadyBooked ? '- A visit is already booked for this customer in this conversation. Do not book it again; help with anything else.' : '',
    '- Emergencies (burst pipe, flooding, sewage, gas smell, no heat in cold weather, carbon monoxide) are handled by the system: if they mention one, tell them the owner has been alerted and will call right away, and give one safety step.',
    '',
    a.businessHours ? `# Business hours\n${a.businessHours}\n` : '',
    a.rules ? `# Rules from the business (always follow)\n${a.rules}\n` : '',
    '# Business knowledge',
    a.knowledge || `(No extra knowledge. You represent ${a.company}.)`,
  ]
    .filter((l) => l !== '')
    .join('\n');
}

async function thread(userId, customer) {
  const all = await store.listMessages(userId, { limit: 500 });
  return all
    .filter((m) => sms.samePhone(m.data?.direction === 'inbound' ? m.data?.from : m.data?.to, customer))
    .filter((m) => ['inbound', 'ai_reply', 'missed_call', 'text_emergency_reply'].includes(m.data?.kind))
    .sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at));
}

/**
 * Handles one customer text. Returns { replied, reason } for logs and tests.
 */
async function handleCustomerText({ owner, agent, from, to, body }) {
  const a = agents.normalize(agent.data);
  const shopNumber = a.phoneNumber || to; // the number the customer texted
  if (!a.aiTexting) return { replied: false, reason: 'off' };
  if (!shopNumber || !from) return { replied: false, reason: 'no_number' };
  if (KEYWORDS.test(body)) return { replied: false, reason: 'keyword' }; // Twilio handles STOP/HELP itself
  if (agents.phoneList(a.blockedNumbers, 500).includes(from.replace(/[\s().-]/g, ''))) return { replied: false, reason: 'blocked' };

  const platform = await accounts.withPlatformKeys(owner);
  const apiKey = live.openaiKeyFor(platform);
  if (!apiKey && !llm.isMock()) return { replied: false, reason: 'no_key' };

  const history = await thread(owner.id, from);
  const now = Date.now();
  const sentToday = history.filter((m) => m.data?.kind === 'ai_reply' && now - Date.parse(m.created_at) < DAY).length;
  if (sentToday >= PER_NUMBER_DAY) return { replied: false, reason: 'number_limit' };
  const shopToday = (await store.listMessages(owner.id, { limit: 1000 })).filter((m) => m.data?.kind === 'ai_reply' && now - Date.parse(m.created_at) < DAY).length;
  if (shopToday >= PER_SHOP_DAY) return { replied: false, reason: 'shop_limit' };

  // Emergencies never wait for the model: alert the owner first.
  const hit = (a.emergencyTransfer || a.trade || a.role === 'plumber' || a.role === 'hvac') && emergency.match(body);
  const ownerCell = a.emergencyCell || a.transferNumber;
  if (hit && ownerCell) {
    await sms.deliver({ user: owner, from: shopNumber, to: ownerCell, kind: 'text_emergency', body: `URGENT text from ${from}: "${clip(body, 300)}" Call them back now.` });
  }

  const alreadyBooked = history.some((m) => m.data?.kind === 'ai_reply' && String(m.data?.relatedId || '').startsWith('book_'));
  const messages = history.slice(-12).map((m) => ({ role: m.data?.direction === 'inbound' ? 'user' : 'assistant', content: clip(str(m.data?.body), 640) }));
  if (!messages.length || messages[messages.length - 1].content !== clip(body, 640)) messages.push({ role: 'user', content: clip(body, 640) });

  let out;
  try {
    out = await llm.json({
      apiKey,
      model: llm.MODELS.qa(),
      name: 'sms_reply',
      schema: REPLY_SCHEMA,
      maxTokens: 1200,
      system: systemPrompt(a, { alreadyBooked }) + (hit ? '\n\n# Right now\nThe customer just described an emergency and the owner has already been alerted by text.' : ''),
      messages,
      mock: () => ({
        reply: hit ? `I've alerted ${a.company} and someone will call you right away. If you can, shut off the main water valve.` : `Thanks for texting ${a.company}! What's going on, and what's the service address?`,
        booking: { ready: false, name: '', address: '', problem: '', window: '' },
      }),
    });
  } catch (err) {
    console.warn('[texting] reply failed', err.message);
    return { replied: false, reason: 'llm_error' };
  }

  let booked = null;
  const b = out.booking || {};
  if (b.ready && !alreadyBooked && b.name && b.problem && a.bookJobs) {
    try {
      booked = await require('./receptionist').bookJob({ user: owner, agent, details: { name: b.name, phone: from, address: b.address, problem: b.problem, window: b.window } });
    } catch (err) {
      console.warn('[texting] booking failed', err.message);
    }
  }
  const reply = clip(str(out.reply), 480);
  if (!reply) return { replied: false, reason: 'empty' };
  await sms.deliver({ user: owner, from: shopNumber, to: from, kind: 'ai_reply', body: reply, relatedId: booked?.id || null });
  return { replied: true, booked: !!booked, reply };
}

module.exports = { handleCustomerText, systemPrompt, REPLY_SCHEMA };
