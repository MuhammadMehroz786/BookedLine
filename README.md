# Voice Agent Factory

Self-serve AI phone agents on **OpenAI GPT-Live 1.1** (voice) + **GPT-6 Luna** (tools and reasoning) and the customer's **own Twilio account**, in the spirit of
Vapi / Retell. A user signs up, connects Twilio (Account SID + Auth Token), describes their business or pastes their
website, and gets a voice agent that answers their number, places outbound calls, transfers to a human, logs
transcripts with AI summaries, and posts results to a webhook.

Built from the same parts as [concierge-factory](https://github.com/MuhammadMehroz786/concierge-factory):
`util.js`, `llm.js` (strict-schema OpenAI calls + mock mode) and `scan.js` (SSRF-guarded site scan) are reused
as-is; the store, signing and Railway setup follow the same patterns.

## Run it

Requires Node 22+.

```bash
npm ci
cp .env.example .env     # set SESSION_SECRET (users add their own OpenAI key in the app)
npm run dev              # http://localhost:3000
npm run check            # syntax + strict-schema validation
npm run smoke            # offline end-to-end test against a mock GPT-Live server (set DATABASE_URL to run it on Postgres)
```

Locally you can build agents and use **Start test call** (browser mic, works on `localhost`). Real phone calls
need a public https URL that Twilio can reach: deploy, or run a tunnel (e.g. `ngrok http 3000`) and set
`PUBLIC_BASE_URL` to it.

## Deploy on Railway

1. New project from this GitHub repo (Railway GitHub service). Railway builds it natively with Railpack (no Dockerfile)
   and starts it with `npm start`. Set healthcheck path `/api/health` in the service settings.
   For deploys that never cut live calls, set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=900` and
   `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=30` on the service.
2. Add a Postgres service and reference its `DATABASE_URL` in the app service.
3. Set variables: `SESSION_SECRET` (long random string, keep it stable) and
   `PUBLIC_BASE_URL` (your Railway domain, e.g. `https://voice-factory.up.railway.app`).
4. Deploy. HTTP and WebSockets (`/twilio/media`, `/ws/test`) share one port; Railway supports both.

## Scaling and deploys

- **Postgres is required in production.** The JSON file store is for local development only.
- **Multiple replicas are supported** (Railway: Settings → Replicas). Sessions are shared via `SESSION_SECRET`,
  call records are updated with atomic `data || patch` merges (Twilio callbacks may land on a different replica
  than the one carrying the audio), post-call summaries are claimed exactly once, and "live" status comes from a
  database heartbeat. Rate limits are per replica.
- **Capacity:** each replica carries at most `MAX_ACTIVE_CALLS` (default 100) live calls. Beyond that, new inbound
  callers hear a polite busy message, and test or outbound calls get a 503, instead of degrading every call.
- **Zero-drop deploys:** the service variables `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=30` and `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=900` make Railway overlap and drain deploys. On SIGTERM the old
  replica stops taking calls and lets live ones finish (up to 15 min), then exits.
- **Website scans** run in worker threads (`SCAN_CONCURRENCY`, default 2 per replica), so imports never stall call audio.
- Load-tested: 50 concurrent HD browser calls on one process, 0 errors, 0 cross-talk, 3 ms median / 6 ms p99 relay
  latency, about half a CPU core.

## Environment

| Variable | Purpose |
| --- | --- |
| `OPENAI_API_KEY` | Optional. Users bring their own key (Credentials page), used for their calls, imports and summaries. If set, this pays for users without a key. |
| `LIVE_MODEL` | Voice model. Default `gpt-live-1.1`. |
| `DELEGATE_MODEL` | Model GPT-Live delegates tool calls/reasoning to. Default `gpt-6-luna`. |
| `BUILD_MODEL` / `QA_MODEL` | Website-to-agent drafting / post-call summaries. Default `gpt-6-luna`. |
| `SESSION_SECRET` | **Required in production.** Signs sessions and media-stream tokens, and encrypts stored Twilio tokens and OpenAI keys (AES-256-GCM). Changing it makes saved credentials unreadable. |
| `PUBLIC_BASE_URL` | Public https origin. Used for Twilio webhooks/streams and for checking `X-Twilio-Signature`. |
| `DATABASE_URL` | Postgres. Unset = JSON file at `data/db.json`. |
| `ALLOW_SIGNUP` | `0` closes registration. |
| `LLM_MOCK` | `1` = mock drafts/summaries (no OpenAI calls for those). |
| `LIVE_LOG` | `1` = log every GPT-Live event type. |
| `TWILIO_SKIP_SIGNATURE` | `1` = skip webhook signature checks. Local debugging only. |
| `MAX_ACTIVE_CALLS` | Live calls per replica before new calls are refused. Default 100. |
| `SCAN_CONCURRENCY` | Website scans running at once per replica (worker threads). Default 2. |
| `DRAIN_SECONDS` | Shutdown grace period if Railway does not provide `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`. Default 900. |

## How a call works

```
Caller ──► Twilio number ──POST──► /twilio/voice/:agentId   (signature checked with the owner's Auth Token)
                                     └─ creates call record, returns <Connect><Stream url=wss://…/twilio/media>
                                        with callId + signed token as <Parameter>s
Twilio ◄──WS──► /twilio/media ◄──WS──► wss://api.openai.com/v1/live/sessions  (gpt-live-1.1 → gpt-6-luna)
          mu-law 8 kHz both ways           session.start → session.started → greeting
                                            tools via delegation → save_details / end_call / transfer_call
Twilio ──POST──► /twilio/status/:agentId    (ringing, busy, no-answer, completed…)
Call ends → transcript saved → QA_MODEL summary (outcome, sentiment, next step) → webhook POST
```

Outbound calls (`Place call` in the agent rail) use `calls.create` with inline TwiML pointing at the same stream,
so inbound, outbound and browser test calls all run through one bridge (`src/live.js`).

**Tools the agent gets**

- `save_details`: name, phone, email, reason, notes (always on; drives the "captured details" in logs and webhook)
- `end_call`: hangs up after the goodbye finishes playing (toggle)
- `transfer_call`: `<Dial>`s the configured human number (when set)
- `web_search`: optional

**Webhook payload** (`call.completed`): `callId, agentId, agent, company, direction, from, to, contact, startedAt,
endedAt, durationSec, endedReason, captured, analysis{summary,outcome,sentiment,followUp}, transcript[]`.

## Lead forms, follow-up calls and the CRM

**Forms** (sidebar → Forms), two tabs per form:

1. **Form**: page heading, description, thank-you message, and the fields (short/long text, email, phone,
   dropdown, number, date, checkbox; required or not). Share the public link `/f/<formId>` or embed it with the
   iframe snippet. The page is unbranded light/dark, mobile-friendly, has a honeypot and a per-IP rate limit, and
   normalises phone numbers to E.164 (default country code per form).
2. **Follow-up call**: turn automatic calls on, pick the calling agent (its voice, persona, knowledge and Twilio
   number are used), set the delay, then write the script: opening line ("you just filled in our form"), a
   one-line description of the business, the questions to ask (in order), and the closing. **Test the follow-up
   call** runs the exact script in the browser as a simulated call, without Twilio.

When calls are on, the form shows a required consent checkbox; each submission stores the consent text, time and IP.

**CRM** (sidebar → CRM): every submission with its form answers, call status (Queued, Calling, Answered,
No answer, Failed), the answers collected on the call, an AI summary, a link to the transcript, and GoHighLevel
sync status. Leads can be called again or resynced.

**GoHighLevel** (Credentials): a sub-account Private Integration token (`contacts.readonly`, `contacts.write`) plus
the Location ID. On submit the contact is upserted (matched by email/phone), tagged, and given a note with the form
answers; after the call a second note carries the summary and answers, plus an optional "answered" tag.

**Call queue:** submissions wait in the database (`callStatus=scheduled`, `callAt`). Every replica polls every 10 s
and claims due leads with `FOR UPDATE SKIP LOCKED`, so each lead is dialled exactly once, survives restarts, and
waits a minute and retries if the replica is at capacity. Answers are saved live by a `save_answers` tool and
re-extracted from the transcript after the call.

## Layout

```
src/server.js   Express + WebSocket upgrades: auth, agents/calls/settings API, Twilio webhooks, media + test streams
src/live.js     GPT-Live bridge: session.start, audio relay, transcripts, tools, hangup/transfer, finalisation
src/agents.js   Agent config, prompt + tool generation, draft-from-website
src/calls.js    Call records (serialised patches), AI summary, webhook delivery
src/twilio.js   Per-user Twilio clients, number attach/detach, outbound calls, TwiML, signature validation
src/secrets.js  HMAC tokens, scrypt passwords, AES-256-GCM credential encryption
src/store.js    Postgres or JSON-file store (users, agents, calls, forms, submissions); atomic patches, queue claims
src/scan-worker.js  Runs website scans in worker threads (queued, time-limited)
src/forms.js    Lead forms: config, public view, submissions, DB call queue + dialer, follow-up scripts, answer extraction
src/ghl.js      GoHighLevel API v2: verify, upsert contact, tags, notes
src/scan.js     Website scan (reused)      src/llm.js  OpenAI JSON calls (reused)      src/util.js (reused)
public/         index.html (sign in), app.html/app.js/app.css (dashboard), leads.js (Forms + CRM),
                form.html (public lead form), tester.js (browser mic, HD PCM / mu-law)
scripts/        check.js, smoke.js
```

## Notes

- GPT-Live is full-duplex and handles interruptions itself. The bridge also clears Twilio's audio buffer if the
  API emits an interruption-style event, and logs any event type it doesn't recognise so it is easy to extend.
- Caller-side transcripts are taken from any `*input*transcript*` event. If the Live API doesn't emit one, the
  log shows only the agent's side. Set `LIVE_LOG=1` to see which events arrive.
- Twilio trial accounts can only call verified numbers and play a trial notice first.
