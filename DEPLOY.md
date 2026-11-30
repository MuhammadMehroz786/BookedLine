# Deploy BookedLine

A single Ubuntu 24.04 VPS with 1 vCPU and 4 GB of RAM is enough for a demo: one Node process and Postgres. Nothing here buys a phone number or sends a real text until you add your own Twilio account.

## 1. Server

Install Docker Engine and the Compose plugin from Docker’s Ubuntu instructions. Open port 443 (and 80 for certificate setup). Point your DNS A record at the VPS.

```bash
git clone https://github.com/MuhammadMehroz786/BookedLine.git
cd BookedLine
git checkout bookedline   # or main, once this branch is merged
cp .env.example .env
```

Edit `.env`:

| Variable | What to set |
| --- | --- |
| `SESSION_SECRET` | A long random string. Keep it stable. It encrypts saved Twilio, OpenAI and Jobber tokens. |
| `PUBLIC_BASE_URL` | `https://your-domain.example` with no trailing slash. Twilio signs webhooks against this. |
| `POSTGRES_PASSWORD` | A long password made of letters and numbers. |
| `OPENAI_API_KEY` | Optional platform key. Agencies can also save their own key in the app. Shops use the agency key unless they paste one. |
| `JOBBER_CLIENT_ID` / `JOBBER_CLIENT_SECRET` | From a [Jobber draft app](https://developer.getjobber.com/docs/). Redirect URL: `https://your-domain.example/api/jobber/callback`. |
| `ALLOW_SIGNUP` | `1` while you are creating the first agency. Set `0` later if you want to close public sign-up. |

Do not commit `.env`.

## 2. Start

```bash
docker compose up -d --build
docker compose ps
```

The app listens on port 3000. Postgres is not published to the internet. Memory is capped (about 512 MB for Postgres and 1 GB for Node) so the box still has room for the OS and a TLS proxy.

Check `http://127.0.0.1:3000/api/health` on the server. `ok` should be true.

## 3. HTTPS

Put Caddy or nginx in front, with a certificate for `PUBLIC_BASE_URL`. Proxy HTTP and WebSocket upgrades (`/twilio/media`, `/ws/test`) to `127.0.0.1:3000`. Twilio will not call a plain http URL.

Example Caddy site block:

```
your-domain.example {
  reverse_proxy 127.0.0.1:3000
}
```

## 4. Twilio, OpenAI, Jobber

See the README section “Live demo”. In short: an agency admin saves the Twilio Account SID and Auth Token (or you set `OPENAI_API_KEY` and the agency saves Twilio). Attach a number you already own. Set the Jobber redirect to the callback URL above and connect Jobber from Settings. No number is purchased by this app.

## 5. A client’s own domain

In the agency’s **Your brand** page, set a hostname such as `calls.agency.example`. Create a DNS record for it to this same VPS, and add that hostname to the TLS proxy. Visitors to that host get the agency’s login page. Their dashboard, forms and texts use the agency name and colors.

## 6. Updates

```bash
git pull
docker compose up -d --build
```

Live calls finish on the old process only for as long as Docker gives it to stop. For a demo, deploy when the phone is quiet.
