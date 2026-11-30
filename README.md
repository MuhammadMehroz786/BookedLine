# BookedLine

AI phone receptionist for plumbing and HVAC shops, built to be resold by GoHighLevel agencies. A shop connects its own Twilio number and a Jobber account. BookedLine answers the line on **OpenAI GPT-Live**, transfers real emergencies to the owner, speaks English or Spanish, and books routine work into Jobber.

This tree started from [voice-factory](https://github.com/MuhammadMehroz786/voice-factory). Event agents, lead forms, and GoHighLevel sync are still here. The product surface is the home-service receptionist.

## Three demo scenes

1. **Emergency, any hour.** "No heat" or a burst pipe (also flooding, sewage, gas, carbon monoxide, no cooling), in English or Spanish, is live-transferred to the owner's cell. A server-side matcher on the caller transcript does this even if the model never asks. The `report_situation` tool is the second path: an emergency category transfers immediately, and the model does not choose the action. There is no business-hours gate.
2. **Spanish.** As soon as caller speech is recognized as Spanish, the server tells the voice model to continue only in Spanish.
3. **Routine booking.** The agent collects name, phone, address, problem, and a time window, creates or reuses the Jobber client, and opens a Jobber request. The owner gets an SMS from the shop number and replies `YES` to turn it into a job.

A missed inbound call (`no-answer`, `busy`, `failed`, or `canceled` / abandoned) texts the caller back from the shop number.

## Run it

Requires Node 22+.

```bash
npm ci
cp .env.example .env     # set SESSION_SECRET (users add their own OpenAI key in the app)
npm run dev              # http://localhost:3000
npm run check            # syntax + strict-schema validation
npm run smoke            # offline end-to-end test (mock GPT-Live, mock Twilio, mock Jobber)
```

`npm run smoke` places no real calls and sends no real SMS. Set `DATABASE_URL` to run the same script against Postgres.

For a live demo, deploy with [DEPLOY.md](DEPLOY.md) (Ubuntu 24.04, 1 vCPU / 4 GB, Docker Compose: app + Postgres) or run a tunnel and set `PUBLIC_BASE_URL`.

## Configure a live demo

Nothing secret is committed. Copy `.env.example` to `.env` or set the variables on the host.

**OpenAI.** A key that can open the voice model (`LIVE_MODEL`, default `gpt-live-1.1`). Save it under Settings → OpenAI, or set `OPENAI_API_KEY` as a fallback for shops that have not saved a key. Summaries use `QA_MODEL` (default `gpt-6-luna`).

**Twilio.** Settings → Twilio: the shop's Account SID and Auth Token. On the plumbing or HVAC agent, set **Owner cell** to the owner's mobile in E.164. Attach the shop number. That sets the voice webhook, the status callback, and the SMS webhook (`/twilio/sms/:agentId`). The owner cell receives both the emergency transfer and the job-confirmation SMS. The shop number is the SMS sender. Trial accounts can only reach verified numbers.

**Jobber.** Create a draft app at [developer.getjobber.com](https://developer.getjobber.com/docs/). Draft apps connect up to 5 accounts without review. Set the callback URL to `https://<your host>/api/jobber/callback`, and enable read/write for clients, requests, and jobs. Put `JOBBER_CLIENT_ID` and `JOBBER_CLIENT_SECRET` in the environment, then Settings → Connect Jobber. GraphQL uses `https://api.getjobber.com/api/graphql` with `X-JOBBER-GRAPHQL-VERSION` (default `2026-09-25`).

A single-shop demo can set `JOBBER_ACCESS_TOKEN` and `JOBBER_REFRESH_TOKEN` instead of the OAuth click-through. If Jobber rotates the refresh token, the new value stays in memory only — update the environment before the next restart.

`SESSION_SECRET` signs sessions and encrypts Twilio, OpenAI, and Jobber tokens. Keep it stable.

## What the smoke test mocks

| Piece | Live demo | `npm run smoke` |
| --- | --- | --- |
| GPT-Live audio | OpenAI Live API | Local mock websocket |
| Twilio calls and SMS | Shop account | `TWILIO_MOCK=1` records transfers and SMS |
| Jobber GraphQL | Draft-app OAuth | `JOBBER_MOCK=1` in-memory clients, requests, and jobs |
| Emergency transfer | `<Dial>` to the owner cell | Asserts the transfer was requested with the owner number |
| Spanish switch | Instruction appended to the live session | Asserts that instruction |
| Missed-call text | Twilio Messages API | Asserts the recorded SMS |
| Owner YES | Inbound SMS webhook → `jobCreate` | Asserts one confirmed job, and that a second YES does not create another |

## How an emergency is guaranteed

For the plumbing and HVAC presets only:

- Caller transcripts are matched against fixed English and Spanish phrases (`src/emergency.js`). A match calls Twilio `<Dial>` on the owner cell. The model is told to say one sentence; the transfer does not wait for it to agree.
- `report_situation` takes a category enum. `no_heat`, `no_cool`, `burst_pipe`, `sewage`, `gas`, and `co` transfer the same way. `routine` does not.
- `book_job` refuses if the details themselves look like an emergency.

Other roles keep the original `transfer_call` behavior and are not auto-transferred.

## Jobber booking

On `book_job`, BookedLine searches clients by phone, creates the client and a property when needed, and creates a **request** for the caller's window (the window is stored in the title, not guessed into a clock time). The owner SMS asks for `YES`. That reply creates a **job** on the same client and property and writes a client note. A caller's YES does not confirm anything; only the owner cell does.

## Environment

See `.env.example`. The voice-factory variables (`LIVE_MODEL`, `SESSION_SECRET`, `PUBLIC_BASE_URL`, `DATABASE_URL`, `MAX_ACTIVE_CALLS`, …) still apply. BookedLine adds `JOBBER_CLIENT_ID`, `JOBBER_CLIENT_SECRET`, `JOBBER_REDIRECT_URI`, `JOBBER_GRAPHQL_VERSION`, `JOBBER_ACCESS_TOKEN`, `JOBBER_REFRESH_TOKEN`, and `MISSED_TEXT_DELAY_MS`.

## Layout

```
src/server.js      HTTP, Twilio voice/status/SMS webhooks, Jobber OAuth callback
src/live.js        GPT-Live bridge, emergency transfer, language switch
src/emergency.js   Emergency phrases (no clock)
src/language.js    English / Spanish detection
src/booking.js     Routine booking and the YES confirmation
src/jobber.js      Jobber OAuth + GraphQL
src/sms.js         Missed-call text-back and the owner SMS
src/agents.js      Presets, including plumbing dispatcher and HVAC receptionist
Dockerfile         docker-compose.yml    DEPLOY.md
```

Lead forms, the CRM, and GoHighLevel sync behave as they did in voice-factory. Agency orgs, white-label branding, and per-client billing are not in this build.
