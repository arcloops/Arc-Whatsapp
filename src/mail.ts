import { config } from "./config.js";

export const mailConfigured = () => !!(config.resendKey && config.mailFrom);

export async function sendInviteEmail(to: string, link: string, invitedBy: string, role: string) {
  const text = `${invitedBy} invited you to the Arcloops WhatsApp desk as ${role === "admin" ? "an admin" : "an employee"}.\n\n` +
    `Open this link to choose your password and sign in:\n${link}\n\nThe link works once and expires in 7 days.`;
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const html = `<div style="font-family:Arial,sans-serif;color:#38393B;max-width:480px"><p><b>${esc(invitedBy)}</b> invited you to the Arcloops WhatsApp desk as ${role === "admin" ? "an admin" : "an employee"}.</p>` +
    `<p><a href="${esc(link)}" style="display:inline-block;background:#38393B;color:#fff;padding:12px 20px;text-decoration:none">Accept invite</a></p>` +
    `<p style="color:#6B6C6E;font-size:13px">The link works once and expires in 7 days. If the button does not work, copy this address into your browser:<br>${esc(link)}</p></div>`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: config.mailFrom, to: [to], subject: "You're invited to the Arcloops WhatsApp desk", text, html }),
  });
  if (!res.ok) { const j: any = await res.json().catch(() => ({})); throw new Error(j?.message ?? `Email provider returned ${res.status}`); }
}
