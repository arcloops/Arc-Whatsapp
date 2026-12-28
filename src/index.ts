import express from "express";
import crypto from "node:crypto";
import { config } from "./config.js";
import * as db from "./db.js";
import { sendReaction, sendTemplate, sendMedia, uploadTemplateSample, graphGet, graphPost, sendText, markAsRead, uploadMedia, downloadMedia, type Media } from "./whatsapp.js";
import { storageConfigured, putFile, getFile, signedUrl, storageCheck } from "./storage.js";
import { startCampaignWorker, paramValues, render, type Param } from "./campaigns.js";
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
const FILE_KINDS = ["image", "document", "audio", "video", "sticker"];
// Copies a file a customer sent into private storage so the team can open it later.
async function saveInboundFile(m: any, kind: string) {
  const f = m[kind];
  if (!f?.id || !storageConfigured()) return;
  try {
    const { buf, mime } = await downloadMedia(f.id);
    const key = `in/${String(m.from).replace(/\W/g, "")}/${String(m.id).replace(/[^\w.-]/g, "_")}`;
    await putFile(key, buf, mime);
    await db.setMessageMedia(m.id, key, mime, f.filename ?? null);
  } catch (e: any) { console.error("could not save customer file", m.id, e.message); }
}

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
        if (kind === "reaction") { // an emoji on one of our messages: attach it to that message, don't make a new one
          await db.saveReaction({ message_id: String(m.reaction?.message_id ?? ""), wa_id: m.from, name: names[m.from], emoji: String(m.reaction?.emoji ?? ""), at: Number(m.timestamp) * 1000 });
          continue;
        }
        const text =
          m.text?.body ??
          m.button?.text ??
          m.interactive?.button_reply?.title ??
          m.interactive?.list_reply?.title ??
          m.image?.caption ??
          m.video?.caption ??
          m.document?.caption ??
          (m.document?.filename ? `[document: ${m.document.filename}]` : `[${kind}]`);
        const fresh = await db.saveInbound({
          id: m.id, wa_id: m.from, name: names[m.from], body: text, kind, at: Number(m.timestamp) * 1000,
        });
        if (!fresh) continue; // Meta retried a message we already have
        markAsRead(m.id);
        if (FILE_KINDS.includes(kind)) void saveInboundFile(m, kind); // runs after we answer Meta
        if (FILE_KINDS.includes(kind) && kind !== "sticker" && (await aiSettings()).mode !== "off") await db.updateLead(m.from, { needs_human: 1 }); // the AI only reads text, so a person should look
        if (kind === "text" && /^\s*(stop|stop all|unsubscribe|opt[- ]?out)\s*[.!]?\s*$/i.test(text)) {
          await db.setOptIn(m.from, -1, "Customer replied STOP"); // never message them again in campaigns
          continue;
        }
        if (kind === "text" && /^\s*(start|subscribe)\s*[.!]?\s*$/i.test(text)) await db.setOptIn(m.from, 1, "Customer replied START");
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
  if (r.error) { if (config.anthropicKey) await db.logAi({ wa_id: waId, action: "error", input: r.input, error: r.error, in_tokens: r.in_tokens, out_tokens: r.out_tokens }); return; }
  if (r.handoff) {
    await db.updateLead(waId, { needs_human: 1 });
    await db.saveNote({ id: "note_" + crypto.randomUUID(), wa_id: waId, body: "AI handed this chat to a person.", by: "ai", at: Date.now() });
    await db.logAi({ wa_id: waId, action: "handoff", input: r.input, in_tokens: r.in_tokens, out_tokens: r.out_tokens });
    return;
  }
  if (!r.text) return;
  if (settings.mode === "auto") {
    const id = await sendText(waId, r.text);
    await db.saveOutbound({ id, wa_id: waId, body: r.text, by: "ai", at: Date.now() });
    await db.logAi({ wa_id: waId, action: "replied", input: r.input, output: r.text, in_tokens: r.in_tokens, out_tokens: r.out_tokens });
  } else {
    await db.updateLead(waId, { ai_draft: r.text });
    await db.logAi({ wa_id: waId, action: "drafted", input: r.input, output: r.text, in_tokens: r.in_tokens, out_tokens: r.out_tokens });
  }
}

// ---- Sign-in (cookie session) -------------------------------------------
app.set("trust proxy", 1); // behind Railway's proxy, so req.secure / req.ip are right

type Who = { id: number | null; name: string; username: string; role: db.Role };
let ownerId: number | undefined;
const whoOf = (req: express.Request) => (req as any).who as Who;

// The owner account (ADMIN_USER / ADMIN_PASSWORD from the environment) has no database row and is always an admin.
// Everyone else is looked up on every request, so removing someone or changing their role takes effect at once.
async function whoIs(req: express.Request): Promise<Who | null> {
  const sess = readSession(req);
  if (!sess) return null;
  if (sess.m === null) {
    if (sess.u !== config.adminUser) return null;
    ownerId ??= await db.ensureOwnerMember(config.adminUser);
    const o = await db.getMemberById(ownerId);
    return { id: ownerId, name: o?.name ?? config.adminUser, username: config.adminUser, role: "admin" };
  }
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
// Prices used for the estimates. Meta's invoice and Anthropic's console are the source of truth.
const META_RATE: Record<string, number> = { MARKETING: 0.0732, UTILITY: 0.0037, AUTHENTICATION: 0.0037 }; // USD per delivered template message, Bangladesh list rates
const AI_RATE = { in: 0.10 / 1e6, out: 0.50 / 1e6 }; // claude-haiku-5-5, USD per token (prompts under 100k tokens)
app.get("/api/usage", adminOnly, async (_req, res) => {
  const u = await db.usageByMonth();
  const rows = new Map<string, any>();
  const row = (m: string) => { if (!rows.has(m)) rows.set(m, { month: m, received: 0, sent_team: 0, sent_ai: 0, sent_campaign: 0, tpl: { MARKETING: 0, UTILITY: 0, AUTHENTICATION: 0 }, meta_cost: 0, ai_answers: 0, ai_handoffs: 0, ai_errors: 0, ai_in_tokens: 0, ai_out_tokens: 0, ai_cost: 0 }); return rows.get(m); };
  for (const x of u.msgs) Object.assign(row(x.m), { received: x.received, sent_team: x.sent_team, sent_ai: x.sent_ai, sent_campaign: x.sent_campaign });
  for (const x of u.tpl) { const r = row(x.m); const cat = META_RATE[x.cat] !== undefined ? x.cat : "MARKETING"; r.tpl[cat] += x.n; r.meta_cost += x.n * META_RATE[cat]; }
  for (const x of u.ai) { const r = row(x.m); Object.assign(r, { ai_answers: x.answers, ai_handoffs: x.handoffs, ai_errors: x.errors, ai_in_tokens: Number(x.in_tokens), ai_out_tokens: Number(x.out_tokens) }); r.ai_cost = r.ai_in_tokens * AI_RATE.in + r.ai_out_tokens * AI_RATE.out; }
  const months = [...rows.values()].filter((r) => r.month).sort((a, b) => b.month.localeCompare(a.month));
  res.json({ months, rates: { meta: META_RATE, ai_per_million: { in: 0.10, out: 0.50 }, model: config.aiModel }, timezone: "Asia/Dhaka" });
});
app.get("/api/overview", async (_req, res) => res.json(await db.overview()));
app.get("/api/contacts", async (_req, res) => res.json(await db.listContacts()));
app.get("/api/media/:id", async (req, res) => {
  const f = await db.getMessageMedia(req.params.id);
  if (!f || !storageConfigured()) return res.status(404).json({ error: "File not found." });
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, await signedUrl(f.media_key, f.media_name ?? undefined, 300));
});
app.get("/api/campaigns/:id/file", adminOnly, async (req, res) => {
  const c = await db.getCampaign(Number(req.params.id));
  if (!c?.media_key || !storageConfigured()) return res.status(404).json({ error: "No stored file for this campaign." });
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, await signedUrl(c.media_key, c.media_name ?? undefined, 300));
});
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

// ---- Bulk contacts, templates and campaigns (admins) ------------------------------
const MAX_IMPORT = 5000;
function normalisePhone(raw: string, cc: string): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("0")) d = cc + d.slice(1);
  else if (cc === "880" && /^1[3-9]\d{8}$/.test(d)) d = cc + d; // spreadsheets drop the leading 0 of Bangladeshi numbers
  return d.length >= 8 && d.length <= 15 ? d : null;
}
app.post("/api/lists/import", adminOnly, async (req, res) => {
  const b = req.body ?? {};
  const rows: { phone?: string; name?: string }[] = Array.isArray(b.rows) ? b.rows : [];
  const listName = String(b.list ?? "").trim().slice(0, 80);
  const cc = String(b.country ?? "880").replace(/\D/g, "") || "880";
  if (b.consent !== true) return res.status(400).json({ error: "Confirm that these people agreed to receive WhatsApp messages from you." });
  if (!listName) return res.status(400).json({ error: "Name the list." });
  if (!rows.length) return res.status(400).json({ error: "No rows to import." });
  if (rows.length > MAX_IMPORT) return res.status(400).json({ error: `Import up to ${MAX_IMPORT.toLocaleString()} numbers at a time.` });
  const seen = new Map<string, string>(); let invalid = 0, duplicates = 0; const badSamples: string[] = [];
  for (const r of rows) {
    const wa = normalisePhone(String(r.phone ?? ""), cc);
    if (!wa) { invalid++; if (badSamples.length < 5) badSamples.push(String(r.phone ?? "").slice(0, 30)); continue; }
    if (seen.has(wa)) { duplicates++; if (!seen.get(wa) && r.name) seen.set(wa, String(r.name).trim().slice(0, 80)); continue; }
    seen.set(wa, String(r.name ?? "").trim().slice(0, 80));
  }
  if (!seen.size) return res.status(400).json({ error: "No valid phone numbers found.", invalid, badSamples });
  const out = await db.importContacts([...seen].map(([wa, name]) => ({ wa, name })), listName, whoOf(req).name, `Bulk upload "${listName}" confirmed by ${whoOf(req).name}`);
  res.json({ ...out, invalid, duplicates, badSamples });
});
app.post("/api/lists/add", adminOnly, async (req, res) => {
  const b = req.body ?? {};
  const ids: string[] = Array.isArray(b.wa_ids) ? b.wa_ids.map((x: unknown) => String(x).replace(/\D/g, "")).filter(Boolean) : [];
  if (!ids.length) return res.status(400).json({ error: "Choose at least one contact." });
  if (ids.length > 5000) return res.status(400).json({ error: "Add at most 5,000 people at a time." });
  const listId = Number(b.listId) || undefined, name = String(b.name ?? "").trim().slice(0, 80);
  if (!listId && !name) return res.status(400).json({ error: "Pick a list or give a new list a name." });
  try { res.json(await db.addToList({ listId, name }, ids, whoOf(req).name, b.consent === true)); }
  catch (e: any) { res.status(400).json({ error: e.message }); }
});
app.get("/api/lists", adminOnly, async (_req, res) => res.json(await db.listLists()));
app.delete("/api/lists/:id", adminOnly, async (req, res) => { await db.deleteList(Number(req.params.id)); res.json({ ok: true }); });

app.get("/api/templates", adminOnly, async (_req, res) => {
  if (!config.token || !config.wabaId) return res.status(409).json({ error: "Set WHATSAPP_BUSINESS_ACCOUNT_ID on the server to load templates." });
  try {
    const r = await graphGet(`${config.wabaId}/message_templates?fields=name,language,status,category,components&limit=100`);
    res.json((r.data ?? []).map((t: any) => ({
      name: t.name, language: t.language, status: t.status, category: t.category,
      body: t.components?.find((c: any) => c.type === "BODY")?.text ?? "",
      hasMedia: !!t.components?.some((c: any) => c.type === "HEADER" && c.format && c.format !== "TEXT"),
      header: t.components?.find((c: any) => c.type === "HEADER")?.format ?? null,
      footer: t.components?.find((c: any) => c.type === "FOOTER")?.text ?? "",
      buttons: (t.components?.find((c: any) => c.type === "BUTTONS")?.buttons ?? []).map((x: any) => ({ type: x.type, text: x.text })),
      hasButtonsWithVars: !!t.components?.some((c: any) => c.type === "BUTTONS" && JSON.stringify(c).includes("{{")),
    })));
  } catch (e: any) { res.status(502).json({ error: e.message }); }
});
// Sample file for a template header (image, video or document). Meta reviews it; customers never get this copy.
app.post("/api/templates/sample", adminOnly, express.raw({ type: () => true, limit: "17mb" }), async (req, res) => {
  const type = String(req.query.type ?? ""), mime = String(req.query.mime ?? ""), name = String(req.query.name ?? "sample").replace(/[^\w.\- ]/g, "_").slice(0, 100) || "sample";
  const rule = MEDIA_RULES[type], buf = req.body as Buffer;
  if (!rule) return res.status(400).json({ error: "Choose image, video or document." });
  if (!rule.mimes.includes(mime)) return res.status(400).json({ error: type === "image" ? "Images must be JPG or PNG." : type === "video" ? "Videos must be MP4." : "That document type is not supported. Use PDF, Word, Excel, PowerPoint or text." });
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "The file is empty." });
  if (buf.length > rule.max) return res.status(400).json({ error: `Too large. The limit for this type is ${Math.round(rule.max / 1048576)} MB.` });
  if (!config.token) return res.status(409).json({ error: "WhatsApp is not connected." });
  try { res.json({ handle: await uploadTemplateSample(buf, mime, name), name }); }
  catch (e: any) { res.status(502).json({ error: e.message }); }
});
app.post("/api/templates", adminOnly, async (req, res) => {
  const b = req.body ?? {};
  const name = String(b.name ?? "").trim().toLowerCase(), body = String(b.body ?? "").trim();
  const category = ["UTILITY", "AUTHENTICATION"].includes(b.category) ? b.category : "MARKETING";
  const language = ["en_US", "en", "en_GB", "bn", "ar", "hi", "ur"].includes(b.language) ? b.language : "en_US";
  if (!/^[a-z0-9_]{3,60}$/.test(name)) return res.status(400).json({ error: "Name: 3 to 60 lowercase letters, numbers or underscores." });
  if (category === "AUTHENTICATION") {
    if (!config.token || !config.wabaId) return res.status(409).json({ error: "Set WHATSAPP_BUSINESS_ACCOUNT_ID on the server first." });
    const exp = Number(b.expiry) || 0;
    if (exp && (exp < 1 || exp > 90)) return res.status(400).json({ error: "Expiry must be 1 to 90 minutes." });
    const comps: any[] = [{ type: "BODY", add_security_recommendation: b.security !== false }];
    if (exp) comps.push({ type: "FOOTER", code_expiration_minutes: exp });
    comps.push({ type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE", text: "Copy code" }] });
    try { const r = await graphPost(`${config.wabaId}/message_templates`, { name, language, category, components: comps }); return res.json({ ok: true, id: r.id, status: r.status }); }
    catch (e: any) { return res.status(422).json({ error: e.message }); }
  }
  if (body.length < 5 || body.length > 1024) return res.status(400).json({ error: "The message must be 5 to 1,024 characters." });
  const vars = [...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  if (vars.some((n, i) => n !== i + 1)) return res.status(400).json({ error: "Number the variables in order: {{1}}, {{2}}, …" });
  const examples: string[] = Array.isArray(b.examples) ? b.examples.map((x: unknown) => String(x ?? "").trim()) : [];
  if (vars.length && (examples.length < vars.length || examples.slice(0, vars.length).some((x) => !x))) return res.status(400).json({ error: "Give an example value for each variable. Meta needs them to review the template." });
  const components: any[] = [];
  // header: none, fixed text, or an image / video / document
  const h = b.header ?? {}, ht = String(h.type ?? "none");
  if (ht === "text") {
    const t = String(h.text ?? "").trim();
    if (!t || t.length > 60) return res.status(400).json({ error: "The header text must be 1 to 60 characters." });
    if (/\{\{/.test(t)) return res.status(400).json({ error: "The header text can't have variables here. Put them in the message." });
    components.push({ type: "HEADER", format: "TEXT", text: t });
  } else if (["image", "video", "document"].includes(ht)) {
    const handle = String(h.handle ?? "");
    if (!handle) return res.status(400).json({ error: `Add a sample ${ht} for the header. Meta needs it to review the template.` });
    components.push({ type: "HEADER", format: ht.toUpperCase(), example: { header_handle: [handle] } });
  } else if (ht !== "none") return res.status(400).json({ error: "Unknown header type." });
  const comp: any = { type: "BODY", text: body };
  if (vars.length) comp.example = { body_text: [examples.slice(0, vars.length)] };
  components.push(comp);
  const footer = String(b.footer ?? "").trim();
  if (footer) {
    if (footer.length > 60) return res.status(400).json({ error: "The footer can be at most 60 characters." });
    if (/\{\{/.test(footer)) return res.status(400).json({ error: "The footer can't have variables." });
    components.push({ type: "FOOTER", text: footer });
  }
  // buttons: quick replies first (Meta wants them grouped), then links and phone numbers
  const rawBtns: any[] = Array.isArray(b.buttons) ? b.buttons : [];
  if (rawBtns.length > 3) return res.status(400).json({ error: "Use at most 3 buttons." });
  const btns: any[] = [];
  for (const x of rawBtns) {
    const text = String(x?.text ?? "").trim(), type = String(x?.type ?? "");
    if (!text || text.length > 25) return res.status(400).json({ error: "Each button needs a label of 1 to 25 characters." });
    if (type === "QUICK_REPLY") btns.push({ type, text });
    else if (type === "URL") {
      const url = String(x?.url ?? "").trim();
      if (!/^https:\/\/[^\s{}]+\.[^\s{}]+/.test(url) || url.length > 2000) return res.status(400).json({ error: "A website button needs a full address starting with https://" });
      btns.push({ type, text, url });
    } else if (type === "PHONE_NUMBER") {
      const phone = String(x?.phone ?? "").replace(/[\s\-()]/g, "");
      if (!/^\+\d{8,15}$/.test(phone)) return res.status(400).json({ error: "A call button needs a phone number with the country code, like +8801712345678." });
      btns.push({ type, text, phone_number: phone });
    } else return res.status(400).json({ error: "Unknown button type." });
  }
  if (btns.filter((x) => x.type === "URL").length > 2) return res.status(400).json({ error: "Use at most 2 website buttons." });
  if (btns.filter((x) => x.type === "PHONE_NUMBER").length > 1) return res.status(400).json({ error: "Use at most 1 call button." });
  btns.sort((a, c) => (a.type === "QUICK_REPLY" ? 0 : 1) - (c.type === "QUICK_REPLY" ? 0 : 1));
  if (btns.length) components.push({ type: "BUTTONS", buttons: btns });
  if (!config.token || !config.wabaId) return res.status(409).json({ error: "Set WHATSAPP_BUSINESS_ACCOUNT_ID on the server first." });
  try {
    const r = await graphPost(`${config.wabaId}/message_templates`, { name, language, category, components });
    res.json({ ok: true, id: r.id, status: r.status });
  } catch (e: any) { res.status(422).json({ error: e.message }); }
});

const MEDIA_RULES: Record<string, { mimes: string[]; max: number }> = {
  image: { mimes: ["image/jpeg", "image/png"], max: 5 * 1024 * 1024 },
  video: { mimes: ["video/mp4"], max: 16 * 1024 * 1024 },
  document: { mimes: ["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "text/plain"], max: 16 * 1024 * 1024 },
};
app.post("/api/campaigns/media", adminOnly, express.raw({ type: () => true, limit: "17mb" }), async (req, res) => {
  const type = String(req.query.type ?? ""), mime = String(req.query.mime ?? ""), name = String(req.query.name ?? "file").replace(/[^\w.\- ]/g, "_").slice(0, 100) || "file";
  const rule = MEDIA_RULES[type], buf = req.body as Buffer;
  if (!rule) return res.status(400).json({ error: "Choose image, video or document." });
  if (!rule.mimes.includes(mime)) return res.status(400).json({ error: type === "image" ? "Images must be JPG or PNG." : type === "video" ? "Videos must be MP4." : "That document type is not supported. Use PDF, Word, Excel, PowerPoint or text." });
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "The file is empty." });
  if (buf.length > rule.max) return res.status(400).json({ error: `Too large. The limit for this type is ${Math.round(rule.max / 1048576)} MB.` });
  if (!config.token || !config.phoneNumberId) return res.status(409).json({ error: "WhatsApp is not connected." });
  try {
    const id = await uploadMedia(buf, mime, name);
    let key: string | null = null;
    if (storageConfigured()) { key = `campaign/${Date.now()}-${name.replace(/ /g, "_")}`; try { await putFile(key, buf, mime); } catch (e: any) { console.error("could not keep campaign file", e.message); key = null; } }
    res.json({ id, type, name, key });
  }
  catch (e: any) { res.status(502).json({ error: e.message }); }
});
const cleanMedia = (m: any, header: unknown): { ok: true; media?: { id: string; type: "image" | "video" | "document"; name: string; key?: string | null } } | { ok: false; error: string } => {
  const want = String(header ?? "").toLowerCase();
  if (!["image", "video", "document"].includes(want)) return { ok: true };
  if (!m || m.type !== want || !/^[\w-]{3,64}$/.test(String(m.id ?? ""))) return { ok: false, error: `Attach the ${want} this template needs.` };
  return { ok: true, media: { id: String(m.id), type: want as "image" | "video" | "document", name: String(m.name ?? "").slice(0, 100), key: /^campaign\/\d+-[\w.-]+$/.test(String(m.key ?? "")) ? String(m.key) : null } };
};
const mimeOf = (name: string | null) => ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", mp4: "video/mp4", pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", txt: "text/plain" } as Record<string, string>)[String(name ?? "").split(".").pop()!.toLowerCase()] ?? "application/octet-stream";
const cleanParams = (p: unknown): Param[] | null => {
  if (!Array.isArray(p) || p.length > 10) return null;
  return p.map((x: any) => ({ kind: x?.kind === "name" ? "name" : "text", value: String(x?.value ?? "").trim().slice(0, 200) }) as Param);
};
app.get("/api/campaigns", adminOnly, async (_req, res) => res.json(await db.listCampaigns()));
app.post("/api/campaigns/test", adminOnly, async (req, res) => {
  const b = req.body ?? {}, phone = String(b.phone ?? "").replace(/\D/g, ""), params = cleanParams(b.params);
  if (phone.length < 8 || phone.length > 15) return res.status(400).json({ error: "Enter the test number with country code." });
  if (!params || !/^[a-z0-9_]{1,512}$/.test(String(b.template ?? ""))) return res.status(400).json({ error: "Pick a template first." });
  try {
    const vals = paramValues(params, "Test");
    const mm = cleanMedia(b.media, b.headerType); if (!mm.ok) return res.status(400).json({ error: mm.error });
    const id = await sendTemplate(phone, b.template, String(b.lang ?? "en_US"), vals, mm.media && { id: mm.media.id, type: mm.media.type, filename: mm.media.name });
    await db.createLead(phone, "");
    await db.saveOutbound({ id, wa_id: phone, body: `[Campaign test: ${b.template}] ${render(String(b.body ?? ""), vals)}`, by: "agent", at: Date.now() });
    res.json({ ok: true });
  } catch (e: any) { res.status(502).json({ error: e.message }); }
});
app.post("/api/campaigns", adminOnly, async (req, res) => {
  const b = req.body ?? {}, params = cleanParams(b.params), name = String(b.name ?? "").trim().slice(0, 100);
  const body = String(b.body ?? ""), n = new Set([...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1])).size;
  if (!name) return res.status(400).json({ error: "Name the campaign." });
  if (!/^[a-z0-9_]{1,512}$/.test(String(b.template ?? ""))) return res.status(400).json({ error: "Pick an approved template." });
  if (!params || params.length !== n) return res.status(400).json({ error: "Fill in every variable of the template." });
  if (params.some((p) => p.kind === "text" && !p.value)) return res.status(400).json({ error: "A variable is empty." });
  if (!Number.isInteger(Number(b.listId))) return res.status(400).json({ error: "Pick a contact list." });
  const mm = cleanMedia(b.media, b.headerType); if (!mm.ok) return res.status(400).json({ error: mm.error });
  const id = await db.createCampaign({ name, template: b.template, lang: String(b.lang ?? "en_US").slice(0, 10), category: String(b.category ?? ""), body, params, listId: Number(b.listId), by: whoOf(req).name, media: mm.media });
  res.json({ id, stats: await db.campaignStats(id) });
});
app.get("/api/campaigns/:id", adminOnly, async (req, res) => {
  const c = await db.getCampaign(Number(req.params.id)); if (!c) return res.status(404).json({ error: "Campaign not found." });
  res.json({ ...c, stats: await db.campaignStats(c.id), problems: await db.campaignProblems(c.id) });
});
app.post("/api/campaigns/:id/:action", adminOnly, async (req, res) => {
  const id = Number(req.params.id), c = await db.getCampaign(id), a = req.params.action;
  if (!c) return res.status(404).json({ error: "Campaign not found." });
  if (a === "start" || a === "resume") {
    if (!["draft", "paused"].includes(c.status)) return res.status(409).json({ error: `This campaign is ${c.status}.` });
    if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm the send first." });
    if (!config.token || !config.phoneNumberId) return res.status(409).json({ error: "WhatsApp is not connected." });
    if (c.media_key && storageConfigured() && Date.now() - Number(c.created_at) > 25 * 24 * 3600 * 1000) {
      // WhatsApp forgets uploaded files after 30 days, so upload the stored copy again.
      try { await db.setCampaignMedia(id, await uploadMedia(await getFile(c.media_key), mimeOf(c.media_name), c.media_name ?? "file")); }
      catch (e: any) { return res.status(502).json({ error: "The attachment expired and could not be re-uploaded: " + e.message }); }
    }
    await db.setCampaign(id, "sending");
  } else if (a === "pause") { if (c.status === "sending") await db.setCampaign(id, "paused", "Paused by " + whoOf(req).name); }
  else if (a === "cancel") { if (["draft", "sending", "paused"].includes(c.status)) await db.setCampaign(id, "cancelled"); }
  else return res.status(404).json({ error: "Unknown action." });
  res.json({ ok: true });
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
  if ((await db.getMemberById(id))?.username?.toLowerCase() === config.adminUser.toLowerCase()) return res.status(400).json({ error: "The owner account can't be changed here." });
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
  if ((await db.getMemberById(id))?.username?.toLowerCase() === config.adminUser.toLowerCase()) return res.status(400).json({ error: "The owner account can't be removed." });
  await db.removeMember(id); // their leads become unassigned
  res.json({ ok: true });
});

app.post("/api/contacts", async (req, res) => {
  const wa = String(req.body?.phone ?? "").replace(/\D/g, "");
  if (wa.length < 8 || wa.length > 15) return res.status(400).json({ error: "Enter the number with country code, e.g. 8801712345678." });
  await db.createLead(wa, String(req.body?.name ?? "").trim().slice(0, 80));
  res.json({ ok: true, wa_id: wa });
});

app.post("/api/contacts/bulk", adminOnly, async (req, res) => {
  const b = req.body ?? {};
  const ids: string[] = Array.isArray(b.wa_ids) ? [...new Set<string>(b.wa_ids.map((x: unknown) => String(x).replace(/\D/g, "")).filter(Boolean))] : [];
  if (!ids.length) return res.status(400).json({ error: "Choose at least one contact." });
  if (ids.length > 5000) return res.status(400).json({ error: "Change at most 5,000 contacts at a time." });
  let n = 0;
  if ("assignee_id" in b) {
    let a: number | null = null;
    if (b.assignee_id !== null && b.assignee_id !== "") { a = Number(b.assignee_id); if (!Number.isInteger(a) || !(await db.memberExists(a))) return res.status(400).json({ error: "That team member no longer exists." }); }
    n = await db.bulkAssign(ids, a);
  } else if ("lead_status" in b) {
    if (!(db.LEAD_STATUSES as readonly string[]).includes(b.lead_status)) return res.status(400).json({ error: "Unknown status." });
    n = await db.bulkStatus(ids, b.lead_status);
  } else return res.status(400).json({ error: "Nothing to change." });
  res.json({ ok: true, changed: n });
});
app.post("/api/contacts/:wa/react", async (req, res) => {
  const wa = req.params.wa, id = String(req.body?.message_id ?? ""), emoji = String(req.body?.emoji ?? "").trim();
  if (emoji.length > 16) return res.status(400).json({ error: "Use one emoji." });
  const msg = await db.messageOf(id);
  if (!msg || msg.wa_id !== wa || msg.direction !== "in") return res.status(404).json({ error: "You can react to a customer's message." });
  const c = await db.getContact(wa);
  if (c && Date.now() - c.last_inbound_at > 24 * 3600 * 1000) return res.status(409).json({ error: "More than 24h since the customer last wrote, so WhatsApp won't deliver a reaction now." });
  try { await sendReaction(wa, id, emoji); await db.saveMyReaction(id, wa, emoji); res.json({ ok: true }); }
  catch (e: any) { res.status(502).json({ error: e.message }); }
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
  out.storage = storageConfigured() ? { configured: true, ...(await storageCheck()) } : { configured: false };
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

// Files the team sends inside a chat. Same 24-hour rule as text. Types and sizes follow what WhatsApp accepts.
const CHAT_FILES: { type: "image" | "video" | "audio" | "document"; mimes: string[]; max: number }[] = [
  { type: "image", mimes: ["image/jpeg", "image/png"], max: 5 * 1024 * 1024 },
  { type: "video", mimes: ["video/mp4", "video/3gpp"], max: 16 * 1024 * 1024 },
  { type: "audio", mimes: ["audio/aac", "audio/mp4", "audio/mpeg", "audio/amr", "audio/ogg"], max: 16 * 1024 * 1024 },
  { type: "document", mimes: [...MEDIA_RULES.document.mimes], max: 16 * 1024 * 1024 },
];
app.post("/api/contacts/:wa/send-file", express.raw({ type: () => true, limit: "17mb" }), async (req, res) => {
  const mime = String(req.query.mime ?? "").split(";")[0].trim().toLowerCase();
  const name = String(req.query.name ?? "file").replace(/[^\w.\- ]/g, "_").slice(0, 100) || "file";
  const buf = req.body as Buffer;
  const rule = CHAT_FILES.find((r) => r.mimes.includes(mime));
  const caption = rule?.type === "audio" ? "" : String(req.query.caption ?? "").trim().slice(0, 1000); // audio has no caption in WhatsApp
  if (!rule) return res.status(400).json({ error: mime.startsWith("image/") ? "Images must be JPG or PNG." : mime.startsWith("video/") ? "Videos must be MP4." : mime.startsWith("audio/") ? "Audio must be MP3, M4A/AAC, OGG or AMR." : "That file type is not supported. Use PDF, Word, Excel, PowerPoint or text." });
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "The file is empty." });
  if (buf.length > rule.max) return res.status(400).json({ error: `Too large. The limit for ${rule.type === "document" ? "documents" : rule.type + "s"} is ${Math.round(rule.max / 1048576)} MB.` });
  if (!config.token || !config.phoneNumberId) return res.status(409).json({ error: "WhatsApp is not connected." });
  const c = await db.getContact(req.params.wa);
  if (c && Date.now() - c.last_inbound_at > 24 * 3600 * 1000) return res.status(409).json({ error: "More than 24h since the customer last wrote. WhatsApp only allows an approved template now." });
  try {
    const mediaId = await uploadMedia(buf, mime, name);
    const id = await sendMedia(req.params.wa, rule.type, mediaId, caption || undefined, name);
    await db.saveOutbound({ id, wa_id: req.params.wa, body: caption || `[${rule.type}: ${name}]`, by: "agent", at: Date.now() });
    if (storageConfigured()) {
      const key = `out/${req.params.wa.replace(/\W/g, "")}/${id.replace(/[^\w.-]/g, "_")}`;
      try { await putFile(key, buf, mime); await db.setMessageMedia(id, key, mime, name); } catch (e: any) { console.error("could not keep sent file", e.message); }
    }
    await db.setAiPaused(req.params.wa, true);
    await db.updateLead(req.params.wa, { needs_human: 0, ai_draft: null, conv_status: "open" });
    res.json({ ok: true, id });
  } catch (e: any) { res.status(502).json({ error: e.message }); }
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
app.get("/campaigns", requirePage, page("campaigns"));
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

db.initDb().then(() => { startCampaignWorker(); return app.listen(config.port, () => console.log(`WhatsApp desk on :${config.port}`)); })
  .catch((e) => { console.error("Database start failed:", e.message); process.exit(1); });
