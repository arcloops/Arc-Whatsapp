import * as db from "./db.js";
import { sendTemplate } from "./whatsapp.js";

export type Param = { kind: "name" | "text"; value: string }; // name: the contact's first name, value is the fallback
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function paramValues(params: Param[], contactName: string | null): string[] {
  const first = (contactName ?? "").trim().split(/\s+/)[0];
  return params.map((p) => (p.kind === "name" ? first || p.value || "there" : p.value));
}
export const render = (body: string, vals: string[]) => body.replace(/\{\{(\d+)\}\}/g, (_m, n) => vals[Number(n) - 1] ?? "");

let busy = false;
const SPEED_MS = 250; // about 4 messages a second, well inside Meta's limits

async function run(c: db.Campaign) {
  const params: Param[] = JSON.parse(c.params || "[]");
  let streak = 0, lastErr = "";
  for (;;) {
    const fresh = await db.getCampaign(c.id);
    if (!fresh || fresh.status !== "sending") return;
    const batch = await db.nextQueued(c.id, 20);
    if (!batch.length) { await db.setCampaign(c.id, "done"); return; }
    for (const r of batch) {
      const vals = paramValues(params, r.name);
      try {
        const id = await sendTemplate(r.wa_id, c.template, c.lang, vals, c.media_id ? { id: c.media_id, type: c.media_type as "image" | "video" | "document", filename: c.media_name ?? undefined } : undefined);
        await db.saveOutbound({ id, wa_id: r.wa_id, body: `[Campaign: ${c.name}]${c.media_id ? ` [${c.media_type}: ${c.media_name ?? "file"}]` : ""} ${render(c.body, vals)}`, by: "agent", at: Date.now() });
        await db.markRecipient(c.id, r.wa_id, "sent", id, null);
        streak = 0;
      } catch (e: any) {
        lastErr = String(e.message ?? e).slice(0, 300);
        await db.markRecipient(c.id, r.wa_id, "failed", null, lastErr);
        if (++streak >= 5) { await db.setCampaign(c.id, "paused", `Paused after 5 failures in a row. Last error: ${lastErr}`); return; }
      }
      await sleep(SPEED_MS);
    }
  }
}

async function tick() {
  if (busy) return; busy = true;
  try { for (const c of await db.sendingCampaigns()) await run(c); }
  catch (e) { console.error("campaign worker", e); }
  finally { busy = false; }
}
// A campaign that was sending when the server restarted is still "sending", so this picks it up where it stopped.
export const startCampaignWorker = () => { setInterval(tick, 2000); };
