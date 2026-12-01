'use strict';
// Call records: creation, atomic patches (the media bridge and Twilio status callbacks may write the same
// call from different server instances), and post-call processing: AI summary + webhook delivery.

const store = require('./store');
const llm = require('./llm');
const { S } = llm;
const { uid, clip } = require('./util');
const { assertPublicUrl } = require('./scan');
const { decrypt } = require('./secrets');

// Patch a call's data: top-level keys are replaced atomically in the database (Postgres: data || patch),
// so concurrent writers never lose each other's fields. Pass whole objects for nested values.
function patchCall(id, patch) {
  const { call_sid, ...dataPatch } = patch;
  return store.patchCallData(id, dataPatch, call_sid || null);
}

async function createCall({ user, agent, direction, from = '', to = '', contact = null, callSid = null, simulate = null }) {
  return store.saveCall({
    id: uid('call_'),
    user_id: user.id,
    agent_id: agent.id,
    call_sid: callSid,
    data: {
      direction, // inbound | outbound | web
      simulate, // web only: 'inbound' | 'outbound' (the call type the browser test simulates)
      from,
      to,
      contact,
      agentName: agent.data.name,
      status: 'queued',
      transcript: [],
      captured: {},
    },
  });
}

const SUMMARY_SCHEMA = S.obj({
  summary: S.str('2-3 sentence summary of the call'),
  outcome: S.enum(['resolved', 'message_taken', 'appointment', 'transferred', 'follow_up_needed', 'not_interested', 'voicemail', 'no_conversation', 'other']),
  sentiment: S.enum(['positive', 'neutral', 'negative']),
  followUp: S.str('Recommended next step for the business, empty if none'),
  details: S.obj({
    name: S.str('Caller name as stated in the call, empty if not given'),
    phone: S.str('Callback number as stated, empty if not given'),
    email: S.str('Email as stated, empty if not given'),
    reason: S.str('Why they called / what they want, empty if unclear'),
  }),
});

async function summarize(agent, data, apiKey) {
  const lines = (data.transcript || []).map((t) => `${t.role === 'agent' ? 'Agent' : 'Caller'}: ${t.text}`);
  if (!lines.length) return { summary: 'No conversation was captured.', outcome: 'no_conversation', sentiment: 'neutral', followUp: '', details: { name: '', phone: '', email: '', reason: '' } };
  return llm.json({
    apiKey,
    model: llm.MODELS.qa(),
    name: 'call_summary',
    schema: SUMMARY_SCHEMA,
    maxTokens: 1500,
    system: 'You summarise phone calls handled by an AI agent for the business owner. Be factual and brief.',
    user: `Business: ${agent.data.company}\nAgent goal: ${agent.data.goal}\nCaptured details: ${JSON.stringify(data.captured || {})}\n\nTRANSCRIPT:\n${clip(lines.join('\n'), 30000)}`,
    mock: () => ({ summary: `Call with ${lines.length} turns.`, outcome: data.captured?.name ? 'message_taken' : 'other', sentiment: 'neutral', followUp: data.captured?.phone ? `Call back ${data.captured.phone}` : '', details: { name: '', phone: '', email: '', reason: '' } }),
  });
}

async function postWebhook(url, payload) {
  await assertPublicUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'user-agent': 'voice-agent-factory/1.0' },
      body: JSON.stringify(payload),
    });
    // Apps Script and similar answer with a redirect after accepting the POST.
    return { ok: res.ok || (res.status >= 300 && res.status < 400), status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

function webhookPayload(call, agent) {
  const d = call.data;
  return {
    event: 'call.completed',
    callId: call.id,
    agentId: agent.id,
    agent: agent.data.name,
    company: agent.data.company,
    direction: d.direction,
    from: d.from,
    to: d.to,
    contact: d.contact,
    startedAt: d.startedAt,
    endedAt: d.endedAt,
    durationSec: d.durationSec,
    endedReason: d.endedReason,
    captured: d.captured,
    analysis: d.analysis,
    transcript: d.transcript,
  };
}

// Runs once per call after it ends. Never throws.
async function finalize(callId) {
  try {
    // Atomic claim: exactly one caller (on any instance) gets to summarise and deliver the webhook.
    let call = await store.claimFinalize(callId, new Date().toISOString());
    if (!call) return;
    const agent = await store.getAgent(call.agent_id);
    if (!agent) return;
    let analysis;
    const owner = await store.getUser(agent.user_id);
    const platform = owner && (await require('./accounts').withPlatformKeys(owner));
    let apiKey = decrypt(platform?.data?.openaiKeyEnc) || process.env.OPENAI_API_KEY;
    // Test calls made on the shared trial key get their summary on it too.
    if (!apiKey && call.data.trialKey) apiKey = require('./demo').chargeKey('summary');
    try {
      analysis = await summarize(agent, call.data, apiKey);
    } catch (err) {
      analysis = { summary: '', outcome: 'other', sentiment: 'neutral', followUp: '', error: clip(err.message, 200) };
    }
    // Fill caller details the agent didn't save during the call from the transcript (never overwrite saved ones).
    const { details = {}, ...rest } = analysis;
    const captured = { ...(call.data.captured || {}) };
    for (const [k, v] of Object.entries(details)) if (v && !captured[k]) captured[k] = clip(v, 300);
    call = await patchCall(callId, { analysis: rest, captured });
    // Form follow-up calls report their answers back to the CRM row and GoHighLevel.
    if (call.data.followUp?.submissionId) {
      await require('./forms')
        .onCallFinished(call, rest, apiKey)
        .catch((err) => console.error('[calls] follow-up update failed', callId, err.message));
    }
    const url = agent.data.webhookUrl;
    if (url && call.data.direction !== 'web') {
      let delivery;
      try {
        delivery = { ...(await postWebhook(url, webhookPayload(call, agent))), at: new Date().toISOString() };
      } catch (err) {
        delivery = { ok: false, error: clip(err.message, 200), at: new Date().toISOString() };
      }
      await patchCall(callId, { webhook: delivery });
    }
  } catch (err) {
    console.error('[calls] finalize failed', callId, err.message);
  }
}

module.exports = { patchCall, createCall, finalize, postWebhook, webhookPayload, summarize, SUMMARY_SCHEMA };
