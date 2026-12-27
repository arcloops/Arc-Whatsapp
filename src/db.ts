import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";

mkdirSync("data", { recursive: true });
const db = new DatabaseSync("data/desk.db");

db.exec(`
CREATE TABLE IF NOT EXISTS contacts (
  wa_id TEXT PRIMARY KEY,
  name TEXT,
  last_at INTEGER NOT NULL DEFAULT 0,
  last_inbound_at INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  ai_paused INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  wa_id TEXT NOT NULL,
  direction TEXT NOT NULL,       -- in | out
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  status TEXT,                   -- sent | delivered | read | failed
  by TEXT,                       -- agent | ai | customer
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_wa ON messages (wa_id, at);
`);

export function saveInbound(m: { id: string; wa_id: string; name?: string; body: string; kind: string; at: number }) {
  const dup = db.prepare("SELECT 1 FROM messages WHERE id = ?").get(m.id);
  if (dup) return false; // Meta retries webhooks; ignore repeats
  db.prepare("INSERT INTO messages (id, wa_id, direction, body, kind, by, at) VALUES (?, ?, 'in', ?, ?, 'customer', ?)")
    .run(m.id, m.wa_id, m.body, m.kind, m.at);
  db.prepare(`INSERT INTO contacts (wa_id, name, last_at, last_inbound_at, unread) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(wa_id) DO UPDATE SET name = COALESCE(excluded.name, name), last_at = excluded.last_at,
    last_inbound_at = excluded.last_inbound_at, unread = unread + 1`)
    .run(m.wa_id, m.name ?? null, m.at, m.at);
  return true;
}

export function saveOutbound(m: { id: string; wa_id: string; body: string; by: "agent" | "ai"; at: number }) {
  db.prepare("INSERT OR IGNORE INTO messages (id, wa_id, direction, body, status, by, at) VALUES (?, ?, 'out', ?, 'sent', ?, ?)")
    .run(m.id, m.wa_id, m.body, m.by, m.at);
  db.prepare(`INSERT INTO contacts (wa_id, last_at) VALUES (?, ?)
    ON CONFLICT(wa_id) DO UPDATE SET last_at = excluded.last_at`).run(m.wa_id, m.at);
}

export function setStatus(id: string, status: string) {
  db.prepare("UPDATE messages SET status = ? WHERE id = ?").run(status, id);
}

export const listContacts = () =>
  db.prepare(`SELECT c.*, (SELECT body FROM messages WHERE wa_id = c.wa_id ORDER BY at DESC LIMIT 1) AS preview
              FROM contacts c ORDER BY last_at DESC`).all();

export const listMessages = (wa: string) =>
  db.prepare("SELECT * FROM messages WHERE wa_id = ? ORDER BY at ASC").all(wa);

export const markRead = (wa: string) => db.prepare("UPDATE contacts SET unread = 0 WHERE wa_id = ?").run(wa);
export const setAiPaused = (wa: string, v: boolean) =>
  db.prepare("UPDATE contacts SET ai_paused = ? WHERE wa_id = ?").run(v ? 1 : 0, wa);
export const getContact = (wa: string) => db.prepare("SELECT * FROM contacts WHERE wa_id = ?").get(wa) as
  | { wa_id: string; last_inbound_at: number; ai_paused: number } | undefined;
export const recentHistory = (wa: string, n = 10) =>
  (db.prepare("SELECT direction, body FROM messages WHERE wa_id = ? ORDER BY at DESC LIMIT ?").all(wa, n) as
    { direction: string; body: string }[]).reverse();
