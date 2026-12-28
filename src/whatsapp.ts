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

 // React to a customer's message with an emoji (empty emoji removes our reaction).
export async function sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
  const res = await fetch(`${base()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "reaction", reaction: { message_id: messageId, emoji } }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.error_user_msg ?? json?.error?.message ?? `WhatsApp reaction failed (${res.status})`);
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

// Downloads a file a customer sent. WhatsApp gives a short-lived address, then the bytes.
export async function downloadMedia(mediaId: string, maxBytes = 25 * 1024 * 1024): Promise<{ buf: Buffer; mime: string }> {
  const meta: any = await graphGet(mediaId);
  if (!meta?.url) throw new Error("No download address for this file");
  if (Number(meta.file_size) > maxBytes) throw new Error("File is larger than the limit");
  const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${config.token}` } });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("File is larger than the limit");
  return { buf, mime: String(meta.mime_type ?? res.headers.get("content-type") ?? "application/octet-stream") };
}

// Sends a file inside the 24-hour reply window. The file is uploaded first (uploadMedia), then sent by its media id.
export async function sendMedia(to: string, type: "image" | "video" | "audio" | "document", mediaId: string, caption?: string, filename?: string): Promise<string> {
  const obj: Record<string, unknown> = { id: mediaId };
  if (caption && type !== "audio") obj.caption = caption;
  if (type === "document" && filename) obj.filename = filename;
  const res = await fetch(`${base()}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type, [type]: obj }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.error_user_msg ?? json?.error?.message ?? `WhatsApp send failed (${res.status})`);
  return json.messages[0].id as string;
}

// Meta wants a sample of a template's image, video or document header. That goes through the separate
// Resumable Upload API (not the media endpoint) and returns a "handle" used only for review.
export async function uploadTemplateSample(buf: Buffer, mime: string, name: string): Promise<string> {
  let appId = config.appId;
  if (!appId) { const a: any = await graphGet("app").catch(() => null); appId = a?.id ?? ""; }
  if (!appId) throw new Error("Could not find the Meta app. Set META_APP_ID on the server.");
  const root = `${config.graphBase}/${config.graphVersion}`;
  const q = new URLSearchParams({ file_length: String(buf.length), file_type: mime, file_name: name });
  const s1 = await fetch(`${root}/${appId}/uploads?${q}`, { method: "POST", headers: { Authorization: `Bearer ${config.token}` } });
  const j1: any = await s1.json().catch(() => ({}));
  if (!s1.ok || !j1.id) throw new Error(j1?.error?.error_user_msg ?? j1?.error?.message ?? `Sample upload failed (${s1.status})`);
  const s2 = await fetch(`${root}/${j1.id}`, { method: "POST", headers: { Authorization: `OAuth ${config.token}`, file_offset: "0" }, body: new Uint8Array(buf) });
  const j2: any = await s2.json().catch(() => ({}));
  if (!s2.ok || !j2.h) throw new Error(j2?.error?.error_user_msg ?? j2?.error?.message ?? `Sample upload failed (${s2.status})`);
  return j2.h as string;
}
