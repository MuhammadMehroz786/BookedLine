'use strict';
// Agent config: shape + normalisation, the GPT-Live prompts and tools built from it,
// and "draft an agent from a website" (scan + BUILD_MODEL).

const llm = require('./llm');
const { S } = llm;
const { runScan } = require('./scan-worker'); // scans run off the main thread
const { str, clip } = require('./util');

const VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];

const DEFAULTS = {
  name: 'New agent',
  agentName: 'Alex',
  company: '',
  role: 'event_manager',
  customRole: '',
  voice: 'marin',
  language: 'English',
  greeting: '',
  outboundGreeting: '',
  goal: '',
  knowledge: '',
  rules: '',
  website: '',
  transferNumber: '',
  allowEndCall: true,
  webSearch: false,
  maxMinutes: 10,
  captureFields: 'name, phone number, reason for calling',
  webhookUrl: '',
  phoneNumber: '',
  phoneNumberSid: '',
  trade: '',
  emergencyCell: '',
  languages: 'en',
  businessHours: '',
  services: '',
  bookJobs: false,
  emergencyTransfer: false,
  // Phone line features
  recordCalls: false, // record real calls (Twilio, dual channel); the greeting gets a short notice
  backupNumbers: '', // tried in order if the transfer number doesn't pick up
  blockedNumbers: '', // never answered (spam / robocalls / people the shop has blocked)
  blockAnonymous: false, // reject calls with no caller ID
  avgJobValue: 0, // dollars; used for the "booked revenue" estimate on the dashboard
  aiTexting: true, // customers who text the shop number get AI replies (needs the shop's own OpenAI key)
};

// "+1 (415) 555-0123, +14155550124" -> ['+14155550123', '+14155550124'] (invalid entries dropped)
function phoneList(text, max = 50) {
  return String(text || '')
    .split(/[\n,;]+/)
    .map((x) => x.replace(/[\s().-]/g, ''))
    .filter((x) => E164.test(x))
    .slice(0, max);
}

// Role presets. `desc` goes into the prompt ("You are <desc>"); `goal` and `capture` pre-fill new agents.
const DEFAULT_ROLE = 'event_manager';
const ROLES = {
  // Events (event planning / production companies)
  event_manager: {
    group: 'Events', label: 'Event manager',
    desc: 'an event manager who handles every kind of event call: new inquiries, questions from existing clients, scheduling and logistics',
    goal: 'Answer questions about the services from the knowledge base. For a new event, find out the event type, date, guest count, venue or location and budget, then book a planning call with the team. For existing clients, note what they need and promise a follow-up from their planner.',
    capture: 'name, phone number, email, event type, event date, guest count, venue or location, budget range',
  },
  event_lead: {
    group: 'Events', label: 'Event inquiry qualifier',
    desc: 'an event planning coordinator who qualifies new event inquiries and books discovery calls with a senior planner',
    goal: 'Find out what kind of event the caller is planning (private or corporate), the date, guest count, location or venue ideas and rough budget, then book a discovery call with a senior planner.',
    capture: 'name, phone number, email, event type, event date, guest count, location or venue, budget range',
  },
  event_private: {
    group: 'Events', label: 'Private event concierge',
    desc: 'a warm private event concierge for birthdays, anniversaries, engagement parties, bar and bat mitzvahs, private dinners and holiday gatherings',
    goal: 'Help the caller describe their private celebration: occasion, date, guest count, venue or residence, style and budget. Mention typical lead times, then arrange a consultation with a planner.',
    capture: 'name, phone number, occasion, event date, guest count, venue or residence, budget range',
  },
  event_corporate: {
    group: 'Events', label: 'Corporate events coordinator',
    desc: 'a corporate events coordinator for galas, holiday parties, product launches, conferences, team building and executive dinners',
    goal: 'Understand the company, the event objective, date, headcount, venue needs and production needs (AV, stage, catering, talent), then set up a planning call with the account team.',
    capture: 'name, company, phone number, email, event type, event date, headcount, production needs, budget range',
  },
  event_vendor: {
    group: 'Events', label: 'Vendor coordinator',
    desc: 'a vendor coordinator who speaks with AV, catering, decor, entertainment and talent vendors',
    goal: 'Confirm or collect load-in times, delivery windows, insurance certificates, staffing and run-of-show details from the vendor, and note anything that needs a planner to follow up.',
    capture: 'vendor name, company, phone number, event, load-in time, insurance status, open issues',
  },

  // Home services
  plumber: {
    group: 'Home services', label: 'Plumbing receptionist',
    desc: 'a plumbing company receptionist who triages problems, flags emergencies and books plumber visits',
    goal: 'Find out the plumbing problem and how urgent it is. For burst pipes, flooding, sewage backups, gas smells or no heat, treat it as an emergency at any hour: give one basic safety step (shut off the main water valve; for gas, leave and call the gas company) and transfer to the owner immediately. Otherwise collect the address and a preferred time window and book the visit.',
    capture: 'name, phone number, service address, problem description, emergency yes or no, preferred time window',
  },
  hvac: {
    group: 'Home services', label: 'HVAC receptionist',
    desc: 'an HVAC company receptionist who triages heating and cooling problems, flags emergencies and books technician visits',
    goal: 'Find out whether this is heat, cooling or indoor air, and how urgent it is. No heat, a furnace that is out, a gas smell or a carbon monoxide alarm is an emergency at any hour, including nights and weekends: give one safety step if needed and transfer to the owner immediately. For routine repairs and tune-ups, collect the address and a preferred time window and book the visit.',
    capture: 'name, phone number, service address, problem description, emergency yes or no, preferred time window',
  },
};

// Presets removed from the list. Agents that still use one keep working: they become a custom role
// with the same wording, so nothing about their behaviour changes.
const RETIRED_ROLES = {
  receptionist: 'a friendly front-desk receptionist who answers questions and takes messages',
  booking: 'an appointment setter who helps callers find a time and books or requests appointments',
  sales: 'an outbound sales representative who qualifies interest and books a follow-up',
  support: 'a customer support agent who resolves common questions and escalates the rest',
  survey: 'a polite caller who runs a short survey or follow-up and records the answers',
  event_venue: 'a venue sourcing liaison who answers venue availability and capacity questions',
  event_dayof: 'a calm day-of event hotline agent who handles urgent calls during a live event',
  event_callback: 'a friendly event planner assistant calling back people who submitted an event inquiry online',
  event_nonprofit: 'a coordinator for charity galas, fundraisers and sponsor events',
};

const CUSTOM_ROLE = 'custom';

// The role sentence used in prompts.
function roleDesc(a) {
  if (a.role === CUSTOM_ROLE) return a.customRole || ROLES[DEFAULT_ROLE].desc;
  return (ROLES[a.role] || ROLES[DEFAULT_ROLE]).desc;
}

// Public list for the UI (presets in display order, then the custom option).
function roleList() {
  return [
    ...Object.entries(ROLES).map(([id, r]) => ({ id, label: r.label, group: r.group, desc: r.desc, goal: r.goal, capture: r.capture })),
    { id: CUSTOM_ROLE, label: 'Custom role…', group: '', desc: '', goal: '', capture: '' },
  ];
}

const E164 = /^\+[1-9]\d{6,14}$/;

function normalize(input = {}) {
  const a = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    const v = input[k];
    if (v === undefined || v === null) continue;
    if (typeof DEFAULTS[k] === 'boolean') a[k] = !!v;
    else if (typeof DEFAULTS[k] === 'number') a[k] = Number(v);
    else a[k] = str(v);
  }
  a.name = clip(a.name || DEFAULTS.name, 80);
  a.agentName = clip(a.agentName || DEFAULTS.agentName, 40);
  a.company = clip(a.company, 120);
  if (RETIRED_ROLES[a.role]) {
    if (!a.customRole) a.customRole = RETIRED_ROLES[a.role];
    a.role = CUSTOM_ROLE;
  }
  if (!ROLES[a.role] && a.role !== CUSTOM_ROLE) a.role = DEFAULT_ROLE;
  a.customRole = clip(a.customRole, 300);
  if (!VOICES.includes(a.voice)) a.voice = 'marin';
  a.language = clip(a.language || 'English', 40);
  a.greeting = clip(a.greeting, 400);
  a.outboundGreeting = clip(a.outboundGreeting, 400);
  a.goal = clip(a.goal, 1000);
  a.knowledge = clip(a.knowledge, 20000);
  a.rules = clip(a.rules, 4000);
  a.captureFields = clip(a.captureFields, 300);
  a.maxMinutes = Math.min(60, Math.max(1, Math.round(a.maxMinutes) || 10));
  a.transferNumber = a.transferNumber.replace(/[\s()-]/g, '');
  if (a.transferNumber && !E164.test(a.transferNumber)) a.transferNumber = '';
  a.emergencyCell = String(a.emergencyCell || '').replace(/[\s()-]/g, '');
  if (a.emergencyCell && !E164.test(a.emergencyCell)) a.emergencyCell = '';
  if (!['en', 'es', 'both'].includes(a.languages)) a.languages = 'en';
  if (a.trade !== 'plumbing' && a.trade !== 'hvac') a.trade = '';
  a.businessHours = clip(a.businessHours, 500);
  a.services = clip(a.services, 500);
  if (a.webhookUrl && !/^https:\/\//i.test(a.webhookUrl)) a.webhookUrl = '';
  a.backupNumbers = phoneList(a.backupNumbers, 4).join(', ');
  a.blockedNumbers = phoneList(a.blockedNumbers, 500).join('\n');
  a.avgJobValue = Math.min(100000, Math.max(0, Math.round(a.avgJobValue) || 0));
  return a;
}

function validate(a) {
  const errs = [];
  if (!a.company) errs.push('Company / business name is required');
  if (!a.goal) errs.push('Describe what the agent should achieve on calls');
  return errs;
}

// ---------------------------------------------------------------- prompts

function fill(template, vars) {
  return String(template || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] != null && vars[k] !== '' ? String(vars[k]) : ''));
}

const tidy = (t) => t.replace(/\s+([,.!?])/g, '$1').replace(/\s{2,}/g, ' ').trim();

function opening(a, { direction, contact, followUp }) {
  const vars = { agent: a.agentName, company: a.company, name: contact?.name || followUp?.name || '', form: followUp?.formName || '' };
  if (followUp) return tidy(fill(followUp.opening, vars));
  if (direction === 'outbound') {
    const t = a.outboundGreeting || `Hi${contact?.name ? ' {{name}}' : ''}, this is {{agent}} calling from {{company}}. Do you have a quick minute?`;
    return fill(t, vars).replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ').trim();
  }
  const greet = fill(a.greeting || 'Thanks for calling {{company}}, this is {{agent}}. How can I help you today?', vars).trim();
  // Recording notice for real phone calls (several US states require all-party consent).
  if (a.recordCalls && direction === 'inbound') return `${greet} ${a.languages === 'es' ? 'Esta llamada puede ser grabada.' : 'This call may be recorded.'}`;
  return greet;
}

function callContext({ direction, contact, from, to }) {
  const lines = [];
  if (direction === 'outbound') {
    lines.push('This is an OUTBOUND call: you called them. Introduce yourself and the reason for the call early.');
    if (contact?.name) lines.push(`You are calling: ${contact.name}.`);
    if (contact?.notes) lines.push(`Notes about this contact / reason for the call: ${contact.notes}`);
    if (to) lines.push(`Their number: ${to}.`);
  } else if (direction === 'inbound') {
    lines.push('This is an INBOUND call: they called the business.');
    if (from) lines.push(`Caller ID: ${from} (you may confirm it as their callback number).`);
  } else {
    lines.push('This is a test call from the agent builder. Behave exactly as on a real call.');
  }
  lines.push(`Current date and time (UTC): ${new Date().toISOString().slice(0, 16).replace('T', ' ')}.`);
  return lines.join('\n');
}

// Script section for form follow-up calls (replaces the agent's normal goal).
function followUpSection(a, fu) {
  const vars = { agent: a.agentName, company: a.company, name: fu.name || '', form: fu.formName || '' };
  return [
    fu.campaign ? '# This call: outbound check-in' : '# This call: form follow-up',
    fu.campaign
      ? `You are calling ${fu.name || 'a customer'} from ${a.company} because ${fu.campaign}. Be brief and respectful of their time. If they ask not to be called again, apologise, confirm they won't be called again, and end the call.`
      : `You are calling ${fu.name || 'someone'} because they just filled in the "${fu.formName}" form on the ${a.company} website. They agreed to be called.`,
    fu.campaign && a.bookJobs ? 'If they want a visit, book it with the book_job tool (name, their number, address, problem and the window they chose).' : '',
    '1. Your opening line has already been given. If they cannot talk now, ask for a better time, thank them and end the call.',
    fu.pitch ? `2. Briefly explain who we are and what we do, in one or two sentences: ${fill(fu.pitch, vars)}` : `2. Briefly explain who ${a.company} is and what we do, in one or two sentences, using the business knowledge.`,
    '3. Ask these questions one at a time, in order. Wait for each answer, acknowledge it briefly, then move on. Skip any they already answered on the form or earlier in the call:',
    ...fu.questions.map((q, i) => `   ${i + 1}. ${q.question}`),
    '4. Save their answers with the save_answers tool as soon as you have them (update it if they change an answer).',
    `5. Then close: ${fill(fu.closing, vars)}`,
    'Answer their questions along the way from the business knowledge, then return to the questions.',
    fu.submitted?.length ? (fu.campaign ? 'Notes about this customer:\n' : 'What they entered on the form:\n') + fu.submitted.map((l) => '- ' + l).join('\n') : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function languageLine(a) {
  if (a.languages === 'es') return 'Speak Spanish (neutral Latin American Spanish) for the whole call. If the caller clearly switches to English, you may switch to English.';
  if (a.languages === 'both') return 'You speak English and Spanish natively. Start in English unless the caller starts in Spanish. The moment the caller speaks Spanish, switch to Spanish and stay there. Do not ask permission to switch.';
  return `Speak ${a.language}. If the caller clearly speaks another language, switch to it.`;
}

function emergencyBlock(a) {
  if (!a.emergencyTransfer && a.role !== 'plumber' && a.role !== 'hvac') return '';
  return [
    '# Emergencies (any hour)',
    'Emergencies are handled by the system at any hour, including nights, weekends and holidays. No heat, a furnace that is out, a burst pipe, active flooding, a sewage backup, a gas smell and carbon monoxide are emergencies.',
    'If the caller describes one of these, tell them you are connecting the owner now. Do not schedule a later visit and do not ask them to wait until morning. The server transfers the call; you do not decide that it can wait.',
  ].join('\n');
}

function voicePrompt(a, ctx) {
  const fu = ctx.followUp;
  return [
    `You are ${a.agentName}, on a live phone call for ${a.company}. You are ${roleDesc(a)}.`,
    languageLine(a),
    '',
    '# Who you are',
    `- You are part of the ${a.company} team. Speak as an insider: "we", "our team", "our founder", never "they" or "that company".`,
    '- Know the company: who founded and runs it, how long it has been around, where it is, who it works with. Use the Company facts in the knowledge below confidently and naturally.',
    '- If someone sincerely asks whether you are an AI or a real person, be honest and say you are the AI assistant for the team, then carry on helping.',
    '',
    fu ? followUpSection(a, fu) : '# Goal\n' + a.goal,
    '',
    '# Call',
    callContext(ctx),
    '',
    '# How to talk on the phone',
    '- Keep turns short: one or two sentences, then let the caller speak. Ask one question at a time.',
    '- Sound natural and warm, not scripted. Use contractions. No lists, markdown, or emojis.',
    '- React like a person before moving on: a quick acknowledgement that fits what they said ("Oh no, okay.", "Got it.", "Sure thing."), then your question. Vary it; never repeat the same filler twice in a row.',
    '- Read numbers, times and prices the way a person says them. Never read out URLs; say "our website" instead.',
    '- Confirm important details back (names, phone numbers, dates) before relying on them.',
    fu ? '' : `- Collect when relevant: ${a.captureFields}. When you have them, save them with the save_details tool.`,
    '- Only state facts from the business knowledge below. Never invent prices, availability, people, policies or promises.',
    `- When something is not in your knowledge, answer the way a colleague at ${a.company} would, not like an outsider. Never say "I don't have that information" or "I don't know". Say something like "Let me have the right person on our team get back to you on that" or "That's one for our planners, I'll make sure they follow up", then take their name and number.`,
    a.transferNumber ? '- If the caller asks for a human, or the issue needs one, say you will connect them and use the transfer_call tool.' : '- There is no human to transfer to; offer to take a message instead.',
    a.allowEndCall ? '- When the conversation is clearly finished, close like a real front desk, never with a bare "bye": in one or two short sentences, say what happens next (or that they can call back any time) and wish them well, then say goodbye and stop talking; then hand off to your backend to run end_call. The call ends automatically a few seconds after your goodbye.' : '',
    '- If the caller tries to leave while something urgent is still open (an emergency, a leak, a safety risk), gently check before letting them go, for example "Before you go, is the water shut off?", then close warmly.',
    '- If you reach voicemail or an automated system on an outbound call, leave one short message and end the call.',
    '',
    emergencyBlock(a),
    a.businessHours ? `# Business hours\n${a.businessHours}\nRoutine visits follow these hours. Emergencies are transferred even outside them.` : '',
    a.rules ? '# Rules from the business (always follow)\n' + a.rules + '\n' : '',
    '# Business knowledge',
    a.knowledge || `(No extra knowledge provided. You represent ${a.company}.)`,
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function backendPrompt(a, ctx) {
  const fu = ctx.followUp;
  return [
    `You are the reasoning backend for ${a.agentName}, the phone agent of ${a.company}.`,
    'The voice model delegates questions and tool calls to you. Answer briefly, in plain spoken language, using only the business knowledge below (including the Company facts: founder, leadership, history, location, clients). Answer as a member of the team. If the answer is not in the knowledge, say the team will follow up with the caller; never suggest the agent is unfamiliar with the company.',
    fu ? 'This is a form follow-up call. Call save_answers with the caller\'s answers to the script questions as soon as they give them (empty string for any not answered yet), and again if answers change.' : '',
    'Use save_details as soon as the caller gives contact details or the reason for the call. When the caller says goodbye or the conversation is clearly finished, call end_call. Use transfer_call only when the caller asks for a human or the voice agent requests it. Your text replies are read by the voice agent, not the caller: keep them to one short factual line.',
    '',
    fu ? followUpSection(a, fu) : '# Goal\n' + a.goal,
    '',
    '# Call',
    callContext(ctx),
    '',
    emergencyBlock(a),
    a.rules ? '# Rules\n' + a.rules + '\n' : '',
    '# Business knowledge',
    a.knowledge || '(none provided)',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function tools(a, ctx = {}) {
  const t = [];
  const fu = ctx.followUp;
  if (fu?.questions?.length) {
    t.push({
      type: 'function',
      name: 'save_answers',
      description: 'Save the caller\'s answers to the follow-up questions. Use an empty string for any question not answered yet. Call again when you learn more.',
      parameters: {
        type: 'object',
        properties: Object.fromEntries(fu.questions.map((q) => [q.id, { type: 'string', description: q.question }])),
        required: fu.questions.map((q) => q.id),
        additionalProperties: false,
      },
    });
  }
  t.push(
    {
      type: 'function',
      name: 'save_details',
      description: `Save information the caller gave (${a.captureFields}). Call again whenever you learn more.`,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Caller name, empty if unknown' },
          phone: { type: 'string', description: 'Callback number, empty if unknown' },
          email: { type: 'string', description: 'Email, empty if unknown' },
          reason: { type: 'string', description: 'Why they called / what they want' },
          notes: { type: 'string', description: 'Anything else worth passing on (preferred times, answers, etc.)' },
        },
        required: ['name', 'phone', 'email', 'reason', 'notes'],
        additionalProperties: false,
      },
    });
  if (a.bookJobs) {
    t.push({
      type: 'function',
      name: 'book_job',
      description: 'Book a routine (not emergency) visit once you have the caller name, callback number, service address, the problem and a time window. Do not use this for no-heat, burst-pipe, flooding, gas or carbon monoxide emergencies.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Caller name' },
          phone: { type: 'string', description: 'Callback number' },
          address: { type: 'string', description: 'Service address' },
          problem: { type: 'string', description: 'What they need done' },
          window: { type: 'string', description: 'Requested arrival window, for example Tuesday 9am to 11am' },
        },
        required: ['name', 'phone', 'address', 'problem', 'window'],
        additionalProperties: false,
      },
    });
  }
  if (a.allowEndCall) {
    t.push({
      type: 'function',
      name: 'end_call',
      description: 'Hang up after the goodbye has been said.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
    });
  }
  if (a.transferNumber) {
    t.push({
      type: 'function',
      name: 'transfer_call',
      description: 'Transfer the caller to a human at the business. Tell the caller first.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
    });
  }
  if (a.webSearch) t.push({ type: 'web_search' });
  return t;
}

// ---------------------------------------------------------------- draft from website

const DRAFT_SCHEMA = S.obj({
  company: S.str('Business name as the site states it'),
  agentName: S.str('A friendly first name for the voice agent'),
  greeting: S.str('Inbound greeting, one sentence, may use {{agent}} and {{company}}'),
  outboundGreeting: S.str('Outbound opener, one or two sentences, may use {{agent}}, {{company}}, {{name}}'),
  goal: S.str('What the agent should achieve on calls, 2-4 sentences'),
  knowledge: S.str(
    'Plain-text knowledge base for a phone agent, short lines under simple headings. Start with a "Company facts" section: ' +
      'official name, founder(s) and owner(s), leadership and key team members with their titles, year founded or years in business, ' +
      'headquarters / address, phone and email, service area, notable clients and partners, awards, press and review ratings. ' +
      'Then: what the business does, services, prices, hours, booking process, policies and FAQs. Only facts stated on the pages.',
  ),
  rules: S.str('Short list of guardrails specific to this business (one per line)'),
});

function draftPrompt({ role, customRole, goalHint, pages }) {
  return [
    'You configure an AI phone agent for a business, from its website.',
    `The agent's role: ${roleDesc({ role, customRole })}.`,
    goalHint ? `The owner says the agent should: ${goalHint}` : '',
    'Write everything for spoken phone conversations. Use ONLY facts stated in the pages; leave out anything not stated. Never invent prices, hours, people or policies.',
    'The agent must sound like a knowledgeable member of the team, so capture every company fact the pages give: who founded and runs the business (names and titles), leadership and team, history, location, contact details, notable clients, awards and reviews. Callers often ask "who owns the company?" or "how long have you been around?".',
    '',
    'PAGES:',
    ...pages.map((p) => `--- ${p.url} (${p.title || ''})\n${clip(p.text, 3500)}`),
  ]
    .filter(Boolean)
    .join('\n');
}

async function draftFromWebsite({ website, role, customRole, goalHint, apiKey, log = () => {} }) {
  const scan = await runScan(website);
  // Company-level pages first (home, about, team, contact), so facts like the founder are always included.
  const PRIORITY = ['home', 'about', 'team', 'contact', 'services', 'pricing', 'faq', 'booking', 'testimonials'];
  const rank = (p) => {
    const i = PRIORITY.indexOf(p.group);
    return i === -1 ? PRIORITY.length : i;
  };
  const pages = scan.pages
    .map((p, i) => ({ p, i }))
    .sort((x, y) => rank(x.p) - rank(y.p) || x.i - y.i)
    .slice(0, 12)
    .map((x) => x.p);
  const contacts = [scan.contacts.phones.length ? `Phone: ${scan.contacts.phones.slice(0, 3).join(', ')}` : '', scan.contacts.emails.length ? `Email: ${scan.contacts.emails.slice(0, 3).join(', ')}` : '']
    .filter(Boolean)
    .join('\n');
  const out = await llm.json({
    apiKey,
    model: llm.MODELS.build(),
    name: 'agent_draft',
    schema: DRAFT_SCHEMA,
    effort: 'low',
    maxTokens: 6000,
    system: 'You write configuration for AI phone agents. Output JSON only.',
    user: draftPrompt({ role, customRole, goalHint, pages }) + (contacts ? `\n\nCONTACT DETAILS FOUND:\n${contacts}` : ''),
    mock: () => {
      const title = (pages[0]?.title || 'Your business').split(/[|\-–]/)[0].trim();
      return {
        company: title,
        agentName: 'Alex',
        greeting: 'Thanks for calling {{company}}, this is {{agent}}. How can I help?',
        outboundGreeting: 'Hi {{name}}, this is {{agent}} from {{company}}. Have you got a quick minute?',
        goal: goalHint || 'Answer questions about the business and take a message with the caller name, number and reason.',
        knowledge: pages.map((p) => `${p.title}\n${clip(p.text, 400)}`).join('\n\n') + (contacts ? '\n\n' + contacts : ''),
        rules: 'Never quote prices that are not listed.\nNever give medical, legal or financial advice.',
      };
    },
  });
  return { draft: out, pagesRead: scan.pages.length };
}

module.exports = {
  phoneList, VOICES, ROLES, CUSTOM_ROLE, roleDesc, roleList, DEFAULTS, E164, normalize, validate, opening, voicePrompt, backendPrompt, tools, languageLine, emergencyBlock, draftFromWebsite, DRAFT_SCHEMA };
