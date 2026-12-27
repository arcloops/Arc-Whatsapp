# WhatsApp Desk

A small, WhatsApp-only inbox. It connects straight to Meta's **WhatsApp Cloud API** through your Business Portfolio (no Chatwoot).

- Receives customer messages via a Meta webhook (signature verified, duplicates ignored)
- Inbox page at `/` (password protected): conversation list, replies, unread counts, delivery status
- Optional AI auto-reply from `business.md` (off by default; pauses itself in a chat once a human replies)
- SQLite storage in `data/desk.db` (Node's built-in `node:sqlite`, no native build)

## 1. Run locally

```bash
npm install
cp .env.example .env     # fill it in as you go through step 2
npm run dev
```

Meta needs a public HTTPS URL, so for local testing run `cloudflared tunnel --url http://localhost:3000` (or ngrok) and use that URL. For real use, deploy to Railway (Dockerfile + `railway.toml` included; mount a volume at `/app/data`).

## 2. Connect WhatsApp in Meta

1. **business.facebook.com** → Business Settings → confirm your **Business Portfolio** (verify the business under *Security Center* if you want to go beyond test limits).
2. **developers.facebook.com** → *My Apps* → *Create App* → type **Business**, attach it to that portfolio → add the **WhatsApp** product.
3. **WhatsApp → API Setup**: copy the **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`. Use the test number first, or *Add phone number* for the real one (it must not be registered on the WhatsApp app/Business app).
4. **App settings → Basic**: copy **App secret** → `META_APP_SECRET`.
5. **Permanent token** (the one on API Setup expires in 24h): Business Settings → *Users → System users* → add a system user (Admin) → *Add assets* → your app (full control) and your WhatsApp account → *Generate token* with `whatsapp_business_messaging` and `whatsapp_business_management`, no expiry → `WHATSAPP_ACCESS_TOKEN`.
6. **WhatsApp → Configuration → Webhook**: Callback URL `https://YOUR-HOST/webhook`, Verify token = your `WHATSAPP_VERIFY_TOKEN` → *Verify and save*, then subscribe to the **messages** field.
7. Send a WhatsApp message to the number; it appears in the inbox. Log in with `ADMIN_USER` / `ADMIN_PASSWORD`.

## Rules to know

- You can reply freely for **24 hours** after the customer's last message. After that WhatsApp requires an approved **template** (the inbox blocks free text then; template sending is the natural next feature).
- Until the app is live and the business verified, you can only message numbers added as test recipients.

## Auto-reply (optional)

Fill `business.md`, set `ANTHROPIC_API_KEY` and `AUTO_REPLY=on`. The assistant answers only from that file and says it will check otherwise. Replying from the inbox pauses the AI for that chat; "Resume AI" turns it back on.

## Deploy on Railway

1. Put this folder in its own GitHub repo (`.env` is git-ignored, so secrets are not pushed).
2. Railway → New Project → Deploy from GitHub repo. It builds from the `Dockerfile` and health-checks `/health`.
3. **Variables** tab: add every line from your local `.env` (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `META_APP_SECRET`, `GRAPH_VERSION`, `ADMIN_USER`, `ADMIN_PASSWORD`, and the optional AI ones). Do not set `PORT`; Railway provides it.
4. **Volume:** add a volume mounted at `/app/data`, otherwise the message history is lost on every deploy.
5. **Settings → Networking → Generate Domain**, then in Meta (Omnigraam Desk → WhatsApp → Configuration) set Callback URL `https://<your-domain>/webhook`, Verify token = your `WHATSAPP_VERIFY_TOKEN`, and subscribe to **messages**.
6. Open `https://<your-domain>/` and sign in with `ADMIN_USER` / `ADMIN_PASSWORD`.

Keep a single replica: the database is a local SQLite file on the volume.
