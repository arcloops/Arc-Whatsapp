import { readFileSync } from "node:fs";
import { config } from "./config.js";
import * as db from "./db.js";

export const HANDOFF = "[[HUMAN]]";

export type AiSettings = { mode: "off" | "suggest" | "auto"; business: string; website: string; websiteText: string; websiteAt: number; products: string; instructions: string };

export async function aiSettings(): Promise<AiSettings> {
  const s = await db.getSettings();
  const mode = s.ai_mode === "auto" || s.ai_mode === "suggest" || s.ai_mode === "off" ? s.ai_mode : config.autoReply ? "auto" : "off";
  let business = s.ai_business ?? "";
  if (!business) { try { business = readFileSync("business.md", "utf8"); } catch {} }
  return { mode, business, website: s.ai_website ?? "", websiteText: s.ai_website_text ?? "", websiteAt: Number(s.ai_website_at ?? 0), products: s.ai_products ?? "", instructions: s.ai_instructions ?? "" };
}

function system(a: AiSettings) {
  return [
    "You are the WhatsApp customer assistant for a business. Reply briefly and warmly, in the customer's language, as plain text (no markdown).",
    "Answer ONLY from the business information below. Never invent prices, stock, delivery times or policies. If the answer is not there, say you will check and a team member will follow up.",
    `If the customer asks for a person, is upset, wants to cancel or refund, or you cannot answer from the information below, reply with exactly ${HANDOFF} and nothing else.`,
    a.instructions && `House rules from the team:\n${a.instructions}`,
    a.business && `About the business:\n${a.business}`,
    a.websiteText && `From the company website:\n${a.websiteText}`,
    a.products && `Product and price list (the only source for prices and stock):\n${a.products.slice(0, 30000)}`,
  ].filter(Boolean).join("\n\n");
}

// Returns the text to say, or HANDOFF, or null when the AI cannot or should not answer.
export async function aiReply(waId: string, a?: AiSettings): Promise<{ text: string | null; handoff: boolean; error?: string; input?: string; in_tokens?: number; out_tokens?: number }> {
  if (!config.anthropicKey) return { text: null, handoff: false, error: "No ANTHROPIC_API_KEY on the server." };
  a ??= await aiSettings();
  const history = (await db.recentHistory(waId, 12)).map((m) => ({ role: m.direction === "in" ? "user" : "assistant", content: m.body }));
  if (!history.length || history[history.length - 1].role !== "user") return { text: null, handoff: false, error: "Nothing new from the customer to answer." };
  const input = history[history.length - 1].content;
  const res = await fetch(`${config.anthropicBase}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": config.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: config.aiModel, max_tokens: 500, system: system(a), messages: history }),
  });
  if (!res.ok) { const t = await res.text(); console.error("AI error", res.status, t.slice(0, 300)); return { text: null, handoff: false, input, error: `AI provider returned ${res.status}` }; }
  const json: any = await res.json();
  const used = { in_tokens: Number(json.usage?.input_tokens ?? 0) + Number(json.usage?.cache_read_input_tokens ?? 0) + Number(json.usage?.cache_creation_input_tokens ?? 0), out_tokens: Number(json.usage?.output_tokens ?? 0) };
  // The answer can start with a "thinking" block, so join every text block instead of reading only the first one.
  const text: string = (Array.isArray(json.content) ? json.content : []).filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("\n").trim();
  if (!text) return { text: null, handoff: false, input, error: "Empty answer from the AI.", ...used };
  if (text.includes(HANDOFF)) return { text: null, handoff: true, input, ...used };
  return { text, handoff: false, input, ...used };
}
