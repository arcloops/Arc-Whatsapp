import { readFileSync } from "node:fs";
import { config } from "./config.js";
import { recentHistory } from "./db.js";

export async function aiReply(waId: string): Promise<string | null> {
  if (!config.anthropicKey) return null;
  let business = "";
  try { business = readFileSync("business.md", "utf8"); } catch {}
  const history = (await recentHistory(waId, 10)).map((m) => ({
    role: m.direction === "in" ? "user" : "assistant",
    content: m.body,
  }));
  if (!history.length || history[history.length - 1].role !== "user") return null;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": config.anthropicKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: config.aiModel,
      max_tokens: 400,
      system:
        "You are a WhatsApp customer assistant for a shop. Reply briefly and warmly in the customer's language. " +
        "Answer ONLY from the business info below. Never invent prices, stock or policies; if it is not there, say you will check and a team member will follow up.\n\n" +
        business,
      messages: history,
    }),
  });
  if (!res.ok) { console.error("AI error", res.status, await res.text()); return null; }
  const json: any = await res.json();
  return json.content?.[0]?.text?.trim() || null;
}
