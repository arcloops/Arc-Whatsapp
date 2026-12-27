import pg from "pg";

// BIGINT (timestamps in ms) comes back as a string by default; we want numbers.
pg.types.setTypeParser(20, (v) => Number(v));

const url = process.env.DATABASE_URL?.split(/\s+#/)[0].trim();
if (!url) throw new Error("DATABASE_URL is not set (add a Postgres service on Railway)");

const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(url);
const pool = new pg.Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } });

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
    `INSERT INTO contacts (wa_id, name, last_at, last_inbound_at, unread) VALUES ($1, $2, $3, $3, 1)
     ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name),
       last_at = EXCLUDED.last_at, last_inbound_at = EXCLUDED.last_inbound_at, unread = contacts.unread + 1`,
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

export const setStatus = (id: string, status: string) =>
  pool.query("UPDATE messages SET status = $1 WHERE id = $2", [status, id]);

export const listContacts = async () =>
  (await pool.query(
    `SELECT c.*, (SELECT body FROM messages WHERE wa_id = c.wa_id ORDER BY at DESC LIMIT 1) AS preview
     FROM contacts c ORDER BY last_at DESC`)).rows;

export const listMessages = async (wa: string) =>
  (await pool.query("SELECT * FROM messages WHERE wa_id = $1 ORDER BY at ASC", [wa])).rows;

export const markRead = (wa: string) => pool.query("UPDATE contacts SET unread = 0 WHERE wa_id = $1", [wa]);
export const setAiPaused = (wa: string, v: boolean) =>
  pool.query("UPDATE contacts SET ai_paused = $1 WHERE wa_id = $2", [v ? 1 : 0, wa]);

export const getContact = async (wa: string) =>
  (await pool.query("SELECT * FROM contacts WHERE wa_id = $1", [wa])).rows[0] as
    | { wa_id: string; last_inbound_at: number; ai_paused: number } | undefined;

export const recentHistory = async (wa: string, n = 10) =>
  ((await pool.query("SELECT direction, body FROM messages WHERE wa_id = $1 ORDER BY at DESC LIMIT $2", [wa, n]))
    .rows as { direction: string; body: string }[]).reverse();
