'use strict';
// The GPT-Live bridge. One bridge per call: it opens a session on the OpenAI Live API, streams
// G.711 mu-law audio both ways through a "transport" (a Twilio media stream or the browser tester),
// handles the agent's tools (save_details, end_call, transfer_call), records the transcript, and
// finalises the call record when either side goes away.
//
// Protocol (OpenAI Live API, wss://api.openai.com/v1/live/sessions):
//   -> session.start {session:{model, instructions, audio:{format:{type:'audio/pcmu', rate:8000}, output:{voice}}, delegation}}
//   <- session.started
//   -> session.instructions.append / session.commentary.append   (makes the agent speak first)
//   -> session.input_audio.append {audio}
//   <- session.output_audio.delta {delta}, session.output_transcript.delta {delta}
//   <- response.event {event:{type:'response.output_item.done', item:{type:'function_call', ...}}}
//   -> response.item.create {item:{type:'function_call_output', call_id, output}} then response.create

const WebSocket = require('ws');
const agents = require('./agents');
const calls = require('./calls');
const emergency = require('./emergency');
const language = require('./language');
const booking = require('./booking');
const { decrypt } = require('./secrets');
const { clip } = require('./util');

const LIVE_URL = process.env.OPENAI_LIVE_URL || 'wss://api.openai.com/v1/live/sessions';
const LIVE_MODEL = () => process.env.LIVE_MODEL || 'gpt-live-1.1';
const DELEGATE_MODEL = () => process.env.DELEGATE_MODEL || 'gpt-6-luna';
const LOG_ALL = process.env.LIVE_LOG === '1';
const PCMU = { type: 'audio/pcmu', rate: 8000 };
const HD_PCM = { type: 'audio/pcm', rate: 24000 };

const active = new Map(); // callId -> bridge (calls carried by THIS instance)

// Capacity + graceful shutdown. Each instance carries at most MAX_ACTIVE_CALLS; while draining (deploy or
// shutdown) it refuses new calls but lets live ones finish.
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE_CALLS) || 100;
const HEARTBEAT_MS = 15000;
let draining = false;
function canAccept() {
  if (draining) return { ok: false, reason: 'draining' };
  if (active.size >= MAX_ACTIVE) return { ok: false, reason: 'capacity' };
  return { ok: true };
}
// Stops new calls and resolves once live calls have ended (or the timeout passes).
function drain(timeoutMs) {
  draining = true;
  const until = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => (active.size === 0 || Date.now() >= until ? resolve(active.size) : setTimeout(tick, 500));
    tick();
  });
}
// A call is live if its bridge heartbeat is recent (works across instances; crashed instances age out).
function isLive(data) {
  if (!data || data.endedAt || data.status !== 'in-progress') return false;
  return Date.now() - Date.parse(data.heartbeatAt || data.startedAt || 0) < HEARTBEAT_MS * 3;
}

function openaiKeyFor(user) {
  return decrypt(user?.data?.openaiKeyEnc) || process.env.OPENAI_API_KEY || '';
}

/**
 * transport: {
 *   kind: 'twilio' | 'web',
 *   sendAudio(b64), clear(), hangup(reason) -> Promise, transfer(number) -> Promise,
 *   onTranscript?(role, text, index), onTool?(name, args), onStatus?(status), onFormat?(format), fail?(message),
 *   format?: { type: 'audio/pcmu' | 'audio/pcm', rate }   (defaults to mu-law 8 kHz)
 * }
 */
function startBridge({ call, agent, user, transport }) {
  const a = agents.normalize(agent.data);
  const d = call.data;
  // Browser simulations run as the call type they simulate, so prompts and openers match production.
  const ctx = { direction: d.simulate || d.direction, contact: d.contact, from: d.from, to: d.to, followUp: d.followUp || null };
  const key = openaiKeyFor(user);
  const startedAt = Date.now();
  const log = (...m) => console.log(`[live ${call.id}]`, ...m);

  let ready = false;
  let stopped = false;
  let endedReason = null;
  let playEnd = 0; // when the audio already sent to the caller finishes playing (ms epoch)
  let voiceEnd = 0; // when the last audible agent speech finishes playing (GPT-Live also streams silence)
  const transcript = [];
  const captured = {};
  let callLang = null;
  let emergencyFired = false;
  const followUpAnswers = {}; // form follow-up calls: answers to the configured questions
  const seenTypes = new Set();
  let saveTimer = null;
  let maxTimer = null;
  let watchTimer = null;
  let ws = null;

  const bridge = { id: call.id, pushAudio, stop, transcript };
  active.set(call.id, bridge);

  calls.patchCall(call.id, { status: 'in-progress', startedAt: new Date(startedAt).toISOString(), heartbeatAt: new Date().toISOString(), model: LIVE_MODEL(), voice: a.voice }).catch(() => {});
  const heartbeat = setInterval(() => calls.patchCall(call.id, { heartbeatAt: new Date().toISOString() }).catch(() => {}), HEARTBEAT_MS);

  if (!key) {
    fail('Add your OpenAI API key under Credentials to make calls');
    return bridge;
  }

  // Audio format: phone calls are always G.711 mu-law 8 kHz (what Twilio carries). The browser tester asks
  // for HD 16-bit PCM; if the Live API rejects that format, reconnect once with mu-law.
  let format = transport.format || PCMU;
  const send = (msg) => ws && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

  function connect() {
    const sock = new WebSocket(LIVE_URL, {
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'bookedline/1.0' },
    });
    ws = sock;
    const current = () => sock === ws;

    sock.on('open', () => {
      send({
        type: 'session.start',
        session: {
          model: LIVE_MODEL(),
          instructions: agents.voicePrompt(a, ctx),
          audio: { format, output: { voice: a.voice } },
          delegation: {
            type: 'responses',
            responses: { model: DELEGATE_MODEL(), instructions: agents.backendPrompt(a, ctx), tools: agents.tools(a, ctx) },
          },
        },
      });
    });

    sock.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let msg = body.slice(0, 300);
        try {
          msg = JSON.parse(body).error?.message || msg;
        } catch {}
        if (current() && !fallback(msg)) fail(`OpenAI rejected the session (HTTP ${res.statusCode}): ${msg}`);
      });
    });

    sock.on('message', (raw) => {
      if (!current()) return;
      let ev;
      try {
        ev = JSON.parse(raw);
      } catch {
        return;
      }
      onEvent(ev);
    });

    sock.on('close', (code, reason) => {
      if (!current()) return;
      log('openai closed', code, String(reason || ''));
      if (!stopped) stop(endedReason || (ready ? 'model_closed' : 'model_error'));
    });
    sock.on('error', (err) => {
      if (!current()) return;
      log('openai socket error', err.message);
      if (!ready) fail(`Could not reach the OpenAI Live API: ${err.message}`);
    });
  }

  // Before the session starts, a rejected HD format falls back to mu-law (once). Returns true if retrying.
  function fallback(message) {
    if (ready || format.type === PCMU.type) return false;
    log(`format ${format.type}/${format.rate} rejected (${clip(message, 120)}); retrying with mu-law`);
    format = PCMU;
    const old = ws;
    ws = null;
    try {
      old?.close();
    } catch {}
    connect();
    return true;
  }

  function onEvent(ev) {
    const type = String(ev.type || '');
    if (LOG_ALL || !seenTypes.has(type)) {
      seenTypes.add(type);
      if (LOG_ALL || !KNOWN.has(type)) log('event', type);
    }

    switch (type) {
      case 'session.started': {
        ready = true;
        const fmt = ev.session?.audio?.format;
        if (fmt?.type) format = { type: fmt.type, rate: Number(fmt.rate) || format.rate };
        log('session started', ev.session?.id || '', `${format.type}/${format.rate}`);
        transport.onFormat?.(format);
        const line = agents.opening(a, ctx);
        send({ type: 'session.instructions.append', delegation_id: null, content: `Your first spoken line on this call is, verbatim: "${line}"` });
        send({ type: 'session.commentary.append', delegation_id: null, content: line });
        transport.onStatus?.('live');
        return;
      }
      case 'session.output_audio.delta': {
        if (!ev.delta) return;
        transport.sendAudio(ev.delta);
        const ms = (Buffer.byteLength(ev.delta, 'base64') / bytesPerSec(format)) * 1000;
        playEnd = Math.max(playEnd, Date.now()) + ms;
        if (voiced(ev.delta, format)) voiceEnd = playEnd;
        return;
      }
      case 'session.output_transcript.delta':
        return addText('agent', ev.delta, type);
      case 'response.event': {
        const inner = ev.event || {};
        const item = inner.item || {};
        if (inner.type === 'response.output_item.done' && item.type === 'function_call' && item.status === 'completed') onTool(item);
        return;
      }
      case 'error': {
        const message = ev.error?.message || JSON.stringify(ev.error || ev);
        log('error', JSON.stringify(ev.error || ev).slice(0, 400));
        if (!ready && /format|audio|rate|pcm/i.test(message) && fallback(message)) return;
        calls.patchCall(call.id, { lastError: clip(message, 300) }).catch(() => {});
        if (!ready) fail(message || 'OpenAI session error');
        return;
      }
      default:
        // Caller-side transcripts and barge-in signals: names matched loosely so they keep working
        // if the Live API exposes them under slightly different event names.
        if (/input.*transcript/.test(type)) return addText('caller', ev.delta ?? ev.transcript ?? ev.text, type);
        if (/output_transcript\.(done|completed)/.test(type)) return addText('agent', ev.transcript ?? ev.text, type);
        if (/interrupt|speech_started|output_audio\.(clear|cancel|truncat)/.test(type)) {
          transport.clear();
          playEnd = voiceEnd = Date.now();
        }
    }
  }

  connect();

  maxTimer = setTimeout(() => endCall('max_duration'), a.maxMinutes * 60 * 1000);

  // Hang-up safety net. GPT-Live reaches tools only through its delegate, and it doesn't always delegate
  // end_call after a goodbye. So: if the agent's last turn is a farewell and the caller stays quiet for
  // a few seconds after it finishes playing, end the call. Also end calls after a long silence.
  let lastCaller = Date.now();
  let farewellAt = 0;
  let callerSinceFarewell = '';
  // A farewell near the end of the agent's turn: at most a short closing sentence after it, and no question.
  const FAREWELL_RE = /\b(good ?bye|bye|have a (great|good|nice|wonderful|lovely) (day|one|evening|night|weekend|afternoon)|take care)\b/gi;
  const FAREWELL = {
    test(s) {
      const m = [...s.matchAll(FAREWELL_RE)].pop();
      if (!m) return false;
      const after = s.slice(m.index + m[0].length);
      return !after.includes('?') && after.length <= 80;
    },
  };
  // Caller words that close a call rather than continue it.
  const CLOSING = /^(\W*\b(ok(ay)?|alright|great|perfect|thanks?|thank you( so much| very much)?|cheers|bye( bye)?|good ?bye|you too|take care|have a (great|good|nice) (day|one)|sounds good|see you|that's (all|everything|it))\b)*\W*$/i;
  const SILENCE_MS = 45000;
  watchTimer = setInterval(() => {
    if (!ready || stopped || endedReason) return;
    const now = Date.now();
    const quietSince = Math.max(lastCaller, voiceEnd);
    if (a.allowEndCall && farewellAt && CLOSING.test(callerSinceFarewell) && now - quietSince > 3500) return endCall('agent_ended', 'goodbye detected');
    if (now - quietSince > SILENCE_MS) endCall('silence_timeout');
  }, 1000);

  // ---- transcript

  // Full duplex: both sides can talk at once, so text is grouped into per-speaker turns. A speaker's
  // open turn keeps growing while their words keep coming (gap < TURN_GAP_MS), even if the other side
  // talked over them; turns stay ordered by when they started.
  const TURN_GAP_MS = 1800;
  const open = { agent: null, caller: null };
  function addText(role, text, type) {
    if (typeof text !== 'string' || !text) return;
    const now = Date.now();
    const isFinal = !/delta/.test(type);
    let turn = open[role];
    if (isFinal) {
      // A done/completed event only fills in a turn that received no deltas.
      if (turn && now - turn._last < TURN_GAP_MS) return;
      turn = { role, text: text.trim(), at: now - startedAt, _last: now };
      turn.idx = transcript.push(turn) - 1;
    } else if (turn && now - turn._last < TURN_GAP_MS) {
      turn.text += text;
      turn._last = now;
    } else if (transcript[transcript.length - 1]?.role === role) {
      // Same speaker after a pause, nobody spoke in between: still the same turn.
      turn = transcript[transcript.length - 1];
      turn.text += text;
      turn._last = now;
    } else {
      turn = { role, text: text.replace(/^\s+/, ''), at: now - startedAt, _last: now };
      turn.idx = transcript.push(turn) - 1;
    }
    open[role] = turn;
    if (role === 'caller') {
      lastCaller = now;
      if (farewellAt) callerSinceFarewell += text;
      considerCaller();
    } else if (FAREWELL.test(clean(turn.text))) {
      if (!farewellAt) callerSinceFarewell = '';
      farewellAt = now;
    } else {
      farewellAt = 0;
    }
    transport.onTranscript?.(role, clean(turn.text), turn.idx);
    scheduleSave();
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      calls.patchCall(call.id, { transcript: tidy(transcript), captured }).catch(() => {});
    }, 3000);
  }

  // ---- tools

  async function onTool(item) {
    let args = {};
    try {
      args = JSON.parse(item.arguments || '{}');
    } catch {}
    log('tool', item.name, JSON.stringify(args).slice(0, 200));
    transport.onTool?.(item.name, args);
    let output;
    if (item.name === 'save_answers') {
      for (const [k, v] of Object.entries(args)) if (typeof v === 'string' && v.trim()) followUpAnswers[k] = clip(v.trim(), 1000);
      calls.patchCall(call.id, { followUpAnswers }).catch(() => {});
      output = { ok: true, saved: Object.keys(followUpAnswers) };
    } else if (item.name === 'save_details') {
      for (const [k, v] of Object.entries(args)) if (typeof v === 'string' && v.trim()) captured[k] = clip(v.trim(), 500);
      calls.patchCall(call.id, { captured }).catch(() => {});
      output = { ok: true, saved: Object.keys(captured) };
    } else if (item.name === 'report_situation') {
      const cat = emergency.byId(args.category);
      if (cat && agents.isTrade(a)) {
        const moved = forceTransfer(cat, 'tool');
        output = moved === 'no_number'
          ? { ok: false, emergency: true, category: cat.id, note: 'This is an emergency but no owner number is configured. Take their name and address and promise an immediate callback.' }
          : { ok: true, emergency: true, category: cat.id, note: 'The server is transferring this emergency to the owner now, at any hour. Say one short sentence and stop.' };
      } else {
        output = { ok: true, emergency: false, category: 'routine', note: 'Routine call. Collect the address and time window, then call book_job.' };
      }
    } else if (item.name === 'book_job') {
      const hit = emergency.classify([args.problem, args.address, args.window, args.name].filter(Boolean).join(' '));
      if (agents.isTrade(a) && (hit || emergencyFired)) {
        if (hit) forceTransfer(hit, 'tool');
        output = { ok: false, emergency: true, note: 'Emergencies are transferred to the owner, not booked.' };
      } else {
        try {
          output = await booking.create({ user, config: a, call, args });
          if (output.saved) for (const [k, v] of Object.entries(output.saved)) if (v) captured[k] = clip(v, 500);
        } catch (err) {
          output = { ok: false, error: err.message };
        }
      }
    } else if (item.name === 'end_call') {
      output = { ok: true, note: 'The call will end after your goodbye finishes playing. Do not say anything else.' };
      setTimeout(() => endCall('agent_ended', args.reason), 0);
    } else if (item.name === 'transfer_call' && a.transferNumber) {
      output = { ok: true, note: 'Transferring now. Do not say anything else.' };
      setTimeout(() => transferCall(args.reason), 0);
    } else {
      output = { ok: false, error: `Unknown tool ${item.name}` };
    }
    send({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(output) } });
    send({ type: 'response.create' });
  }

  // Wait for audio already queued to the caller to finish (goodbyes), capped.
  async function drain(minMs = 800, capMs = 12000) {
    const until = Date.now() + capMs;
    await sleep(minMs);
    while (Date.now() < Math.min(until, voiceEnd + 700)) await sleep(200);
  }

  async function endCall(reason, note) {
    if (stopped || endedReason) return;
    endedReason = reason;
    if (note) calls.patchCall(call.id, { endNote: clip(note, 300) }).catch(() => {});
    if (reason !== 'max_duration') await drain();
    try {
      await transport.hangup(reason);
    } catch (err) {
      log('hangup failed', err.message);
    }
    stop(reason);
  }

  // Server-side emergency transfer. Returns 'transfer', 'no_number', or 'done'.
  // The category match (transcript or report_situation) decides; the model does not.
  function forceTransfer(hit, via) {
    if (stopped || endedReason || emergencyFired) return 'done';
    emergencyFired = true;
    const say = callLang === 'es' ? 'Le comunico ahora con el técnico de guardia.' : 'Connecting you to the on-call technician now.';
    const record = { category: hit.id, label: hit.label, via, at: new Date().toISOString() };
    if (!a.transferNumber) {
      calls.patchCall(call.id, { emergency: record, lastError: 'Emergency detected but the agent has no owner number to transfer to.' }).catch(() => {});
      return 'no_number';
    }
    calls.patchCall(call.id, { emergency: record }).catch(() => {});
    send({
      type: 'session.instructions.append',
      delegation_id: null,
      content: `EMERGENCY (${hit.id}). Say exactly: "${say}" Then stop talking. The server is transferring the call.`,
    });
    setTimeout(() => transferCall(`emergency:${hit.id}`, { say, quick: true }), 0);
    return 'transfer';
  }

  function considerCaller() {
    if (stopped || endedReason) return;
    const said = transcript.filter((t) => t.role === 'caller').map((t) => t.text).join(' ');
    if (!said) return;
    const lang = language.detect(said);
    if (lang && lang !== callLang) {
      callLang = lang;
      calls.patchCall(call.id, { language: lang }).catch(() => {});
      send({ type: 'session.instructions.append', delegation_id: null, content: language.instruction(lang) });
    }
    if (!agents.isTrade(a) || emergencyFired) return;
    const hit = emergency.classify(said);
    if (hit) forceTransfer(hit, 'transcript');
  }

  async function transferCall(reason, opts = {}) {
    if (stopped || endedReason) return;
    endedReason = 'transferred';
    calls.patchCall(call.id, { transferredTo: a.transferNumber, endNote: clip(reason || '', 300) }).catch(() => {});
    await drain(opts.quick ? 200 : 800, opts.quick ? 2000 : 12000);
    try {
      await transport.transfer(a.transferNumber, opts.say ? { say: opts.say } : {});
    } catch (err) {
      log('transfer failed', err.message);
      calls.patchCall(call.id, { lastError: `Transfer failed: ${clip(err.message, 200)}` }).catch(() => {});
    }
    stop('transferred');
  }

  function fail(message) {
    log('failed:', message);
    calls.patchCall(call.id, { lastError: clip(message, 300) }).catch(() => {});
    transport.fail?.(message);
    stop('error');
  }

  // ---- public

  function pushAudio(b64) {
    if (ready && !stopped) send({ type: 'session.input_audio.append', audio: b64 });
  }

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    endedReason = endedReason || reason || 'caller_hung_up';
    clearTimeout(maxTimer);
    clearInterval(watchTimer);
    clearInterval(heartbeat);
    clearTimeout(saveTimer);
    active.delete(call.id);
    try {
      ws?.close();
    } catch {}
    const endedAt = Date.now();
    calls
      .patchCall(call.id, {
        status: 'completed',
        endedAt: new Date(endedAt).toISOString(),
        durationSec: Math.round((endedAt - startedAt) / 1000),
        endedReason,
        transcript: tidy(transcript),
        captured,
      })
      .then(() => calls.finalize(call.id))
      .catch((err) => log('could not save call', err.message));
  }

  return bridge;
}

const KNOWN = new Set(['session.started', 'session.output_audio.delta', 'session.output_transcript.delta', 'response.event', 'error']);

// G.711 mu-law magnitude table; a chunk is voiced if any sample is clearly above line noise.
const MU_MAG = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  MU_MAG[i] = (((u & 0x0f) << 3) + 0x84 << ((u >> 4) & 7)) - 0x84;
}
function voiced(b64, format = PCMU) {
  const buf = Buffer.from(b64, 'base64');
  if (format.type === 'audio/pcm') {
    for (let i = 0; i + 1 < buf.length; i += 8) if (Math.abs(buf.readInt16LE(i)) > 600) return true;
    return false;
  }
  for (let i = 0; i < buf.length; i += 2) if (MU_MAG[buf[i]] > 600) return true;
  return false;
}

function bytesPerSec(format) {
  return format.type === 'audio/pcm' ? format.rate * 2 : format.rate;
}

// Drop non-speech tags like "[lip smack]" and normalise whitespace.
function clean(s) {
  return String(s).replace(/\[[^\]]{1,40}\]/g, ' ').replace(/\s+/g, ' ').trim();
}

function tidy(t) {
  return t.map(({ role, text, at }) => ({ role, text: clean(text), at })).filter((x) => x.text);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { startBridge, active, canAccept, drain, isLive, MAX_ACTIVE, openaiKeyFor, LIVE_MODEL, DELEGATE_MODEL, PCMU, HD_PCM };
