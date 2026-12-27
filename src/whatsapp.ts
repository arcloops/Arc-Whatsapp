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

export type Media = { id: string; type: "image" | "video" | "document"; filename?: string };
export async function sendTemplate(to: string, name: string, lang = "en_US", bodyParams: string[] = [], media?: Media): Promise<string> {
  const res = await fetch(`${base()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "template", template: { name, language: { code: lang }, ...(bodyParams.length || media ? { components: [
      ...(media ? [{ type: "header", parameters: [{ type: media.type, [media.type]: { id: media.id, ...(media.type === "document" && media.filename ? { filename: media.filename } : {}) } }] }] : []),
      ...(bodyParams.length ? [{ type: "body", parameters: bodyParams.map((t) => ({ type: "text", text: t })) }] : []),
    ] } : {}) } }),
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

// Uploads a file to WhatsApp and returns its media id (valid for 30 days), used as a template header.
export async function uploadMedia(buf: Buffer, mime: string, name: string): Promise<string> {
  const fd = new FormData();
  fd.append("messaging_product", "whatsapp");
  fd.append("type", mime);
  fd.append("file", new Blob([new Uint8Array(buf)], { type: mime }), name);
  const res = await fetch(`${base()}/media`, { method: "POST", headers: { Authorization: `Bearer ${config.token}` }, body: fd });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) throw new Error(json?.error?.error_user_msg ?? json?.error?.message ?? `Upload failed (${res.status})`);
  return json.id as string;
}
