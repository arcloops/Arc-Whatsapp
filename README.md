# WhatsApp Desk

A small, WhatsApp-only inbox. It connects straight to Meta's **WhatsApp Cloud API** through your Business Portfolio (no Chatwoot).

- Receives customer messages via a Meta webhook (signature verified, duplicates ignored)
- Inbox at `/` behind a sign-in page (cookie session, 7 days, failed attempts rate-limited): conversation list with search and unread filter, replies, delivery status, a banner when the 24-hour reply window has closed; works on phones
- Messages are saved **before** Meta is answered, so a database hiccup returns an error and Meta retries instead of losing the message
- Optional AI auto-reply from `business.md` (off by default; pauses itself in a chat once a human replies)
- PostgreSQL storage (`DATABASE_URL`); tables are created automatically on start

## 1. Run locally

```bash
npm install
cp .env.example .env     # fill it in as you go through step 2
npm run dev
```

You need a Postgres database (`DATABASE_URL` in `.env`; on Railway use the Postgres service's *public* URL for local runs). Meta needs a public HTTPS URL, so for local testing run `cloudflared tunnel --url http://localhost:3000` (or ngrok) and use that URL. For real use, deploy to Railway (Dockerfile + `railway.toml` included; add a Postgres service).

## 2. Connect WhatsApp in Meta

1. **business.facebook.com** → Business Settings → confirm your **Business Portfolio** (verify the business under *Security Center* if you want to go beyond test limits).
2. **developers.facebook.com** → *My Apps* → *Create App* → type **Business**, attach it to that portfolio → add the **WhatsApp** product.
3. **WhatsApp → API Setup**: copy the **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`. Use the test number first, or *Add phone number* for the real one (it must not be registered on the WhatsApp app/Business app).
4. **App settings → Basic**: copy **App secret** → `META_APP_SECRET`.
5. **Permanent token** (the one on API Setup expires in 24h): Business Settings → *Users → System users* → add a system user (Admin) → *Add assets* → your app (full control) and your WhatsApp account → *Generate token* with `whatsapp_business_messaging` and `whatsapp_business_management`, no expiry → `WHATSAPP_ACCESS_TOKEN`.
6. **Webhook**: in the app's *Use cases → Customize → Step 2. Production setup → Configure Webhooks*, set Callback URL `https://YOUR-HOST/webhook` and Verify token = your `WHATSAPP_VERIFY_TOKEN` → *Verify and save*, then subscribe to the **messages** field.
   Meta only delivers real customer messages once the app is **published** (Live). While it is unpublished you only get test webhooks from the dashboard.
7. Send a WhatsApp message to the number; it appears in the inbox. Sign in at `/login` with `ADMIN_USER` / `ADMIN_PASSWORD`.

## Rules to know

- You can reply freely for **24 hours** after the customer's last message. After that WhatsApp requires an approved **template** (the inbox blocks free text then; template sending is the natural next feature).
- A WhatsApp number's webhook goes to one place: pointing it here stops another system (for example Chatwoot) from receiving that number's messages.
- `SESSION_SECRET` (optional) signs the sign-in cookie. If unset it is derived from `ADMIN_PASSWORD` and `META_APP_SECRET`, so changing either signs everyone out.

## Auto-reply (optional)

Fill `business.md`, set `ANTHROPIC_API_KEY` and `AUTO_REPLY=on`. The assistant answers only from that file and says it will check otherwise. Replying from the inbox pauses the AI for that chat; "Resume AI" turns it back on.

## Deploy on Railway

1. Repo on GitHub (`.env` is git-ignored, so secrets are not pushed).
2. Railway → New Project → **Deploy from GitHub repo** (builds from the `Dockerfile`, health check `/health`).
3. In the same project: **+ New → Database → PostgreSQL**.
4. On the `whatsapp-desk` service → **Variables**: add `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (use the internal address; replace `Postgres` with your database service's name), plus `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `META_APP_SECRET`, `GRAPH_VERSION`, `ADMIN_USER`, `ADMIN_PASSWORD` (and the optional AI ones). Do not set `PORT`.
5. **Settings → Networking → Generate Domain**, then in Meta (Omnigraam Desk → WhatsApp → Configuration) set Callback URL `https://<your-domain>/webhook`, Verify token = `WHATSAPP_VERIFY_TOKEN`, and subscribe to **messages**.
6. Open `https://<your-domain>/` and sign in with `ADMIN_USER` / `ADMIN_PASSWORD`.

No volume is needed: messages live in Postgres and survive redeploys.

## Leads and team roles

- **Inbox** (`/`) and **Leads** (`/leads`) share one top bar. Every contact is a lead with a status (New, Contacted, Qualified, Won, Lost), an assignee and notes.
- The account from `ADMIN_USER` / `ADMIN_PASSWORD` is the **owner**: always an admin, not listed in the team.
- Admins add teammates from Leads → Team, each with a username, password and role.
  - **Admin**: manages the team, resets passwords, reassigns any lead.
  - **Employee**: uses the inbox and leads, can take an unassigned lead or release their own, cannot manage the team.
- Role changes and removals apply on the next request. Removing someone unassigns their leads.
- `PG_POOL_MAX` (optional) caps database connections; default 10.
- `WHATSAPP_BUSINESS_ACCOUNT_ID` (optional): lets Settings show which apps are subscribed to the WhatsApp account.

## Inviting teammates

Team → Invite a teammate: enter an email and a role. The invitee opens the link, chooses their own name and password, and lands in the dashboard. They sign in later with that email. Links work once and expire after 7 days. Admins can revoke pending invites.

Email delivery uses [Resend](https://resend.com). Set these on the server:

- `RESEND_API_KEY`: your Resend API key
- `MAIL_FROM`: sender on a domain you verified in Resend, for example `Arcloops Desk <desk@yourdomain.com>`
- `PUBLIC_URL` (optional): the site address used in invite links

Without them the Team page still creates the invite and shows the link once so you can send it yourself.

## Pages and the AI assistant

Overview, Inbox, Contacts, AI assistant, Team and Settings share one icon rail (Omnigraam look).

- **Inbox:** All / Mine / Unassigned / Resolved, chat owner, Resolve and Reopen, private notes, delivery status with Meta's failure reason, and a per-chat AI switch.
- **AI assistant (admins):** choose Off, Suggest replies (a person approves each draft) or Reply automatically. Teach it with a business description, a website the desk reads, and a product and price list. It answers only from those, and marks a chat "Needs a person" when it cannot answer or the customer asks for a human. Every action is listed under Activity.
- Needs `ANTHROPIC_API_KEY` on the server. Optional: `AI_MODEL`, `ANTHROPIC_BASE_URL`.
- Stylesheets and scripts are revalidated on every load, so a redesign reaches everyone at once.

## Campaigns and bulk contacts (admins)

The **Campaigns** page has three tabs:

- **Contact lists**: paste numbers (one per line, optional name) or load a CSV, up to 5,000 at a time. Numbers are cleaned (`01712345678` becomes `8801712345678`, duplicates and invalid rows are dropped). The importer must tick that these people agreed to receive WhatsApp messages; their name is stored as the source of consent.
- **Templates**: lists your WhatsApp templates and their review status, and submits new ones to Meta (needs `WHATSAPP_BUSINESS_ACCOUNT_ID`). WhatsApp only lets you start a conversation with an approved template.
- **Campaigns**: pick a list and an approved template, fill the variables (contact's first name or fixed text), send a test to your own number, review the count and rough cost, then send. Progress, delivered/read counts and per-person failures show live. You can pause, resume or cancel. Five failures in a row pause the campaign automatically. A campaign interrupted by a restart continues where it stopped.

Safeguards: only opted-in people are sent to; a customer replying `STOP` is opted out for good (importing them again does not undo it) and `START` opts them back in; templates with images or button variables are not offered. Sending runs at about 4 messages a second. Meta caps how many different people you can start a conversation with in 24 hours (250, 2,000, 10,000, 100,000, then unlimited). Check the current tier in WhatsApp Manager under Messaging limits.

`GRAPH_BASE_URL` (optional) points the app at a different Graph API address, for testing.

### Images, videos and documents in campaigns

A template whose header is an image, video or document can be used in a campaign: choose it, attach the file, and every recipient gets that file with the message. Limits: JPG or PNG up to 5 MB, MP4 up to 16 MB, PDF/Word/Excel/PowerPoint/text up to 16 MB. The file is uploaded to WhatsApp (media ids last 30 days). Create the media template itself in WhatsApp Manager, where Meta reviews it; the desk's template form covers text-only templates.

## File storage (Cloudflare R2, optional)

With R2 configured the desk saves photos, voice notes, videos and documents that customers send, shows them in the chat, and keeps a copy of campaign attachments (WhatsApp forgets uploaded files after 30 days; the desk re-uploads the stored copy when an old campaign is started). Files are private and opened through links that expire after 5 minutes.

Set these on the server:

| Variable | Value |
|---|---|
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | R2 API token access key |
| `R2_SECRET_ACCESS_KEY` | R2 API token secret |
| `R2_BUCKET` | bucket name (keep the bucket private) |

Settings shows whether storage is working. Without these variables everything else works; customer files appear only as a label such as `[image]`.
