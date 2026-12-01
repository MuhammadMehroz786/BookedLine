'use strict';
// Lead forms + follow-up calls.
//  1. A user builds a form (fields they choose) and shares its public link (/f/:id).
//  2. Each submission lands in the CRM, is pushed to GoHighLevel, and (if enabled) is queued for an
//     automated follow-up call: the agent explains the business, mentions the form, and asks the
//     questions the user configured. Answers come back into the CRM and GHL.
// The call queue lives in the database (claimDueSubmissions), so it survives restarts and multiple replicas.

const store = require('./store');
const llm = require('./llm');
const { S } = llm;
const ghl = require('./ghl');
const tw = require('./twilio');
const accounts = require('./accounts');
const agents = require('./agents');
const calls = require('./calls');
const secrets = require('./secrets');
const { uid, str, clip, slugify, validEmail } = require('./util');

const FIELD_TYPES = ['text', 'email', 'phone', 'textarea', 'select', 'number', 'date', 'checkbox'];
const MAX_FIELDS = 25;
const MAX_QUESTIONS = 15;
const STREAM_TTL = 1000 * 60 * 60 * 2;

const DEFAULT_FIELDS = [
  { id: 'name', label: 'Full name', type: 'text', required: true, placeholder: 'Jane Smith', options: [] },
  { id: 'phone', label: 'Phone number', type: 'phone', required: true, placeholder: '+1 415 555 0123', options: [] },
  { id: 'email', label: 'Email', type: 'email', required: false, placeholder: 'jane@example.com', options: [] },
];

const DEFAULTS = {
  name: 'New form',
  title: 'Tell us about your event',
  description: 'Leave your details and we will call you within minutes.',
  submitLabel: 'Submit',
  thankYou: "Thanks! We'll give you a quick call in a moment.",
  defaultCountry: '+1',
  active: true,
  consentText: 'By submitting, you agree that {{company}} may call you at the number provided, including with an AI voice assistant, about your inquiry.',
  call: {
    enabled: true,
    agentId: '',
    delayMinutes: 1,
    opening: "Hi {{name}}, this is {{agent}} from {{company}}. I'm calling because you just filled out our {{form}} form. Have you got a couple of minutes?",
    pitch: '',
    questions: [
      { id: 'q1', question: 'What kind of event are you planning?' },
      { id: 'q2', question: 'When is it, and roughly how many guests?' },
      { id: 'q3', question: 'Do you have a budget range in mind?' },
    ],
    closing: "Thanks so much. Someone from our team will follow up with next steps shortly. Have a great day!",
  },
  ghl: { enabled: true, tags: 'voice-factory, form-lead', callTag: 'ai-call-completed' },
  kind: 'form', // 'form' (public lead form) or 'campaign' (outbound calls to an imported contact list)
  campaign: { reason: '', template: '', timezone: 'America/Chicago', startHour: 9, endHour: 19, weekends: false, perHour: 20, paused: false },
};

// Ready-made outbound campaigns for plumbing and HVAC shops.
const CAMPAIGN_TEMPLATES = {
  tuneup: {
    label: 'Seasonal tune-up reminder',
    name: 'Tune-up reminders',
    reason: 'they are an existing customer and it is time for their seasonal tune-up',
    opening: "Hi {{name}}, this is {{agent}} from {{company}}. Quick reason for the call: it's about time for your seasonal tune-up. Have you got a minute?",
    pitch: 'A tune-up keeps the system running efficiently, catches small problems before they become breakdowns, and keeps the warranty valid. Use the prices in the business knowledge.',
    questions: ['Would you like us to come out for a tune-up?', 'Which day and two-hour window works best for you?', 'Is the service address still the same?'],
    closing: "Perfect, you're all set. You'll get a text to confirm. Thanks, {{name}}, have a great day!",
  },
  estimate: {
    label: 'Estimate follow-up',
    name: 'Estimate follow-ups',
    reason: 'we gave them an estimate recently and are checking whether they want to go ahead',
    opening: "Hi {{name}}, it's {{agent}} from {{company}}. I'm following up on the estimate we sent you. Is now an okay time?",
    pitch: 'Check if they have questions about the estimate, and if they are ready, book the work.',
    questions: ['Did you get a chance to look over the estimate?', 'Do you have any questions, or anything holding you back?', 'Would you like to get it scheduled? Which day and window works?'],
    closing: "Thanks, {{name}}. I'll pass this to the team and they'll confirm by text. Have a good one!",
  },
  winback: {
    label: 'Past customer check-in',
    name: 'Past customer check-ins',
    reason: 'they are a past customer we have not seen in a while',
    opening: "Hi {{name}}, this is {{agent}} from {{company}}. It's been a while since we were out at your place, so I'm just checking in. Got a quick minute?",
    pitch: 'Ask if anything needs attention (leaks, water heater, heating or cooling) and offer to book a visit or a tune-up.',
    questions: ['Is everything working well at home, or is anything acting up?', 'Would you like us to take a look? Which day and window works?'],
    closing: 'Great, thanks {{name}}. If anything comes up, just call or text us anytime. Take care!',
  },
};

// ---------------------------------------------------------------- config

function fieldId(label, used) {
  let base = slugify(label, 24).replace(/-/g, '_') || 'field';
  if (/^\d/.test(base)) base = 'f_' + base;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
  used.add(id);
  return id;
}

function normalizeFields(list) {
  const used = new Set();
  const out = [];
  for (const raw of (Array.isArray(list) ? list : []).slice(0, MAX_FIELDS)) {
    const label = clip(str(raw?.label), 120);
    if (!label) continue;
    const type = FIELD_TYPES.includes(raw.type) ? raw.type : 'text';
    const wanted = slugify(str(raw.id), 24).replace(/-/g, '_');
    const id = wanted && !used.has(wanted) && /^[a-z_]/.test(wanted) ? (used.add(wanted), wanted) : fieldId(label, used);
    const options = type === 'select' ? (Array.isArray(raw.options) ? raw.options : String(raw.options || '').split(/\n|,/)).map((o) => clip(str(o), 80)).filter(Boolean).slice(0, 30) : [];
    out.push({ id, label, type, required: !!raw.required, placeholder: clip(str(raw.placeholder), 120), options });
  }
  return out;
}

function normalizeQuestions(list) {
  return (Array.isArray(list) ? list : [])
    .map((q) => clip(str(typeof q === 'string' ? q : q?.question), 300))
    .filter(Boolean)
    .slice(0, MAX_QUESTIONS)
    .map((question, i) => ({ id: `q${i + 1}`, question }));
}

function normalize(input = {}) {
  const d = { ...DEFAULTS, ...input };
  const call = { ...DEFAULTS.call, ...(input.call || {}) };
  const g = { ...DEFAULTS.ghl, ...(input.ghl || {}) };
  const fields = input.fields === undefined ? DEFAULT_FIELDS : normalizeFields(input.fields);
  return {
    name: clip(str(d.name) || DEFAULTS.name, 80),
    title: clip(str(d.title), 160),
    description: clip(str(d.description), 600),
    submitLabel: clip(str(d.submitLabel) || 'Submit', 40),
    thankYou: clip(str(d.thankYou) || DEFAULTS.thankYou, 400),
    defaultCountry: /^\+\d{1,4}$/.test(str(d.defaultCountry)) ? str(d.defaultCountry) : '+1',
    active: d.active !== false,
    consentText: clip(str(d.consentText) || DEFAULTS.consentText, 600),
    fields,
    call: {
      enabled: !!call.enabled,
      agentId: str(call.agentId),
      delayMinutes: Math.min(1440, Math.max(0, Math.round(Number(call.delayMinutes)) || 0)),
      opening: clip(str(call.opening) || DEFAULTS.call.opening, 500),
      pitch: clip(str(call.pitch), 1000),
      questions: normalizeQuestions(call.questions),
      closing: clip(str(call.closing) || DEFAULTS.call.closing, 500),
    },
    ghl: { enabled: !!g.enabled, tags: clip(str(g.tags), 300), callTag: clip(str(g.callTag), 80) },
    kind: d.kind === 'campaign' ? 'campaign' : 'form',
    campaign: normalizeCampaign(input.campaign),
  };
}

function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function normalizeCampaign(input) {
  const c = { ...DEFAULTS.campaign, ...(input || {}) };
  const hour = (v, dflt) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(23, Math.max(0, n)) : dflt;
  };
  const out = {
    reason: clip(str(c.reason), 300),
    template: CAMPAIGN_TEMPLATES[c.template] ? c.template : '',
    timezone: validTimezone(str(c.timezone)) ? str(c.timezone) : DEFAULTS.campaign.timezone,
    startHour: hour(c.startHour, 9),
    endHour: hour(c.endHour, 19),
    weekends: !!c.weekends,
    perHour: Math.min(120, Math.max(1, Math.round(Number(c.perHour)) || 20)),
    paused: !!c.paused,
  };
  // TCPA quiet hours: never before 8 a.m. or after 9 p.m. in the shop's time zone.
  out.startHour = Math.max(8, out.startHour);
  out.endHour = Math.min(21, Math.max(out.startHour + 1, out.endHour));
  return out;
}

// Local hour and weekday in the campaign's time zone.
function localParts(date, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  return { hour: Number(p.hour), weekend: p.weekday === 'Sat' || p.weekday === 'Sun' };
}

function inCallingWindow(c, date = new Date()) {
  const { hour, weekend } = localParts(date, c.timezone);
  if (weekend && !c.weekends) return false;
  return hour >= c.startHour && hour < c.endHour;
}

// The next moment (checked in 15-minute steps, up to 8 days ahead) when calling is allowed.
function nextWindow(c, from = new Date()) {
  if (inCallingWindow(c, from)) return new Date(from);
  const t = new Date(from);
  t.setSeconds(0, 0);
  t.setMinutes(Math.ceil(t.getMinutes() / 15) * 15);
  for (let i = 0; i < 4 * 24 * 8; i++, t.setMinutes(t.getMinutes() + 15)) if (inCallingWindow(c, t)) return new Date(t);
  return new Date(from.getTime() + 24 * 3600 * 1000);
}

// "Name, phone, notes" per line. A pasted spreadsheet works too (tabs, commas or semicolons).
function parseContacts(text, defaultCountry = '+1') {
  const contacts = [];
  const skipped = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/).slice(0, 2000)) {
    const line = raw.trim();
    if (!line) continue;
    const cells = line.split(/\t|,|;/).map((x) => x.trim());
    const phoneIdx = cells.findIndex((x) => /\d{3}/.test(x) && toE164(x, defaultCountry));
    if (phoneIdx < 0) {
      if (!/name|phone/i.test(line)) skipped.push(clip(line, 80)); // a header row is not an error
      continue;
    }
    const phone = toE164(cells[phoneIdx], defaultCountry);
    if (seen.has(phone)) continue;
    seen.add(phone);
    const rest = cells.filter((_, i) => i !== phoneIdx);
    contacts.push({ name: clip(rest[0] || '', 80), phone, notes: clip(rest.slice(1).filter(Boolean).join(', '), 300) });
  }
  return { contacts, skipped };
}

// Adds contacts to a campaign, spaced out at the campaign's pace inside its calling window.
async function importContacts(row, text, { consent, blocked = [] } = {}) {
  const form = normalize(row.data);
  if (form.kind !== 'campaign') throw new FormError('Contacts can only be added to a campaign');
  if (!consent) throw new FormError('Confirm these contacts agreed to hear from you');
  const { contacts, skipped } = parseContacts(text, form.defaultCountry);
  const subs = await store.listSubmissions(row.user_id, { formId: row.id, limit: 5000 });
  const existing = new Set(subs.map((x) => x.data?.contact?.phone));
  const gap = 3600000 / form.campaign.perHour;
  const queued = subs.filter((x) => x.data?.callStatus === 'scheduled').map((x) => Date.parse(x.data.callAt) + gap);
  let at = Math.max(Date.now() + 30000, ...queued);
  let added = 0;
  let duplicates = 0;
  let doNotCall = 0;
  for (const c of contacts) {
    if (existing.has(c.phone)) {
      duplicates++;
      continue;
    }
    if (blocked.includes(c.phone)) {
      doNotCall++;
      continue;
    }
    const when = nextWindow(form.campaign, new Date(at));
    at = when.getTime() + gap;
    await store.saveSubmission({
      id: uid('sub_'),
      user_id: row.user_id,
      form_id: row.id,
      data: {
        formName: form.name,
        source: 'campaign',
        fields: [{ id: 'notes', label: 'Notes' }],
        answers: c.notes ? { notes: c.notes } : {},
        contact: { name: c.name, phone: c.phone, email: '' },
        consent: { given: true, text: 'Imported by the shop, who confirmed these contacts agreed to be contacted.', at: new Date().toISOString(), source: 'import' },
        callStatus: 'scheduled',
        callAt: when.toISOString(),
        callAttempts: 0,
        ghl: { status: 'off' },
      },
    });
    added++;
  }
  setImmediate(tick);
  return { added, duplicates, doNotCall, skipped };
}

const tagList = (s) => String(s || '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 10);
const phoneField = (f) => f.fields.find((x) => x.type === 'phone');
const emailField = (f) => f.fields.find((x) => x.type === 'email');
const nameField = (f) => f.fields.find((x) => x.type === 'text' && /name/i.test(x.id + ' ' + x.label));

// Problems that stop a form from working as configured (shown in the builder).
function problems(form, agent) {
  const out = [];
  if (!form.fields.length) out.push('Add at least one field.');
  if (form.call.enabled) {
    const p = phoneField(form);
    if (!p) out.push('Follow-up calls need a Phone field on the form.');
    else if (!p.required) out.push('Make the Phone field required so every lead can be called.');
    if (!form.call.agentId || !agent) out.push('Choose the agent that makes the follow-up calls.');
    else if (!agent.data.phoneNumber) out.push(`Agent "${agent.data.name}" has no Twilio number, so real calls cannot be placed yet (browser tests still work).`);
    if (!form.call.questions.length) out.push('Add at least one question for the follow-up call.');
  }
  return out;
}

// What the public page needs (no internal settings).
function publicView(row, company) {
  const f = normalize(row.data);
  return {
    id: row.id,
    title: f.title,
    description: f.description,
    submitLabel: f.submitLabel,
    thankYou: f.thankYou,
    company,
    fields: f.fields.map(({ id, label, type, required, placeholder, options }) => ({ id, label, type, required, placeholder, options })),
    consent: f.call.enabled ? f.consentText.replace(/\{\{\s*company\s*\}\}/g, company || 'us') : '',
  };
}

// ---------------------------------------------------------------- phone numbers

function toE164(raw, defaultCountry = '+1') {
  const s = str(raw);
  if (!s) return '';
  const digits = s.replace(/[^\d]/g, '');
  let out;
  if (s.startsWith('+')) out = '+' + digits;
  else if (s.startsWith('00')) out = '+' + digits.slice(2);
  else {
    const cc = defaultCountry.replace('+', '');
    const local = digits.replace(/^0+/, '');
    out = digits.startsWith(cc) && digits.length > 10 ? '+' + digits : `+${cc}${local}`;
  }
  return agents.E164.test(out) ? out : '';
}

// ---------------------------------------------------------------- submissions

class FormError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

async function submit(row, body, meta) {
  const form = normalize(row.data);
  if (!form.active) throw Object.assign(new Error('This form is not accepting responses'), { status: 404 });
  const input = body?.answers && typeof body.answers === 'object' ? body.answers : {};
  const answers = {};
  for (const f of form.fields) {
    let v = input[f.id];
    if (f.type === 'checkbox') v = v === true || v === 'true' || v === 'on';
    else v = clip(str(v), f.type === 'textarea' ? 4000 : 300);
    if (f.required && (v === '' || v === false)) throw new FormError(`${f.label} is required`);
    if (v === '' || v === false) continue;
    if (f.type === 'email' && !validEmail(v)) throw new FormError(`Enter a valid email for ${f.label}`);
    if (f.type === 'phone' && !toE164(v, form.defaultCountry)) throw new FormError(`Enter a valid phone number for ${f.label}, including the country code`);
    if (f.type === 'select' && !f.options.includes(v)) throw new FormError(`Choose an option for ${f.label}`);
    if (f.type === 'number' && !Number.isFinite(Number(v))) throw new FormError(`${f.label} must be a number`);
    answers[f.id] = v;
  }
  const consentGiven = body?.consent === true || body?.consent === 'true';
  if (form.call.enabled && !consentGiven) throw new FormError('Please confirm you agree to be called');

  const pf = phoneField(form);
  const ef = emailField(form);
  const nf = nameField(form);
  const contact = {
    name: nf ? answers[nf.id] || '' : '',
    phone: pf ? toE164(answers[pf.id], form.defaultCountry) : '',
    email: ef ? answers[ef.id] || '' : '',
  };
  const callOn = form.call.enabled && !!contact.phone;
  const sub = await store.saveSubmission({
    id: uid('sub_'),
    user_id: row.user_id,
    form_id: row.id,
    data: {
      formName: form.name,
      fields: form.fields.map(({ id, label }) => ({ id, label })),
      answers,
      contact,
      consent: form.call.enabled ? { given: true, text: publicView(row, meta.company).consent, at: new Date().toISOString(), ip: meta.ip, userAgent: clip(meta.userAgent, 300) } : null,
      callStatus: callOn ? 'scheduled' : form.call.enabled ? 'invalid_phone' : 'off',
      callAt: callOn ? new Date(Date.now() + form.call.delayMinutes * 60000).toISOString() : null,
      callAttempts: 0,
      ghl: { status: form.ghl.enabled ? 'pending' : 'off' },
    },
  });
  if (form.ghl.enabled) syncToGhl(sub.id).catch(() => {});
  if (callOn && form.call.delayMinutes === 0) setImmediate(tick);
  return sub;
}

function answersText(data) {
  return (data.fields || []).filter((f) => data.answers?.[f.id] !== undefined).map((f) => `${f.label}: ${data.answers[f.id] === true ? 'yes' : data.answers[f.id]}`);
}

// ---------------------------------------------------------------- GoHighLevel

async function syncToGhl(submissionId) {
  const sub = await store.getSubmission(submissionId);
  if (!sub) return;
  const [user, formRow] = await Promise.all([store.getUser(sub.user_id), store.getForm(sub.form_id)]);
  const form = normalize(formRow?.data || {});
  if (!ghl.creds(user)) return store.patchSubmissionData(sub.id, { ghl: { status: 'not_connected' } });
  try {
    const d = sub.data;
    const contactId = await ghl.upsertContact(user, { ...d.contact, source: `Form: ${d.formName}` });
    await ghl.addTags(user, contactId, tagList(form.ghl.tags));
    await ghl.addNote(user, contactId, [`Form submission: ${d.formName}`, ...answersText(d), d.consent ? `Consented to calls: yes (${d.consent.at})` : ''].filter(Boolean).join('\n'));
    return store.patchSubmissionData(sub.id, { ghl: { status: 'synced', contactId, at: new Date().toISOString() } });
  } catch (err) {
    console.warn('[ghl] sync failed', sub.id, err.message);
    return store.patchSubmissionData(sub.id, { ghl: { status: 'error', error: clip(err.message, 300), at: new Date().toISOString() } });
  }
}

async function pushCallToGhl(sub, form) {
  const user = await store.getUser(sub.user_id);
  const contactId = sub.data.ghl?.contactId;
  if (!form.ghl.enabled || !contactId || !ghl.creds(user)) return;
  const d = sub.data;
  const lines = [
    `AI follow-up call: ${d.callStatus === 'completed' ? 'answered' : d.callStatus}${d.callDurationSec ? ` (${Math.round(d.callDurationSec)}s)` : ''}`,
    d.callSummary ? `Summary: ${d.callSummary}` : '',
    ...(d.callAnswers || []).filter((x) => x.answer).map((x) => `${x.question}\n→ ${x.answer}`),
  ].filter(Boolean);
  try {
    await ghl.addNote(user, contactId, lines.join('\n'));
    if (d.callStatus === 'completed' && form.ghl.callTag) await ghl.addTags(user, contactId, [form.ghl.callTag]);
  } catch (err) {
    console.warn('[ghl] call note failed', sub.id, err.message);
    await store.patchSubmissionData(sub.id, { ghl: { ...d.ghl, callNoteError: clip(err.message, 300) } });
  }
}

// ---------------------------------------------------------------- follow-up calls

// The script a follow-up call runs with. Stored on the call record so prompts are stable for the whole call.
function followUpScript(form, { submissionId = null, contact = {}, data = null } = {}) {
  return {
    submissionId,
    formName: form.name,
    opening: form.call.opening,
    pitch: form.call.pitch,
    questions: form.call.questions,
    closing: form.call.closing,
    submitted: data ? answersText(data) : [],
    name: contact.name || '',
    campaign: form.kind === 'campaign' ? form.campaign.reason || 'we are reaching out to our customers' : '',
  };
}

function baseUrl() {
  return (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
}

async function placeFollowUp(sub) {
  const fail = (callStatus, message) => store.patchSubmissionData(sub.id, { callStatus, callError: clip(message, 300), callFinishedAt: new Date().toISOString() });
  const [formRow, user] = await Promise.all([store.getForm(sub.form_id), store.getUser(sub.user_id)]);
  if (!formRow || !user) return fail('failed', 'Form or account no longer exists');
  const form = normalize(formRow.data);
  const agentRow = form.call.agentId ? await store.getAgent(form.call.agentId) : null;
  if (!agentRow || agentRow.user_id !== user.id) return fail('failed', 'No agent is selected for follow-up calls');
  if (!agentRow.data.phoneNumber) return fail('failed', 'The agent has no Twilio number attached');
  const platform = await accounts.withPlatformKeys(user);
  if (!tw.creds(platform)) return fail('failed', 'Twilio is not connected');
  const live = require('./live');
  if (!live.openaiKeyFor(platform)) return fail('failed', 'No OpenAI API key saved');
  const base = baseUrl();
  if (!/^https:\/\//.test(base)) return fail('failed', 'PUBLIC_BASE_URL must be set to the public https address');
  if (!live.canAccept().ok) {
    // Busy or draining: try again shortly rather than failing the lead.
    return store.patchSubmissionData(sub.id, { callStatus: 'scheduled', callAt: new Date(Date.now() + 60000).toISOString() });
  }
  if (form.kind === 'campaign') {
    // Paused, or outside calling hours: put the contact back in the queue for later.
    if (form.campaign.paused) return store.patchSubmissionData(sub.id, { callStatus: 'scheduled', callAt: new Date(Date.now() + 10 * 60000).toISOString() });
    if (!inCallingWindow(form.campaign)) return store.patchSubmissionData(sub.id, { callStatus: 'scheduled', callAt: nextWindow(form.campaign).toISOString() });
    if (agents.phoneList(agentRow.data.blockedNumbers, 500).includes(sub.data.contact.phone)) return fail('do_not_call', 'On the do-not-call list');
  }
  const d = sub.data;
  const a = agents.normalize(agentRow.data);
  const call = await calls.createCall({
    user,
    agent: agentRow,
    direction: 'outbound',
    from: a.phoneNumber,
    to: d.contact.phone,
    contact: { name: d.contact.name, notes: form.kind === 'campaign' ? `Campaign: ${d.formName}. ${d.answers?.notes || ''}`.trim() : `Filled in the "${d.formName}" form.` },
  });
  await calls.patchCall(call.id, { followUp: followUpScript(form, { submissionId: sub.id, contact: d.contact, data: d }) });
  const twiml = tw.streamTwiml(`${base.replace(/^http/, 'ws')}/twilio/media`, { callId: call.id, token: secrets.makeToken('stream', call.id, STREAM_TTL) });
  try {
    const sid = await tw.placeCall(platform, { from: a.phoneNumber, to: d.contact.phone, twiml, statusCallback: `${base}/twilio/status/${agentRow.id}`, timeLimitSec: a.maxMinutes * 60 + 30, amdCallback: `${base}/twilio/amd/${agentRow.id}` });
    await calls.patchCall(call.id, { call_sid: sid, status: 'dialing' });
    await store.patchSubmissionData(sub.id, { callStatus: 'calling', callId: call.id, callAttempts: (d.callAttempts || 0) + 1, callError: null });
  } catch (err) {
    await calls.patchCall(call.id, { status: 'failed', lastError: clip(err.message, 300) });
    await fail('failed', `Twilio could not place the call: ${err.message}`);
  }
}

let timer = null;
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = await store.claimDueSubmissions(new Date().toISOString(), 5);
    for (const sub of due) {
      try {
        await placeFollowUp(sub);
      } catch (err) {
        console.error('[forms] follow-up failed', sub.id, err.message);
        await store.patchSubmissionData(sub.id, { callStatus: 'failed', callError: clip(err.message, 300) }).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[forms] dialer tick failed', err.message);
  } finally {
    ticking = false;
  }
}

function startDialer(intervalMs = 10000) {
  if (!timer) timer = setInterval(tick, intervalMs);
}
function stopDialer() {
  clearInterval(timer);
  timer = null;
}

// "Call now" / "Retry" from the CRM.
async function scheduleNow(sub) {
  const out = await store.patchSubmissionData(sub.id, { callStatus: 'scheduled', callAt: new Date().toISOString(), callError: null });
  setImmediate(tick);
  return out;
}

// ---------------------------------------------------------------- after the call

function answersSchema(questions) {
  return S.obj(Object.fromEntries(questions.map((q) => [q.id, S.str(`Answer to: ${q.question} (empty if not answered)`)])));
}

async function extractAnswers(script, transcript, apiKey, saved) {
  const lines = (transcript || []).map((t) => `${t.role === 'agent' ? 'Agent' : 'Caller'}: ${t.text}`);
  if (!lines.length || !script.questions.length) return {};
  return llm.json({
    apiKey,
    model: llm.MODELS.qa(),
    name: 'followup_answers',
    schema: answersSchema(script.questions),
    maxTokens: 1500,
    system: 'Extract the caller\'s answers to each question from a phone call transcript. Use the caller\'s own facts, briefly. Empty string if the question was not answered.',
    user: `QUESTIONS:\n${script.questions.map((q) => `${q.id}: ${q.question}`).join('\n')}\n\nTRANSCRIPT:\n${clip(lines.join('\n'), 30000)}`,
    mock: () => Object.fromEntries(script.questions.map((q) => [q.id, saved?.[q.id] || ''])),
  });
}

const NO_CONTACT = new Set(['busy', 'no-answer', 'failed', 'canceled']);

// Called once per finished call (from calls.finalize). Updates the CRM row and GoHighLevel.
async function onCallFinished(call, analysis, apiKey) {
  const script = call.data.followUp;
  if (!script?.submissionId) return;
  const sub = await store.getSubmission(script.submissionId);
  if (!sub) return;
  const d = call.data;
  const talked = (d.transcript || []).some((t) => t.role === 'caller');
  let extracted = {};
  try {
    extracted = await extractAnswers(script, d.transcript, apiKey, d.followUpAnswers);
  } catch (err) {
    console.warn('[forms] answer extraction failed', err.message);
  }
  const saved = d.followUpAnswers || {};
  const callAnswers = script.questions.map((q) => ({ id: q.id, question: q.question, answer: clip(str(extracted[q.id]) || str(saved[q.id]), 1000) }));
  const status = talked ? 'completed' : NO_CONTACT.has(d.endedReason) ? 'no_answer' : d.endedReason === 'error' ? 'failed' : 'no_answer';
  const updated = await store.patchSubmissionData(sub.id, {
    callStatus: status,
    callAnswers,
    callSummary: analysis?.summary || '',
    callOutcome: analysis?.outcome || null,
    callDurationSec: d.durationSec || 0,
    callEndedReason: d.endedReason || null,
    callFinishedAt: new Date().toISOString(),
  });
  const formRow = await store.getForm(sub.form_id);
  if (formRow) await pushCallToGhl(updated, normalize(formRow.data));
  // "Don't call me again" puts the number on the shop's do-not-call (blocked) list.
  const callerSaid = (d.transcript || []).filter((t) => t.role === 'caller').map((t) => t.text).join(' ');
  if (DNC_RE.test(callerSaid) && sub.data?.contact?.phone) {
    const agentRow = await store.getAgent(call.agent_id);
    if (agentRow) {
      const list = agents.phoneList(agentRow.data.blockedNumbers, 500);
      if (!list.includes(sub.data.contact.phone)) list.push(sub.data.contact.phone);
      agentRow.data = agents.normalize({ ...agentRow.data, blockedNumbers: list.join('\n') });
      await store.saveAgent(agentRow);
      await store.patchSubmissionData(sub.id, { doNotCall: true });
    }
  }
}

const DNC_RE = /\b(don'?t|do not|stop) (call|calling|contact|contacting) (me|us|here)\b|\bremove (me|my number)\b|\bdo not call list\b|\bno (me )?llamen\b/i;

module.exports = {
  FIELD_TYPES, DEFAULTS, normalize, problems, publicView, toE164, submit, syncToGhl, followUpScript,
  CAMPAIGN_TEMPLATES, parseContacts, importContacts, inCallingWindow, nextWindow, DNC_RE,
  startDialer, stopDialer, tick, scheduleNow, onCallFinished, answersSchema, FormError,
};
