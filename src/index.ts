import express from "express";
import crypto from "node:crypto";
import { config } from "./config.js";
import * as db from "./db.js";
import { sendText, markAsRead } from "./whatsapp.js";
import { aiReply } from "./ai.js";
import { checkCredentials, isLoggedIn, startSession, endSession, tooManyAttempts, recordFailure, clearFailures } from "./session.js";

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

app.post("/webhook", async (req, res) => {
  if (!validSignature(req)) return res.sendStatus(401);
  let toAnswer: string[];
  try {
    toAnswer = await storeWebhook(req.body); // save first...
  } catch (e) {
    console.error("webhook store failed", e);
    return res.sendStatus(500); // ...so a database hiccup makes Meta retry instead of losing the message
  }
  res.sendStatus(200);
  for (const waId of toAnswer) answerWithAi(waId).catch((e) => console.error("auto-reply failed", e));
});

// Saves statuses and inbound messages. Returns the chats that should get an AI reply.
async function storeWebhook(body: any): Promise<string[]> {
  const toAnswer = new Set<string>();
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
        if (!fresh) continue; // Meta retried a message we already have
        markAsRead(m.id);
        if (config.autoReply && kind === "text") toAnswer.add(m.from);
      }
    }
  }
  return [...toAnswer];
}

async function answerWithAi(waId: string) {
  const contact = await db.getContact(waId);
  if (contact?.ai_paused) return;
  const reply = await aiReply(waId);
  if (!reply) return;
  const id = await sendText(waId, reply);
  await db.saveOutbound({ id, wa_id: waId, body: reply, by: "ai", at: Date.now() });
}

// ---- Sign-in (cookie session) -------------------------------------------
app.set("trust proxy", 1); // behind Railway's proxy, so req.secure / req.ip are right

function requireApi(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (isLoggedIn(req)) return next();
  res.status(401).json({ error: "Not signed in" });
}
function requirePage(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (isLoggedIn(req)) return next();
  res.redirect("/login");
}

app.post("/login", (req, res) => {
  const ip = req.ip ?? "unknown";
  if (!config.adminPassword) return res.status(500).json({ error: "The server has no ADMIN_PASSWORD set." });
  if (tooManyAttempts(ip)) return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  const user = String(req.body?.username ?? "");
  const pass = String(req.body?.password ?? "");
  if (!checkCredentials(user, pass)) {
    recordFailure(ip);
    return res.status(401).json({ error: "Wrong username or password." });
  }
  clearFailures(ip);
  startSession(req, res, user);
  res.json({ ok: true });
});
app.post("/logout", (req, res) => { endSession(req, res); res.json({ ok: true }); });

app.use("/api", requireApi);
app.get("/api/me", (req, res) => res.json({ user: isLoggedIn(req) }));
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

// Public: sign-in page and its fonts/logo. Everything else needs a session.
app.use("/assets", express.static("public/assets", { maxAge: "7d" }));
app.get("/login", (req, res) => (isLoggedIn(req) ? res.redirect("/") : res.sendFile("login.html", { root: "public" })));
app.get("/", requirePage, (_req, res) => res.sendFile("index.html", { root: "public" }));

db.initDb().then(() => app.listen(config.port, () => console.log(`WhatsApp desk on :${config.port}`)))
  .catch((e) => { console.error("Database start failed:", e.message); process.exit(1); });
