import crypto from "node:crypto";
import type express from "express";
import { config } from "./config.js";

const COOKIE = "desk_session";
const MAX_AGE_S = 7 * 24 * 3600;

// Signing key: SESSION_SECRET if set, otherwise derived from secrets we already have.
const secret = config.sessionSecret ||
  crypto.createHash("sha256").update(`${config.adminPassword}|${config.appSecret}|desk`).digest("hex");

const sign = (payload: string) => crypto.createHmac("sha256", secret).update(payload).digest("base64url");

function safeEqual(a: string, b: string) {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function checkCredentials(user: string, pass: string) {
  if (!config.adminPassword) return false;
  // evaluate both so timing doesn't reveal which one was wrong
  const u = safeEqual(user, config.adminUser);
  const p = safeEqual(pass, config.adminPassword);
  return u && p;
}

function parseCookies(header: string | undefined) {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function readSession(req: express.Request): { u: string; m: number | null } | null {
  const raw = parseCookies(req.headers.cookie)[COOKIE];
  if (!raw) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig || !safeEqual(sig, sign(payload))) return null;
  try {
    const { u, m, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
    return exp > Date.now() ? { u: String(u), m: typeof m === "number" ? m : null } : null;
  } catch { return null; }
}

export function startSession(req: express.Request, res: express.Response, user: string, memberId: number | null) {
  const payload = Buffer.from(JSON.stringify({ u: user, m: memberId, exp: Date.now() + MAX_AGE_S * 1000 })).toString("base64url");
  const secure = req.secure ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure}`);
}

export function endSession(req: express.Request, res: express.Response) {
  const secure = req.secure ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

// Simple in-memory limiter: 8 failed sign-ins per IP per 10 minutes.
const fails = new Map<string, { n: number; reset: number }>();
export function tooManyAttempts(ip: string) {
  const f = fails.get(ip);
  return !!f && f.reset > Date.now() && f.n >= 8;
}
export function recordFailure(ip: string) {
  const f = fails.get(ip);
  if (!f || f.reset < Date.now()) fails.set(ip, { n: 1, reset: Date.now() + 10 * 60_000 });
  else f.n++;
}
export const clearFailures = (ip: string) => fails.delete(ip);
