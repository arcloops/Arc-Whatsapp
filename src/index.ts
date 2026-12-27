import express from "express";
import crypto from "node:crypto";
import { config } from "./config.js";
import * as db from "./db.js";
import { sendText, markAsRead } from "./whatsapp.js";
import { aiReply } from "./ai.js";

const app = express();

// keep raw body so we can verify Meta's signature
app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));

app.get("/health", (_req, res) => res.json({ ok: true }));

// ---- Meta webhook -------------------------------------------------------
app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === config.verifyToken && config.verifyToken) {
    return res.status(200).send(String(req.query["hub.challenge"]));
  }
  res.sendStatus(403);
});

function validSignature(req: any): boolean {
  if (!config.appSecret) return true; // dev only; set META_APP_SECRET in production
  const sig = String(req.get("x-hub-signature-256") ?? "");
  const expected = "sha256=" + crypto.createHmac("sha256", config.appSecret).update(req.rawBody ?? "").digest("hex");
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

app.post("/webhook", (req, res) => {
  if (!validSignature(req)) return res.sendStatus(401);
  res.sendStatus(200); // answer fast; Meta retries otherwise
  handleWebhook(req.body).catch((e) => console.error("webhook error", e));
});

async function handleWebhook(body: any) {
  for (const entry of body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      const names: Record<string, string> = {};
      for (const c of v.contacts ?? []) names[c.wa_id] = c.profile?.name;

      for (const s of v.statuses ?? []) await db.setStatus(s.id, s.status);

      for (const m of v.messages ?? []) {
        const kind: string = m.type;
        const text =
          m.text?.body ??
          m.button?.text ??
          m.interactive?.button_reply?.title ??
          m.interactive?.list_reply?.title ??
          m.image?.caption ??
          `[${kind}]`;
        const fresh = await db.saveInbound({
          id: m.id, wa_id: m.from, name: names[m.from], body: text, kind, at: Number(m.timestamp) * 1000,
        });
        if (!fresh) continue;
        markAsRead(m.id);

        const contact = await db.getContact(m.from);
        if (config.autoReply && !contact?.ai_paused && kind === "text") {
          const reply = await aiReply(m.from);
          if (reply) {
            const id = await sendText(m.from, reply);
            await db.saveOutbound({ id, wa_id: m.from, body: reply, by: "ai", at: Date.now() });
          }
        }
      }
    }
  }
}

// ---- Inbox (password protected) ----------------------------------------
function auth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!config.adminPassword) return res.status(500).send("Set ADMIN_PASSWORD in .env");
  const [u, p] = Buffer.from((req.get("authorization") ?? "").replace(/^Basic /, ""), "base64").toString().split(":");
  const ok = (a: string, b: string) => a?.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  if (ok(u ?? "", config.adminUser) && ok(p ?? "", config.adminPassword)) return next();
  res.set("WWW-Authenticate", 'Basic realm="WhatsApp desk"').sendStatus(401);
}

app.use("/api", auth);
app.get("/api/status", (_req, res) =>
  res.json({ connected: !!(config.token && config.phoneNumberId), autoReply: config.autoReply && !!config.anthropicKey }));
app.get("/api/contacts", async (_req, res) => res.json(await db.listContacts()));
app.get("/api/contacts/:wa/messages", async (req, res) => { await db.markRead(req.params.wa); res.json(await db.listMessages(req.params.wa)); });
app.post("/api/contacts/:wa/ai", async (req, res) => { await db.setAiPaused(req.params.wa, !!req.body.paused); res.json({ ok: true });
});

app.post("/api/contacts/:wa/send", async (req, res) => {
  const text = String(req.body?.text ?? "").trim();
  if (!text) return res.status(400).json({ error: "Empty message" });
  const c = await db.getContact(req.params.wa);
  if (c && Date.now() - c.last_inbound_at > 24 * 3600 * 1000) {
    return res.status(409).json({ error: "More than 24h since the customer last wrote. WhatsApp only allows an approved template now." });
  }
  try {
    const id = await sendText(req.params.wa, text);
    await db.saveOutbound({ id, wa_id: req.params.wa, body: text, by: "agent", at: Date.now() });
    await db.setAiPaused(req.params.wa, true); // a human replied: stop the bot in this chat
    res.json({ ok: true });
  } catch (e: any) {
    res.status(502).json({ error: e.message });
  }
});

app.use(auth, express.static("public"));

db.initDb().then(() => app.listen(config.port, () => console.log(`WhatsApp desk on :${config.port}`)))
  .catch((e) => { console.error("Database start failed:", e.message); process.exit(1); });
