# BookedLine

BookedLine is a white-label AI phone receptionist for plumbing and HVAC shops. Marketing agencies resell it under their own name (many of them already live in GoHighLevel). Shop owners get a short setup: business info, hours, services, the owner’s emergency cell, language, Jobber, and a phone number.

The voice line runs on OpenAI’s realtime voice API and Twilio. Routine visits are written to Jobber. Emergencies are transferred by the server, not left to the model.

## What a caller gets

1. **No heat, or a burst pipe.** The server hears the emergency and live-transfers to the owner’s cell at any hour, including nights and weekends.
2. **Spanish.** If the shop allows it, a Spanish-speaking caller is answered in Spanish as soon as their words are recognized.
3. **A routine job.** The receptionist books the requested window in Jobber, texts the owner a summary, and a reply of YES confirms it.

Missed calls get a text back on the shop’s Twilio number.

## Accounts

- **Agency admin.** Creates client shops, switches into them, and sets the logo, brand name, colors and custom domain. Can store Twilio and OpenAI keys that every shop uses unless that shop saves its own.
- **Shop user.** Sees only their shop. If they belong to an agency, the dashboard, login, public forms and texts show the agency brand and do not say BookedLine.

Per-client billing is a placeholder. No payment provider is connected, and nothing is charged.

## Run it locally

Node 22+.

```bash
npm ci
cp .env.example .env
npm run dev          # http://localhost:3000
npm run check
npm run smoke        # offline, including emergency transfer, Spanish, SMS, Jobber (mocked) and agency isolation
```

Set `SESSION_SECRET` in `.env`. Leave `JOBBER_CLIENT_ID` empty to keep bookings local. `LLM_MOCK=1` skips real OpenAI calls for drafts and summaries. The browser test call on the receptionist page talks to the live API unless you point `OPENAI_LIVE_URL` at a mock.

`docker compose up --build` runs the app and Postgres. See [DEPLOY.md](DEPLOY.md) for a 1 vCPU / 4 GB Ubuntu host.

## Live demo

You need accounts you already have. This app does not sign up for Twilio, OpenAI or Jobber, and it does not buy a phone number.

1. **OpenAI.** Either set `OPENAI_API_KEY` in the environment, or in the agency (or shop) settings paste a key that can use `LIVE_MODEL` (default `gpt-live-1.1`). A shop key wins over the agency key, which wins over the environment key.
2. **Twilio.** In the agency’s platform settings (or the shop’s Settings page) save an Account SID and Auth Token. Attach a number you already own to the receptionist. `PUBLIC_BASE_URL` must be the public `https` origin Twilio can reach. Voice, status and SMS webhooks are set on that number when you attach it:
   - `POST /twilio/voice/:agentId`
   - `POST /twilio/status/:agentId`
   - `POST /twilio/sms/:agentId`
3. **Jobber.** Create a draft app in the [Jobber Developer Center](https://developer.getjobber.com/docs/). Set `JOBBER_CLIENT_ID`, `JOBBER_CLIENT_SECRET`, and the redirect URL to `https://<your host>/api/jobber/callback`. Put the GraphQL version in `JOBBER_API_VERSION` (default `2025-04-16`). In the shop, open Settings and connect Jobber. The app finds or creates the client, then creates a job for the requested window (or a request if Jobber has no property yet). YES from the owner’s cell marks that booking confirmed and updates the job instructions.

`JOBBER_MOCK=1` or a shop with no Jobber connection stores the booking locally and still sends the owner text (or records it, if Twilio is not connected). `SMS_MOCK=1` records texts without sending them.

## Layout

```
src/server.js          HTTP, auth, Twilio voice/status, WebSockets
src/pages.js           marketing pages: site/layout.html (nav + footer) around site/pages/*.html
src/product-routes.js  onboarding, agencies, brand, Jobber, bookings, billing placeholder
src/live.js            voice bridge, emergency transfer, Spanish switch, book_job
src/emergency.js       server-side emergency phrases (English and Spanish)
src/language.js        Spanish detection
src/jobber.js          Jobber OAuth and GraphQL
src/sms.js             missed-call text, job summary, YES handling
src/onboarding.js      shop setup wizard
public/                marketing site, login, dashboard
```

## Environment

See `.env.example`. `SESSION_SECRET` is required in production. `DATABASE_URL` selects Postgres; without it, data is stored in `data/db.json` (local only).
