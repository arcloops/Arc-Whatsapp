import express from "express";
import crypto from "node:crypto";
import { config } from "./config.js";
import * as db from "./db.js";
import { sendTemplate, graphGet, sendText, markAsRead } from "./whatsapp.js";
import { aiReply, aiSettings } from "./ai.js";
import { fetchSiteText } from "./site.js";
import { checkCredentials, readSession, startSession, endSession, tooManyAttempts, recordFailure, clearFailures } from "./session.js";
import { sendInviteEmail, mailConfigured } from "./mail.js";
import { hashPassword, verifyPassword, DUMMY_HASH } from "./passwords.js";

const app = express();

// Express 4 ignores rejected promises from async handlers; forward them to the error handler instead.
for (const m of ["get", "post", "patch", "delete"] as const) {
  const orig = (app as any)[m].bind(app);
  (app as any)[m] = (path: any, ...handlers: any[]) =>
    orig(path, ...handlers.map((h) => (typeof h === "function" && h.length < 4
      ? (req: any, res: any, next: any) => Promise.resolve(h(req, res, next)).catch(next) : h)));
}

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

const hooks = { lastOk: null as number | null, lastBad: null as number | null, since: Date.now() };

app.post("/webhook", async (req, res) => {
  if (!validSignature(req)) { hooks.lastBad = Date.now(); return res.sendStatus(401); }
  hooks.lastOk = Date.now();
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

      for (const s of v.statuses ?? []) {
        const e = s.errors?.[0];
        const why = e ? `${e.code ?? ""} ${e.title ?? ""}${e.error_data?.details ? ": " + e.error_data.details : e.message ? ": " + e.message : ""}`.trim() : undefined;
        if (why) console.error("message status error", s.id, s.status, why);
        await db.setStatus(s.id, s.status, why);
      }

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
        if (kind === "text") toAnswer.add(m.from); // answerWithAi checks the AI mode and the chat switch
      }
    }
  }
  return [...toAnswer];
}

async function answerWithAi(waId: string) {
  const contact = await db.getContact(waId);
  if (!contact || contact.ai_paused) return;
  const settings = await aiSettings();
  if (settings.mode === "off") return;
  const r = await aiReply(waId, settings);
  if (r.error) { if (config.anthropicKey) await db.logAi({ wa_id: waId, action: "error", input: r.input, error: r.error }); return; }
  if (r.handoff) {
    await db.updateLead(waId, { needs_human: 1 });
    await db.saveNote({ id: "note_" + crypto.randomUUID(), wa_id: waId, body: "AI handed this chat to a person.", by: "ai", at: Date.now() });
    await db.logAi({ wa_id: waId, action: "handoff", input: r.input });
    return;
  }
  if (!r.text) return;
  if (settings.mode === "auto") {
    const id = await sendText(waId, r.text);
    await db.saveOutbound({ id, wa_id: waId, body: r.text, by: "ai", at: Date.now() });
    await db.logAi({ wa_id: waId, action: "replied", input: r.input, output: r.text });
  } else {
    await db.updateLead(waId, { ai_draft: r.text });
    await db.logAi({ wa_id: waId, action: "drafted", input: r.input, output: r.text });
  }
}

// ---- Sign-in (cookie session) -------------------------------------------
app.set("trust proxy", 1); // behind Railway's proxy, so req.secure / req.ip are right

type Who = { id: number | null; name: string; username: string; role: db.Role };
const whoOf = (req: express.Request) => (req as any).who as Who;

// The owner account (ADMIN_USER / ADMIN_PASSWORD from the environment) has no database row and is always an admin.
// Everyone else is looked up on every request, so removing someone or changing their role takes effect at once.
async function whoIs(req: express.Request): Promise<Who | null> {
  const sess = readSession(req);
  if (!sess) return null;
  if (sess.m === null) return sess.u === config.adminUser ? { id: null, name: config.adminUser, username: config.adminUser, role: "admin" } : null;
  const m = await db.getMemberById(sess.m);
  return m && m.username ? { id: m.id, name: m.name, username: m.username, role: m.role } : null;
}
async function requireApi(req: express.Request, res: express.Response, next: express.NextFunction) {
  try {
    const w = await whoIs(req);
    if (!w) return res.status(401).json({ error: "Not signed in" });
    (req as any).who = w; next();
  } catch (e) { next(e); }
}
async function requirePage(req: express.Request, res: express.Response, next: express.NextFunction) {
  try { return (await whoIs(req)) ? next() : res.redirect("/login"); } catch (e) { next(e); }
}
function adminOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (whoOf(req).role !== "admin") return res.status(403).json({ error: "Only admins can do that." });
  next();
}

app.post("/login", async (req, res) => {
  const ip = req.ip ?? "unknown";
  if (!config.adminPassword) return res.status(500).json({ error: "The server has no ADMIN_PASSWORD set." });
  if (tooManyAttempts(ip)) return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  const user = String(req.body?.username ?? "").trim();
  const pass = String(req.body?.password ?? "");

  let ok = false, memberId: number | null = null;
  if (user.toLowerCase() === config.adminUser.toLowerCase()) {
    ok = checkCredentials(config.adminUser, pass);
  } else {
    const m = user ? await db.getMemberByUsername(user) : undefined;
    ok = await verifyPassword(pass, m?.password_hash ?? DUMMY_HASH) && !!m?.password_hash; // same work either way
    if (ok) memberId = m!.id;
  }
  if (!ok) { recordFailure(ip); return res.status(401).json({ error: "Wrong username or password." }); }
  clearFailures(ip);
  startSession(req, res, memberId === null ? config.adminUser : user, memberId);
  res.json({ ok: true });
});
app.post("/logout", (req, res) => { endSession(req, res); res.json({ ok: true }); });

// ---- Invites: public side (the invitee has no account yet) ------------------
const sha = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

app.get("/invite/:token", (_req, res) => res.sendFile("invite.html", { root: "public" }));
app.get("/api/invite/:token", async (req, res) => {
  const inv = await db.findInvite(sha(req.params.token));
  if (!inv) return res.status(404).json({ error: "This invite link is invalid, already used or expired. Ask an admin for a new one." });
  res.json({ email: inv.email, role: inv.role, invited_by: inv.invited_by });
});
app.post("/api/invite/:token/accept", async (req, res) => {
  const ip = req.ip ?? "unknown";
  if (tooManyAttempts(ip)) return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  const inv = await db.findInvite(sha(req.params.token));
  if (!inv) { recordFailure(ip); return res.status(404).json({ error: "This invite link is invalid, already used or expired. Ask an admin for a new one." }); }
  const name = String(req.body?.name ?? "").trim().slice(0, 60);
  const password = String(req.body?.password ?? "");
  if (!name) return res.status(400).json({ error: "Enter your name." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  const id = await db.acceptInvite(inv, name, await hashPassword(password));
  if (id === null) return res.status(409).json({ error: "This email already has an account, or the invite was just used. Try signing in." });
  startSession(req, res, inv.email, id);
  res.json({ ok: true });
});

app.use("/api", requireApi);
app.get("/api/me", (req, res) => { const w = whoOf(req); res.json({ id: w.id, name: w.name, username: w.username, role: w.role, owner: config.adminUser }); });
app.get("/api/status", async (_req, res) => {
  const a = await aiSettings();
  res.json({ connected: !!(config.token && config.phoneNumberId), ai: { mode: a.mode, key: !!config.anthropicKey } });
});
app.get("/api/overview", async (_req, res) => res.json(await db.overview()));
app.get("/api/contacts", async (_req, res) => res.json(await db.listContacts()));
app.get("/api/contacts/:wa/messages", async (req, res) => { await db.markRead(req.params.wa); res.json(await db.listMessages(req.params.wa)); });
app.post("/api/contacts/:wa/ai", async (req, res) => { await db.setAiPaused(req.params.wa, !!req.body.paused); res.json({ ok: true });
});

app.post("/api/contacts/:wa/note", async (req, res) => {
  const text = String(req.body?.text ?? "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: "Empty note" });
  await db.saveNote({ id: "note_" + crypto.randomUUID(), wa_id: req.params.wa, body: text, by: whoOf(req).name, at: Date.now() });
  res.json({ ok: true });
});

// Ask the AI for a suggested reply right now (the agent still decides whether to send it).
app.post("/api/contacts/:wa/draft", async (req, res) => {
  if (!config.anthropicKey) return res.status(409).json({ error: "The AI is not connected yet. An admin needs to add an Anthropic key." });
  const r = await aiReply(req.params.wa);
  if (r.error) return res.status(409).json({ error: r.error });
  if (r.handoff) return res.status(200).json({ text: null, handoff: true });
  await db.updateLead(req.params.wa, { ai_draft: r.text });
  await db.logAi({ wa_id: req.params.wa, action: "drafted", input: r.input, output: r.text ?? "" });
  res.json({ text: r.text });
});

// ---- AI knowledge and settings (admins) -----------------------------------------
const AI_KEYS = { mode: "ai_mode", business: "ai_business", website: "ai_website", products: "ai_products", instructions: "ai_instructions" } as const;
app.get("/api/ai", adminOnly, async (_req, res) => {
  const a = await aiSettings();
  res.json({ ...a, websiteText: a.websiteText ? a.websiteText.slice(0, 1200) + (a.websiteText.length > 1200 ? " …" : "") : "", model: config.aiModel, key: !!config.anthropicKey });
});
app.put("/api/ai", adminOnly, async (req, res) => {
  const b = req.body ?? {};
  if ("mode" in b && !["off", "suggest", "auto"].includes(b.mode)) return res.status(400).json({ error: "Mode must be off, suggest or auto." });
  if (b.mode && b.mode !== "off" && !config.anthropicKey) return res.status(409).json({ error: "Add an Anthropic key on the server first, then turn the AI on." });
  const limits: Record<string, number> = { business: 4000, website: 300, products: 60000, instructions: 3000 };
  for (const k of Object.keys(AI_KEYS) as (keyof typeof AI_KEYS)[]) {
    if (!(k in b)) continue;
    const v = String(b[k] ?? "").slice(0, limits[k] ?? 20);
    if (k === "website" && v && !/^https?:\/\//i.test(v)) return res.status(400).json({ error: "The website address must start with http:// or https://" });
    await db.setSetting(AI_KEYS[k], v);
    if (k === "website" && !v) { await db.setSetting("ai_website_text", ""); await db.setSetting("ai_website_at", "0"); }
  }
  res.json({ ok: true });
});
app.post("/api/ai/website", adminOnly, async (_req, res) => {
  const url = (await aiSettings()).website;
  if (!url) return res.status(400).json({ error: "Save the website address first." });
  try {
    const text = await fetchSiteText(url);
    if (text.length < 80) return res.status(422).json({ error: "The site had almost no readable text." });
    await db.setSetting("ai_website_text", text); await db.setSetting("ai_website_at", String(Date.now()));
    res.json({ ok: true, chars: text.length });
  } catch (e: any) { res.status(422).json({ error: e.message || "Could not read that website." }); }
});
app.get("/api/ai/log", adminOnly, async (_req, res) => res.json(await db.listAiLog(100)));

// ---- Leads and team ---------------------------------------------------
app.get("/api/team", async (_req, res) => res.json(await db.listTeam()));

app.get("/api/team/invites", adminOnly, async (_req, res) => res.json({ invites: await db.listInvites(), emailConfigured: mailConfigured() }));

app.post("/api/team/invites", adminOnly, async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const role = req.body?.role === "admin" ? "admin" : "employee";
  if (!EMAIL_RE.test(email) || email.length > 120) return res.status(400).json({ error: "Enter a valid email address." });
  if (email === config.adminUser.toLowerCase() || (await db.getMemberByUsername(email))) return res.status(409).json({ error: "That email already has an account." });
  const token = crypto.randomBytes(32).toString("base64url");
  const who = whoOf(req);
  await db.createInvite({ email, role, tokenHash: sha(token), invitedBy: who.name, ttlMs: 7 * 24 * 3600 * 1000 });
  const base = config.publicUrl || `${req.protocol}://${req.get("host")}`;
  const link = `${base}/invite/${token}`;
  let emailed = false, emailError: string | undefined;
  if (mailConfigured()) {
    try { await sendInviteEmail(email, link, who.name, role); emailed = true; } catch (e: any) { emailError = e.message; }
  }
  res.json({ ok: true, link, emailed, emailError }); // the link is shown once so an admin can send it by hand if email is off
});

app.delete("/api/team/invites/:id", adminOnly, async (req, res) => {
  await db.deleteInvite(Number(req.params.id));
  res.json({ ok: true });
});

app.post("/api/team", adminOnly, async (req, res) => {
  const name = String(req.body?.name ?? "").trim().slice(0, 60);
  const username = String(req.body?.username ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  const role = req.body?.role === "admin" ? "admin" : "employee";
  if (!name) return res.status(400).json({ error: "Enter a name." });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: "Username: 3 to 32 letters, numbers, dots, dashes or underscores." });
  if (username === config.adminUser.toLowerCase()) return res.status(409).json({ error: "That username is reserved." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  const id = await db.addMember({ name, username, passwordHash: await hashPassword(password), role });
  if (id === null) return res.status(409).json({ error: "That name or username is already taken." });
  res.json({ id });
});

app.patch("/api/team/:id", adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || !(await db.memberExists(id))) return res.status(404).json({ error: "Team member not found." });
  const patch: { role?: db.Role; password_hash?: string } = {};
  if ("role" in (req.body ?? {})) {
    if (req.body.role !== "admin" && req.body.role !== "employee") return res.status(400).json({ error: "Role must be admin or employee." });
    if (id === whoOf(req).id && req.body.role !== "admin") return res.status(400).json({ error: "You can't remove your own admin role." });
    patch.role = req.body.role;
  }
  if ("password" in (req.body ?? {})) {
    const pw = String(req.body.password ?? "");
    if (pw.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
    patch.password_hash = await hashPassword(pw);
  }
  await db.updateMember(id, patch);
  res.json({ ok: true });
});

app.delete("/api/team/:id", adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Bad id." });
  if (id === whoOf(req).id) return res.status(400).json({ error: "You can't remove yourself." });
  await db.removeMember(id); // their leads become unassigned
  res.json({ ok: true });
});

app.post("/api/contacts", async (req, res) => {
  const wa = String(req.body?.phone ?? "").replace(/\D/g, "");
  if (wa.length < 8 || wa.length > 15) return res.status(400).json({ error: "Enter the number with country code, e.g. 8801712345678." });
  await db.createLead(wa, String(req.body?.name ?? "").trim().slice(0, 80));
  res.json({ ok: true, wa_id: wa });
});

app.patch("/api/contacts/:wa", async (req, res) => {
  const b = req.body ?? {};
  const patch: { lead_status?: string; assignee_id?: number | null; notes?: string; conv_status?: string; needs_human?: number; ai_draft?: string | null } = {};
  if ("conv_status" in b) {
    if (b.conv_status !== "open" && b.conv_status !== "resolved") return res.status(400).json({ error: "Status must be open or resolved." });
    patch.conv_status = b.conv_status; if (b.conv_status === "resolved") { patch.needs_human = 0; patch.ai_draft = null; }
  }
  if (b.clear_draft) patch.ai_draft = null;
  if ("lead_status" in b) {
    if (!(db.LEAD_STATUSES as readonly string[]).includes(b.lead_status)) return res.status(400).json({ error: "Unknown status." });
    patch.lead_status = b.lead_status;
  }
  if ("assignee_id" in b) {
    if (b.assignee_id === null || b.assignee_id === "") patch.assignee_id = null;
    else {
      const id = Number(b.assignee_id);
      if (!Number.isInteger(id) || !(await db.memberExists(id))) return res.status(400).json({ error: "That team member no longer exists." });
      patch.assignee_id = id;
    }
  }
  if ("notes" in b) patch.notes = String(b.notes ?? "").slice(0, 2000);
  if ("assignee_id" in patch && whoOf(req).role !== "admin") {
    const cur = (await db.getContact(req.params.wa))?.assignee_id ?? null;
    const me = whoOf(req).id, target = patch.assignee_id ?? null;
    const allowed = target === cur || (me !== null && ((target === me && cur === null) || (target === null && cur === me)));
    if (!allowed) return res.status(403).json({ error: "Employees can take an unassigned lead or release their own. Ask an admin to reassign." });
  }
  if (!(await db.updateLead(req.params.wa, patch))) return res.status(404).json({ error: "Lead not found." });
  res.json({ ok: true });
});

// ---- Connection check and test send (admins) ------------------------------
app.get("/api/connection", adminOnly, async (req, res) => {
  const out: any = {
    configured: { token: !!config.token, phoneNumberId: !!config.phoneNumberId, appSecret: !!config.appSecret, verifyToken: !!config.verifyToken, wabaId: !!config.wabaId },
    webhookUrl: `${req.protocol}://${req.get("host")}/webhook`,
    webhook: hooks, activity: await db.activity(), ai: { mode: (await aiSettings()).mode, key: !!config.anthropicKey },
  };
  if (config.token && config.phoneNumberId) {
    try {
      out.phone = await graphGet(`${config.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,code_verification_status,name_status,platform_type,throughput`);
      out.api = { ok: true };
    } catch (e: any) { out.api = { ok: false, error: e.message }; }
  }
  if (config.token && config.wabaId) {
    try { out.subscribed = (await graphGet(`${config.wabaId}/subscribed_apps`)).data?.map((a: any) => a.whatsapp_business_api_data?.name ?? "App") ?? []; }
    catch (e: any) { out.subscribedError = e.message; }
  }
  res.json(out);
});

app.post("/api/connection/test-send", adminOnly, async (req, res) => {
  const phone = String(req.body?.phone ?? "").replace(/\D/g, "");
  if (phone.length < 8 || phone.length > 15) return res.status(400).json({ error: "Enter the number with country code, digits only." });
  const useTemplate = req.body?.mode === "template";
  const text = String(req.body?.text ?? "").trim().slice(0, 1000) || "Test message from the Arcloops WhatsApp desk.";
  try {
    const id = useTemplate ? await sendTemplate(phone, "hello_world") : await sendText(phone, text);
    await db.createLead(phone, "");
    await db.saveOutbound({ id, wa_id: phone, body: useTemplate ? "[template: hello_world]" : text, by: "agent", at: Date.now() });
    res.json({ ok: true, id });
  } catch (e: any) { res.status(502).json({ error: e.message }); }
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
    await db.updateLead(req.params.wa, { needs_human: 0, ai_draft: null, conv_status: "open" });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(502).json({ error: e.message });
  }
});

// Public: sign-in page and its fonts/logo. Everything else needs a session.
// Stylesheets and scripts are revalidated on every load so a redesign reaches everyone at once; fonts and logos can be cached.
app.use("/assets", express.static("public/assets", {
  maxAge: "7d",
  setHeaders: (res, p) => { if (/\.(css|js)$/.test(p)) res.setHeader("Cache-Control", "no-cache"); },
}));
app.get("/login", async (req, res) => (await whoIs(req)) ? res.redirect("/") : res.sendFile("login.html", { root: "public" }));
const page = (name: string) => (_req: express.Request, res: express.Response) => { res.setHeader("Cache-Control", "no-cache"); res.sendFile(name + ".html", { root: "public" }); };
app.get("/", requirePage, page("overview"));
app.get("/inbox", requirePage, page("inbox"));
app.get("/contacts", requirePage, page("contacts"));
app.get("/leads", requirePage, (_req, res) => res.redirect("/contacts"));
app.get("/ai", requirePage, page("ai"));
app.get("/team", requirePage, page("team"));
app.get("/settings", requirePage, page("settings"));

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = Number(err?.status ?? err?.statusCode);
  if (status >= 400 && status < 500) { // e.g. malformed JSON from the client
    if (!res.headersSent) res.status(status).json({ error: "That request could not be read." });
    return;
  }
  console.error("request failed", err);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong on the server." });
});

db.initDb().then(() => app.listen(config.port, () => console.log(`WhatsApp desk on :${config.port}`)))
  .catch((e) => { console.error("Database start failed:", e.message); process.exit(1); });
