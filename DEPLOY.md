# Deploy BookedLine

Target: Ubuntu 24.04, 1 vCPU, 4 GB RAM. The compose file runs the app and Postgres only. Put TLS in front (Caddy or nginx). Do not commit `.env`.

## Server

```bash
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2
sudo usermod -aG docker "$USER"
# log out and back in so the docker group applies
git clone <this repo> bookedline && cd bookedline
git checkout bookedline
cp .env.example .env
```

Edit `.env`:

- `SESSION_SECRET` — long random string. Keep it stable. It encrypts Twilio, OpenAI, and Jobber tokens.
- `PUBLIC_BASE_URL` — `https://your.domain`
- `POSTGRES_PASSWORD` — replace `change-me`
- `OPENAI_API_KEY` — optional platform fallback. Shops can also save their own key in Settings.
- `JOBBER_CLIENT_ID` and `JOBBER_CLIENT_SECRET` — from the Jobber draft app (see below)

Then:

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:3000/api/health
```

Memory budget on a 4 GB box: Postgres is capped at 512 MB, Node at 768 MB (`--max-old-space-size=512`). That leaves room for the OS and a TLS proxy. Do not raise `MAX_ACTIVE_CALLS` on this size; the default 100 is a ceiling, not a target. A handful of live calls is the realistic load.

Logs are rotated at 10 MB × 3 files per service.

## TLS

Point a domain at the VPS and proxy `https://your.domain` to `127.0.0.1:3000`. WebSockets (`/twilio/media`, `/ws/test`) must be forwarded. Caddy does that by default:

```bash
sudo apt-get install -y caddy
# /etc/caddy/Caddyfile
# your.domain {
#   reverse_proxy 127.0.0.1:3000
# }
sudo systemctl reload caddy
```

Set `PUBLIC_BASE_URL` to that https origin and recreate the app container (`docker compose up -d`).

## Twilio

In Settings, connect the shop's Account SID and Auth Token. On the agent, set **Owner cell** to the owner's mobile in E.164 (`+1...`) and attach the shop number. Attaching sets:

- Voice webhook `POST /twilio/voice/:agentId`
- Status callback `POST /twilio/status/:agentId`
- SMS webhook `POST /twilio/sms/:agentId`

The owner cell is both the emergency transfer target and the number that receives the job SMS. The shop number is the SMS sender. A trial Twilio account can only text and call verified numbers.

## Jobber

1. Create a **draft** app in the [Jobber Developer Center](https://developer.getjobber.com/). Draft apps can connect up to 5 accounts without review.
2. Callback URL: `https://your.domain/api/jobber/callback` (must match `JOBBER_REDIRECT_URI` if you set it).
3. Enable read and write for clients, requests, and jobs.
4. Put the client id and secret in `.env`. Recreate the app container.
5. In BookedLine Settings, click **Connect Jobber** and approve access.

For a single shop you can skip the click-through and set `JOBBER_ACCESS_TOKEN` and `JOBBER_REFRESH_TOKEN` instead. If Jobber rotates the refresh token, the new value is kept in memory only — update `.env` before the next restart.

GraphQL calls use `X-JOBBER-GRAPHQL-VERSION` (default `2026-09-25`).

## OpenAI

Live calls need a key that can open `gpt-live-1.1` (override with `LIVE_MODEL`). Summaries use `gpt-6-luna` (`QA_MODEL`). Save the key under Settings, or set `OPENAI_API_KEY` as the platform fallback.

## Demo calls

No business-hours gate. A no-heat or burst-pipe call transfers to the owner cell immediately. A Spanish caller is answered in Spanish. A routine visit becomes a Jobber request and an SMS to the owner; reply `YES` to create the job.

## Updates

```bash
git pull
docker compose up -d --build
```

Postgres data stays in the `pgdata` volume. `SESSION_SECRET` must stay the same or saved credentials become unreadable.
