import pg from "pg";

// BIGINT (timestamps in ms) comes back as a string by default; we want numbers.
pg.types.setTypeParser(20, (v) => Number(v));

const url = process.env.DATABASE_URL?.split(/\s+#/)[0].trim();
if (!url) throw new Error("DATABASE_URL is not set (add a Postgres service on Railway)");

const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(url);
const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX) || 10, ssl: local ? false : { rejectUnauthorized: false } });

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contacts (
      wa_id TEXT PRIMARY KEY,
      name TEXT,
      last_at BIGINT NOT NULL DEFAULT 0,
      last_inbound_at BIGINT NOT NULL DEFAULT 0,
      unread INTEGER NOT NULL DEFAULT 0,
      ai_paused INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      wa_id TEXT NOT NULL,
      direction TEXT NOT NULL,   -- in | out
      body TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'text',
      status TEXT,               -- sent | delivered | read | failed
      by TEXT,                   -- agent | ai | customer
      at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_wa ON messages (wa_id, at);

    CREATE TABLE IF NOT EXISTS team_members (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      created_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS team_members_name ON team_members (lower(name));
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS lead_status TEXT NOT NULL DEFAULT 'new';
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS assignee_id INTEGER;
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS created_at BIGINT NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS invites (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'employee',
      token_hash TEXT NOT NULL UNIQUE,
      invited_by TEXT,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      accepted_at BIGINT
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS error TEXT;
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS opt_in INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS opt_in_at BIGINT;
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS opt_in_source TEXT;
    CREATE TABLE IF NOT EXISTS lists (id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_by TEXT, created_at BIGINT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS lists_name ON lists (lower(name));
    CREATE TABLE IF NOT EXISTS list_members (list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE, wa_id TEXT NOT NULL, PRIMARY KEY (list_id, wa_id));
    CREATE TABLE IF NOT EXISTS campaigns (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, template TEXT NOT NULL, lang TEXT NOT NULL, category TEXT, body TEXT NOT NULL DEFAULT '',
      params TEXT NOT NULL DEFAULT '[]', list_id INTEGER, status TEXT NOT NULL DEFAULT 'draft', pause_reason TEXT,
      created_by TEXT, created_at BIGINT NOT NULL, started_at BIGINT, finished_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS campaign_recipients (
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE, wa_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', message_id TEXT, error TEXT, at BIGINT, PRIMARY KEY (campaign_id, wa_id)
    );
    CREATE TABLE IF NOT EXISTS reactions (
      message_id TEXT NOT NULL, wa_id TEXT NOT NULL, from_me INTEGER NOT NULL, emoji TEXT NOT NULL, at BIGINT NOT NULL,
      PRIMARY KEY (message_id, from_me)
    );
    CREATE INDEX IF NOT EXISTS reactions_wa ON reactions (wa_id);
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_key TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_mime TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_name TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS media_key TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS media_id TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS media_type TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS media_name TEXT;
    CREATE INDEX IF NOT EXISTS campaign_recipients_q ON campaign_recipients (campaign_id, status);
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS conv_status TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS needs_human INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS ai_draft TEXT;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_log (
      id SERIAL PRIMARY KEY, wa_id TEXT, at BIGINT NOT NULL, action TEXT NOT NULL, input TEXT, output TEXT, error TEXT
    );
    ALTER TABLE ai_log ADD COLUMN IF NOT EXISTS in_tokens INTEGER;
    ALTER TABLE ai_log ADD COLUMN IF NOT EXISTS out_tokens INTEGER;
    ALTER TABLE team_members ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE team_members ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE team_members ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'employee';
    CREATE UNIQUE INDEX IF NOT EXISTS team_members_username ON team_members (lower(username)) WHERE username IS NOT NULL;
  `);
}

export async function saveInbound(m: { id: string; wa_id: string; name?: string; body: string; kind: string; at: number }) {
  // Meta retries webhooks; ON CONFLICT DO NOTHING makes repeats a no-op.
  const ins = await pool.query(
    `INSERT INTO messages (id, wa_id, direction, body, kind, by, at)
     VALUES ($1, $2, 'in', $3, $4, 'customer', $5) ON CONFLICT (id) DO NOTHING`,
    [m.id, m.wa_id, m.body, m.kind, m.at]);
  if (!ins.rowCount) return false;
  await pool.query(
    `INSERT INTO contacts (wa_id, name, last_at, last_inbound_at, unread, created_at) VALUES ($1, $2, $3, $3, 1, $3)
     ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name),
       last_at = EXCLUDED.last_at, last_inbound_at = EXCLUDED.last_inbound_at, unread = contacts.unread + 1,
       conv_status = 'open', ai_draft = NULL`,
    [m.wa_id, m.name ?? null, m.at]);
  return true;
}

export async function saveOutbound(m: { id: string; wa_id: string; body: string; by: "agent" | "ai"; at: number }) {
  await pool.query(
    `INSERT INTO messages (id, wa_id, direction, body, status, by, at) VALUES ($1, $2, 'out', $3, 'sent', $4, $5)
     ON CONFLICT (id) DO NOTHING`, [m.id, m.wa_id, m.body, m.by, m.at]);
  await pool.query(
    `INSERT INTO contacts (wa_id, last_at) VALUES ($1, $2)
     ON CONFLICT (wa_id) DO UPDATE SET last_at = EXCLUDED.last_at`, [m.wa_id, m.at]);
}

export const setStatus = (id: string, status: string, error?: string) =>
  pool.query("UPDATE messages SET status = $1, error = COALESCE($3, error) WHERE id = $2", [status, id, error ?? null]);

export const listContacts = async () =>
  (await pool.query(
    `SELECT c.*, t.name AS assignee_name,
            (SELECT body FROM messages WHERE wa_id = c.wa_id AND direction IN ('in','out') ORDER BY at DESC LIMIT 1) AS preview,
            (SELECT by FROM messages WHERE wa_id = c.wa_id AND direction IN ('in','out') ORDER BY at DESC LIMIT 1) AS last_by
     FROM contacts c LEFT JOIN team_members t ON t.id = c.assignee_id
     ORDER BY GREATEST(c.last_at, c.created_at) DESC`)).rows;

export const listMessages = async (wa: string) =>
  (await pool.query(
    `SELECT m.*, (SELECT json_agg(json_build_object('emoji', r.emoji, 'from_me', r.from_me) ORDER BY r.at) FROM reactions r WHERE r.message_id = m.id) AS reactions
     FROM messages m WHERE m.wa_id = $1 ORDER BY m.at ASC`, [wa])).rows;

// A customer reacted to (or un-reacted from) one of our messages. Empty emoji = they removed it.
// This is not a new message: it doesn't open the 24-hour window, but it does bump the chat and count as unread.
export async function saveReaction(r: { message_id: string; wa_id: string; name?: string; emoji: string; at: number }) {
  if (r.emoji) await pool.query(
    `INSERT INTO reactions (message_id, wa_id, from_me, emoji, at) VALUES ($1,$2,0,$3,$4)
     ON CONFLICT (message_id, from_me) DO UPDATE SET emoji = EXCLUDED.emoji, at = EXCLUDED.at`, [r.message_id, r.wa_id, r.emoji, r.at]);
  else await pool.query("DELETE FROM reactions WHERE message_id = $1 AND from_me = 0", [r.message_id]);
  if (r.emoji) await pool.query(
    `INSERT INTO contacts (wa_id, name, last_at, unread, created_at) VALUES ($1,$2,$3,1,$3)
     ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name), last_at = GREATEST(contacts.last_at, EXCLUDED.last_at), unread = contacts.unread + 1`,
    [r.wa_id, r.name ?? null, r.at]);
}
export async function saveMyReaction(message_id: string, wa_id: string, emoji: string) {
  if (emoji) await pool.query(
    `INSERT INTO reactions (message_id, wa_id, from_me, emoji, at) VALUES ($1,$2,1,$3,$4)
     ON CONFLICT (message_id, from_me) DO UPDATE SET emoji = EXCLUDED.emoji, at = EXCLUDED.at`, [message_id, wa_id, emoji, Date.now()]);
  else await pool.query("DELETE FROM reactions WHERE message_id = $1 AND from_me = 1", [message_id]);
}
export async function messageOf(id: string) { return (await pool.query("SELECT id, wa_id, direction FROM messages WHERE id = $1", [id])).rows[0] as { id: string; wa_id: string; direction: string } | undefined; }

// Give several chats to one owner (or nobody) in one go.
export async function bulkAssign(waIds: string[], assignee: number | null) {
  const r = await pool.query("UPDATE contacts SET assignee_id = $2 WHERE wa_id = ANY($1::text[])", [waIds, assignee]);
  return r.rowCount ?? 0;
}
export async function bulkStatus(waIds: string[], status: string) {
  const r = await pool.query("UPDATE contacts SET lead_status = $2 WHERE wa_id = ANY($1::text[])", [waIds, status]);
  return r.rowCount ?? 0;
}

export const markRead = (wa: string) => pool.query("UPDATE contacts SET unread = 0 WHERE wa_id = $1", [wa]);
export const setAiPaused = (wa: string, v: boolean) =>
  pool.query("UPDATE contacts SET ai_paused = $1 WHERE wa_id = $2", [v ? 1 : 0, wa]);

export const getContact = async (wa: string) =>
  (await pool.query("SELECT * FROM contacts WHERE wa_id = $1", [wa])).rows[0] as
    | { wa_id: string; last_inbound_at: number; ai_paused: number; assignee_id: number | null; needs_human: number; ai_draft: string | null } | undefined;

export const recentHistory = async (wa: string, n = 10) =>
  ((await pool.query("SELECT direction, body FROM messages WHERE wa_id = $1 AND direction IN ('in','out') ORDER BY at DESC LIMIT $2", [wa, n]))
    .rows as { direction: string; body: string }[]).reverse();

// ---- Leads and team ------------------------------------------------------
export const LEAD_STATUSES = ["new", "contacted", "qualified", "won", "lost"] as const;

export type Role = "admin" | "employee";
export type Member = { id: number; name: string; username: string | null; role: Role; password_hash: string | null };

export const listTeam = async () =>
  (await pool.query(
    `SELECT t.id, t.name, t.username, t.role, (SELECT COUNT(*)::int FROM contacts c WHERE c.assignee_id = t.id) AS leads
     FROM team_members t ORDER BY lower(t.name)`)).rows as { id: number; name: string; username: string | null; role: Role; leads: number }[];

// The owner login (from the environment) gets a team row with no password so chats can be assigned to them.
// It can't sign in as a member: member sign-in needs a password hash.
export async function ensureOwnerMember(username: string): Promise<number> {
  const find = async () => (await pool.query("SELECT id FROM team_members WHERE lower(username) = lower($1)", [username])).rows[0]?.id as number | undefined;
  let id = await find(); if (id) return id;
  const base = (username.split("@")[0] || "Owner").replace(/[._-]+/g, " ").trim(); const nice = base.charAt(0).toUpperCase() + base.slice(1);
  for (const name of [nice, `${nice} (owner)`]) {
    await pool.query("INSERT INTO team_members (name, username, role, created_at) VALUES ($1,$2,'admin',$3) ON CONFLICT DO NOTHING", [name, username, Date.now()]);
    id = await find(); if (id) return id;
  }
  throw new Error("Could not create the owner's team entry.");
}

export const getMemberById = async (id: number) =>
  (await pool.query("SELECT id, name, username, role, password_hash FROM team_members WHERE id = $1", [id])).rows[0] as Member | undefined;

export const getMemberByUsername = async (u: string) =>
  (await pool.query("SELECT id, name, username, role, password_hash FROM team_members WHERE lower(username) = lower($1)", [u])).rows[0] as Member | undefined;

export async function addMember(m: { name: string; username: string; passwordHash: string; role: Role }): Promise<number | null> {
  const r = await pool.query(
    `INSERT INTO team_members (name, username, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING RETURNING id`, [m.name, m.username, m.passwordHash, m.role, Date.now()]);
  return r.rows[0]?.id ?? null; // null = that name or username is already taken
}

export async function updateMember(id: number, patch: { role?: Role; password_hash?: string }) {
  const sets: string[] = []; const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) { vals.push(v); sets.push(`${k} = $${vals.length}`); }
  if (!sets.length) return false;
  vals.push(id);
  return ((await pool.query(`UPDATE team_members SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals)).rowCount ?? 0) > 0;
}

export async function removeMember(id: number) {
  await pool.query("UPDATE contacts SET assignee_id = NULL WHERE assignee_id = $1", [id]);
  await pool.query("DELETE FROM team_members WHERE id = $1", [id]);
}

export async function memberExists(id: number) {
  return (await pool.query("SELECT 1 FROM team_members WHERE id = $1", [id])).rowCount! > 0;
}

export async function createLead(wa: string, name: string) {
  await pool.query(
    `INSERT INTO contacts (wa_id, name, created_at) VALUES ($1, NULLIF($2, ''), $3)
     ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(NULLIF($2, ''), contacts.name)`, [wa, name, Date.now()]);
}

export async function updateLead(wa: string, patch: { lead_status?: string; assignee_id?: number | null; notes?: string; conv_status?: string; needs_human?: number; ai_draft?: string | null }) {
  const sets: string[] = []; const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) { vals.push(v); sets.push(`${k} = $${vals.length}`); }
  if (!sets.length) return false;
  vals.push(wa);
  const r = await pool.query(`UPDATE contacts SET ${sets.join(", ")} WHERE wa_id = $${vals.length}`, vals);
  return (r.rowCount ?? 0) > 0;
}

export async function activity() {
  const r = (await pool.query(
    `SELECT
       MAX(at) FILTER (WHERE direction = 'in')  AS last_in,
       MAX(at) FILTER (WHERE direction = 'out') AS last_out,
       COUNT(*) FILTER (WHERE direction = 'in'  AND at > $1)::int AS in_24h,
       COUNT(*) FILTER (WHERE direction = 'out' AND at > $1)::int AS out_24h,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
     FROM messages`, [Date.now() - 24 * 3600 * 1000])).rows[0];
  return { last_in: r.last_in ?? null, last_out: r.last_out ?? null, in_24h: r.in_24h, out_24h: r.out_24h, failed: r.failed };
}

// ---- Invites ---------------------------------------------------------------
export type Invite = { id: number; email: string; role: Role; invited_by: string | null; created_at: number; expires_at: number };

export async function createInvite(i: { email: string; role: Role; tokenHash: string; invitedBy: string; ttlMs: number }) {
  const now = Date.now();
  // a newer invite replaces any pending one for the same email
  await pool.query("DELETE FROM invites WHERE lower(email) = lower($1) AND accepted_at IS NULL", [i.email]);
  const r = await pool.query(
    `INSERT INTO invites (email, role, token_hash, invited_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [i.email, i.role, i.tokenHash, i.invitedBy, now, now + i.ttlMs]);
  return r.rows[0].id as number;
}
export const listInvites = async () =>
  (await pool.query("SELECT id, email, role, invited_by, created_at, expires_at FROM invites WHERE accepted_at IS NULL ORDER BY created_at DESC")).rows as Invite[];
export const deleteInvite = async (id: number) =>
  ((await pool.query("DELETE FROM invites WHERE id = $1 AND accepted_at IS NULL", [id])).rowCount ?? 0) > 0;
export const findInvite = async (tokenHash: string) =>
  (await pool.query("SELECT id, email, role, invited_by, created_at, expires_at FROM invites WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > $2",
    [tokenHash, Date.now()])).rows[0] as Invite | undefined;

// Creates the member and burns the invite in one step; null if the invite was used meanwhile or the email is taken.
export async function acceptInvite(inv: Invite, name: string, passwordHash: string): Promise<number | null> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const used = await c.query("UPDATE invites SET accepted_at = $2 WHERE id = $1 AND accepted_at IS NULL RETURNING id", [inv.id, Date.now()]);
    if (!used.rowCount) { await c.query("ROLLBACK"); return null; }
    const m = await c.query(
      `INSERT INTO team_members (name, username, password_hash, role, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [name, inv.email.toLowerCase(), passwordHash, inv.role, Date.now()]);
    if (!m.rowCount) { await c.query("ROLLBACK"); return null; }
    await c.query("COMMIT");
    return m.rows[0].id as number;
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

// ---- Settings, AI log, notes, overview --------------------------------------
export const getSettings = async () =>
  Object.fromEntries((await pool.query("SELECT key, value FROM settings")).rows.map((r) => [r.key, r.value as string])) as Record<string, string>;
export const setSetting = (k: string, v: string) =>
  pool.query("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2", [k, v]);

export const logAi = (e: { wa_id?: string; action: string; input?: string; output?: string; error?: string; in_tokens?: number; out_tokens?: number }) =>
  pool.query("INSERT INTO ai_log (wa_id, at, action, input, output, error, in_tokens, out_tokens) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [e.wa_id ?? null, Date.now(), e.action, e.input?.slice(0, 2000) ?? null, e.output?.slice(0, 4000) ?? null, e.error?.slice(0, 1000) ?? null, e.in_tokens ?? null, e.out_tokens ?? null]);

// Usage per calendar month (Dhaka time): chats, template messages Meta bills, and AI calls and tokens.
const MONTH = (col: string) => `to_char(to_timestamp(${col} / 1000.0) AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')`;
export async function usageByMonth() {
  const msgs = (await pool.query(
    `SELECT ${MONTH("at")} AS m,
       COUNT(*) FILTER (WHERE direction = 'in')::int AS received,
       COUNT(*) FILTER (WHERE direction = 'out' AND by = 'ai')::int AS sent_ai,
       COUNT(*) FILTER (WHERE direction = 'out' AND by <> 'ai' AND body LIKE '[Campaign%')::int AS sent_campaign,
       COUNT(*) FILTER (WHERE direction = 'out' AND by <> 'ai' AND body NOT LIKE '[Campaign%')::int AS sent_team
     FROM messages WHERE direction IN ('in','out') GROUP BY 1`)).rows;
  const tpl = (await pool.query(
    `SELECT ${MONTH("r.at")} AS m, COALESCE(NULLIF(c.category,''), 'MARKETING') AS cat, COUNT(*)::int AS n
     FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id
     WHERE r.status IN ('sent','delivered','read') AND r.at IS NOT NULL GROUP BY 1, 2`)).rows;
  const ai = (await pool.query(
    `SELECT ${MONTH("at")} AS m,
       COUNT(*) FILTER (WHERE action IN ('replied','drafted'))::int AS answers,
       COUNT(*) FILTER (WHERE action = 'handoff')::int AS handoffs,
       COUNT(*) FILTER (WHERE action = 'error')::int AS errors,
       COALESCE(SUM(in_tokens),0)::bigint AS in_tokens, COALESCE(SUM(out_tokens),0)::bigint AS out_tokens
     FROM ai_log GROUP BY 1`)).rows;
  return { msgs, tpl, ai };
}
export const listAiLog = async (n = 100) =>
  (await pool.query(
    `SELECT l.*, c.name FROM ai_log l LEFT JOIN contacts c ON c.wa_id = l.wa_id ORDER BY l.at DESC LIMIT $1`, [n])).rows;

export async function saveNote(m: { id: string; wa_id: string; body: string; by: string; at: number }) {
  await pool.query("INSERT INTO messages (id, wa_id, direction, body, by, at) VALUES ($1,$2,'note',$3,$4,$5)", [m.id, m.wa_id, m.body, m.by, m.at]);
}

export async function overview() {
  const day = 24 * 3600 * 1000, now = Date.now();
  const c = (await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE last_at > 0 AND conv_status = 'open')::int AS open,
       COUNT(*) FILTER (WHERE last_at > 0 AND conv_status = 'open' AND assignee_id IS NULL)::int AS unassigned,
       COUNT(*) FILTER (WHERE last_at > 0 AND conv_status = 'open' AND needs_human = 1)::int AS needs_person,
       COUNT(*) FILTER (WHERE last_at > 0 AND conv_status = 'resolved')::int AS resolved,
       COUNT(*) FILTER (WHERE ai_draft IS NOT NULL)::int AS drafts,
       COUNT(*)::int AS contacts
     FROM contacts`)).rows[0];
  const perDay = (await pool.query(
    `SELECT (($1::bigint - at) / $2)::int AS ago, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE direction = 'in')::int AS inn
     FROM messages WHERE direction IN ('in','out') AND at > $1::bigint - 7 * $2::bigint GROUP BY 1`, [now, day])).rows;
  const days = Array.from({ length: 7 }, (_, i) => ({ ago: 6 - i, total: 0, inbound: 0 }));
  for (const r of perDay) { const d = days.find((x) => x.ago === r.ago); if (d) { d.total = r.n; d.inbound = r.inn; } }
  const ai = (await pool.query(
    `SELECT COUNT(*) FILTER (WHERE action = 'replied')::int AS replied, COUNT(*) FILTER (WHERE action = 'drafted')::int AS drafted,
            COUNT(*) FILTER (WHERE action = 'handoff')::int AS handoff FROM ai_log WHERE at > $1`, [now - day])).rows[0];
  const recent = (await pool.query(
    `SELECT c.wa_id, c.name, c.last_at, c.needs_human, c.conv_status, (SELECT body FROM messages WHERE wa_id = c.wa_id AND direction IN ('in','out') ORDER BY at DESC LIMIT 1) AS preview
     FROM contacts c WHERE c.last_at > 0 ORDER BY c.last_at DESC LIMIT 6`)).rows;
  return { ...c, days, ai, recent };
}

// ---- Contact lists, opt-in and campaigns ---------------------------------------
export const setOptIn = (wa: string, v: number, source: string) =>
  pool.query("UPDATE contacts SET opt_in = $2, opt_in_at = $3, opt_in_source = $4 WHERE wa_id = $1", [wa, v, Date.now(), source]);

export type ImportRow = { wa: string; name: string };
// Adds people in bulk. They are marked opted-in (the admin confirmed consent); anyone who opted out earlier stays opted out.
export async function importContacts(rows: ImportRow[], listName: string, by: string, source: string) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const now = Date.now();
    const l = await c.query(
      `INSERT INTO lists (name, created_by, created_at) VALUES ($1,$2,$3) ON CONFLICT (lower(name)) DO UPDATE SET name = lists.name RETURNING id`, [listName, by, now]);
    const listId = l.rows[0].id as number;
    let added = 0, existing = 0, keptOptedOut = 0;
    for (const r of rows) {
      const prev = await c.query("SELECT opt_in FROM contacts WHERE wa_id = $1", [r.wa]);
      if (prev.rowCount) { existing++; if (prev.rows[0].opt_in === -1) keptOptedOut++; } else added++;
      await c.query(
        `INSERT INTO contacts (wa_id, name, created_at, opt_in, opt_in_at, opt_in_source) VALUES ($1, NULLIF($2,''), $3, 1, $3, $4)
         ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(NULLIF($2,''), contacts.name),
           opt_in = CASE WHEN contacts.opt_in = -1 THEN -1 ELSE 1 END,
           opt_in_at = CASE WHEN contacts.opt_in = -1 THEN contacts.opt_in_at ELSE COALESCE(contacts.opt_in_at, $3) END,
           opt_in_source = COALESCE(contacts.opt_in_source, $4)`, [r.wa, r.name, now, source]);
      await c.query("INSERT INTO list_members (list_id, wa_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [listId, r.wa]);
    }
    await c.query("COMMIT");
    return { listId, added, existing, keptOptedOut, total: rows.length };
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

// Adds people who already exist as contacts (they wrote to us, or we wrote to them) to a list.
// consent = the team confirms these people agreed to hear from us. Without it they are added but campaigns skip them.
export async function addToList(target: { listId?: number; name?: string }, waIds: string[], by: string, consent: boolean) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const now = Date.now();
    let listId = target.listId, listName = "";
    if (listId) {
      const r = await c.query("SELECT id, name FROM lists WHERE id = $1", [listId]);
      if (!r.rowCount) throw new Error("That list no longer exists.");
      listName = r.rows[0].name;
    } else {
      const l = await c.query(`INSERT INTO lists (name, created_by, created_at) VALUES ($1,$2,$3) ON CONFLICT (lower(name)) DO UPDATE SET name = lists.name RETURNING id, name`, [target.name, by, now]);
      listId = l.rows[0].id; listName = l.rows[0].name;
    }
    let added = 0, alreadyIn = 0, optedOut = 0, eligible = 0, notEligible = 0, missing = 0;
    for (const wa of [...new Set(waIds)]) {
      const ct = await c.query("SELECT opt_in FROM contacts WHERE wa_id = $1", [wa]);
      if (!ct.rowCount) { missing++; continue; }
      if (ct.rows[0].opt_in === -1) { optedOut++; continue; } // they said STOP: never add them back
      const ins = await c.query("INSERT INTO list_members (list_id, wa_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [listId, wa]);
      if (ins.rowCount) added++; else alreadyIn++;
      if (consent && ct.rows[0].opt_in !== 1) await c.query("UPDATE contacts SET opt_in = 1, opt_in_at = $2, opt_in_source = $3 WHERE wa_id = $1", [wa, now, `Added to a list by ${by} (consent confirmed)`]);
      if (consent || ct.rows[0].opt_in === 1) eligible++; else notEligible++;
    }
    await c.query("COMMIT");
    return { listId, listName, added, alreadyIn, optedOut, eligible, notEligible, missing };
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

export const listLists = async () =>
  (await pool.query(
    `SELECT l.id, l.name, l.created_at, COUNT(m.wa_id)::int AS members,
            COUNT(*) FILTER (WHERE c.opt_in = 1)::int AS opted_in, COUNT(*) FILTER (WHERE c.opt_in = -1)::int AS opted_out
     FROM lists l LEFT JOIN list_members m ON m.list_id = l.id LEFT JOIN contacts c ON c.wa_id = m.wa_id
     GROUP BY l.id ORDER BY l.created_at DESC`)).rows;
export const deleteList = async (id: number) => ((await pool.query("DELETE FROM lists WHERE id = $1", [id])).rowCount ?? 0) > 0;

export type Campaign = { id: number; name: string; template: string; lang: string; category: string | null; body: string; params: string; list_id: number | null; status: string; pause_reason: string | null; created_by: string | null; created_at: number; started_at: number | null; finished_at: number | null; media_id: string | null; media_type: string | null; media_name: string | null; media_key: string | null };

export async function createCampaign(c: { name: string; template: string; lang: string; category: string; body: string; params: unknown[]; listId: number; by: string; media?: { id: string; type: string; name: string; key?: string | null } }) {
  const k = await pool.connect();
  try {
    await k.query("BEGIN");
    const r = await k.query(
      `INSERT INTO campaigns (name, template, lang, category, body, params, list_id, created_by, created_at, media_id, media_type, media_name, media_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [c.name, c.template, c.lang, c.category, c.body, JSON.stringify(c.params), c.listId, c.by, Date.now(), c.media?.id ?? null, c.media?.type ?? null, c.media?.name ?? null, c.media?.key ?? null]);
    const id = r.rows[0].id as number;
    await k.query(
      `INSERT INTO campaign_recipients (campaign_id, wa_id, status, error)
       SELECT $1, m.wa_id, CASE WHEN ct.opt_in = 1 THEN 'queued' ELSE 'skipped' END,
              CASE WHEN ct.opt_in = -1 THEN 'Opted out' WHEN ct.opt_in = 1 THEN NULL ELSE 'No opt-in on file' END
       FROM list_members m JOIN contacts ct ON ct.wa_id = m.wa_id WHERE m.list_id = $2`, [id, c.listId]);
    await k.query("COMMIT");
    return id;
  } catch (e) { await k.query("ROLLBACK").catch(() => {}); throw e; } finally { k.release(); }
}
export const getCampaign = async (id: number) => (await pool.query("SELECT * FROM campaigns WHERE id = $1", [id])).rows[0] as Campaign | undefined;
export const setCampaign = (id: number, status: string, reason: string | null = null) =>
  pool.query(
    `UPDATE campaigns SET status = $2, pause_reason = $3,
       started_at = CASE WHEN $2 = 'sending' AND started_at IS NULL THEN $4 ELSE started_at END,
       finished_at = CASE WHEN $2 IN ('done','cancelled') THEN $4 ELSE finished_at END WHERE id = $1`, [id, status, reason, Date.now()]);
export const sendingCampaigns = async () => (await pool.query("SELECT * FROM campaigns WHERE status = 'sending' ORDER BY id")).rows as Campaign[];
export const nextQueued = async (id: number, n: number) =>
  (await pool.query(
    `SELECT r.wa_id, c.name FROM campaign_recipients r JOIN contacts c ON c.wa_id = r.wa_id
     WHERE r.campaign_id = $1 AND r.status = 'queued' ORDER BY r.wa_id LIMIT $2`, [id, n])).rows as { wa_id: string; name: string | null }[];
export const markRecipient = (id: number, wa: string, status: string, messageId: string | null, error: string | null) =>
  pool.query("UPDATE campaign_recipients SET status = $3, message_id = $4, error = $5, at = $6 WHERE campaign_id = $1 AND wa_id = $2", [id, wa, status, messageId, error, Date.now()]);
export async function campaignStats(id: number) {
  const r = (await pool.query(
    `SELECT COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE r.status = 'queued')::int AS queued, COUNT(*) FILTER (WHERE r.status = 'sent')::int AS sent,
       COUNT(*) FILTER (WHERE r.status = 'failed')::int AS failed, COUNT(*) FILTER (WHERE r.status = 'skipped')::int AS skipped,
       COUNT(*) FILTER (WHERE m.status IN ('delivered','read'))::int AS delivered, COUNT(*) FILTER (WHERE m.status = 'read')::int AS read,
       COUNT(*) FILTER (WHERE m.status = 'failed')::int AS rejected
     FROM campaign_recipients r LEFT JOIN messages m ON m.id = r.message_id WHERE r.campaign_id = $1`, [id])).rows[0];
  return r as Record<string, number>;
}
export const listCampaigns = async () => {
  const rows = (await pool.query("SELECT c.*, l.name AS list_name FROM campaigns c LEFT JOIN lists l ON l.id = c.list_id ORDER BY c.created_at DESC LIMIT 100")).rows;
  for (const r of rows) r.stats = await campaignStats(r.id);
  return rows;
};
export const campaignProblems = async (id: number) =>
  (await pool.query(
    `SELECT r.wa_id, c.name, r.status, COALESCE(m.error, r.error) AS error FROM campaign_recipients r
     JOIN contacts c ON c.wa_id = r.wa_id LEFT JOIN messages m ON m.id = r.message_id
     WHERE r.campaign_id = $1 AND (r.status IN ('failed','skipped') OR m.status = 'failed') ORDER BY r.status, r.wa_id LIMIT 200`, [id])).rows;

export const setMessageMedia = (id: string, key: string, mime: string, name: string | null) =>
  pool.query("UPDATE messages SET media_key = $2, media_mime = $3, media_name = $4 WHERE id = $1", [id, key, mime, name]);
export const getMessageMedia = async (id: string) =>
  (await pool.query("SELECT media_key, media_mime, media_name FROM messages WHERE id = $1 AND media_key IS NOT NULL", [id])).rows[0] as { media_key: string; media_mime: string; media_name: string | null } | undefined;
export const setCampaignMedia = (id: number, mediaId: string) => pool.query("UPDATE campaigns SET media_id = $2 WHERE id = $1", [id, mediaId]);
