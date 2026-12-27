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
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS conv_status TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS needs_human INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE contacts ADD COLUMN IF NOT EXISTS ai_draft TEXT;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_log (
      id SERIAL PRIMARY KEY, wa_id TEXT, at BIGINT NOT NULL, action TEXT NOT NULL, input TEXT, output TEXT, error TEXT
    );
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
  (await pool.query("SELECT * FROM messages WHERE wa_id = $1 ORDER BY at ASC", [wa])).rows;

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

export const logAi = (e: { wa_id?: string; action: string; input?: string; output?: string; error?: string }) =>
  pool.query("INSERT INTO ai_log (wa_id, at, action, input, output, error) VALUES ($1,$2,$3,$4,$5,$6)",
    [e.wa_id ?? null, Date.now(), e.action, e.input?.slice(0, 2000) ?? null, e.output?.slice(0, 4000) ?? null, e.error?.slice(0, 1000) ?? null]);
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
