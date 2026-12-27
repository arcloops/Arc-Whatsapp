import { config } from "./config.js";

const base = () => `${config.graphBase}/${config.graphVersion}/${config.phoneNumberId}`;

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

export async function sendTemplate(to: string, name: string, lang = "en_US", bodyParams: string[] = []): Promise<string> {
  const res = await fetch(`${base()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "template", template: { name, language: { code: lang }, ...(bodyParams.length ? { components: [{ type: "body", parameters: bodyParams.map((t) => ({ type: "text", text: t })) }] } : {}) } }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message ?? `WhatsApp send failed (${res.status})`);
  return json.messages[0].id as string;
}

export async function graphGet(path: string): Promise<any> {
  const res = await fetch(`${config.graphBase}/${config.graphVersion}/${path}`, { headers: { Authorization: `Bearer ${config.token}` } });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message ?? `Graph request failed (${res.status})`);
  return json;
}

export async function graphPost(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${config.graphBase}/${config.graphVersion}/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.error_user_msg ?? json?.error?.message ?? `Graph request failed (${res.status})`);
  return json;
}
