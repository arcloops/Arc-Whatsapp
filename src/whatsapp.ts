import { config } from "./config.js";

const base = () => `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}`;

export async function sendText(to: string, body: string): Promise<string> {
  const res = await fetch(`${base()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body } }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message ?? `WhatsApp send failed (${res.status})`);
  return json.messages[0].id as string;
}

export async function markAsRead(messageId: string) {
  await fetch(`${base()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: messageId }),
  }).catch(() => {});
}
