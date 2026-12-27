import dns from "node:dns/promises";
import net from "node:net";

function isPrivate(ip: string): boolean {
  if (net.isIPv6(ip)) return ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80") || ip.startsWith("::ffff:127.") || ip.startsWith("::ffff:10.") || ip.startsWith("::ffff:192.168.");
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

async function safeUrl(raw: string): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http and https addresses work.");
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw new Error("That address is not a public website.");
  return u;
}

async function page(raw: string): Promise<{ text: string; links: string[]; url: URL }> {
  let url = await safeUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8000), headers: { "user-agent": "ArcloopsDeskBot/1.0", accept: "text/html" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { url = await safeUrl(new URL(res.headers.get("location")!, url).href); continue; }
    if (!res.ok) throw new Error(`The site answered ${res.status}.`);
    if (!(res.headers.get("content-type") ?? "").includes("text/html")) throw new Error("That address is not a web page.");
    const html = (await res.text()).slice(0, 400_000);
    const links = [...html.matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)].map((m) => { try { return new URL(m[1], url); } catch { return null; } })
      .filter((l): l is URL => !!l && l.host === url.host && /^https?:$/.test(l.protocol) && !/\.(pdf|jpg|jpeg|png|gif|zip|webp|svg|css|js)$/i.test(l.pathname)).map((l) => l.origin + l.pathname);
    const text = html.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
    return { text, links: [...new Set(links)], url };
  }
  throw new Error("Too many redirects.");
}

// Reads the home page and up to three other pages on the same site; returns a short plain-text summary source.
export async function fetchSiteText(raw: string): Promise<string> {
  const first = await page(raw);
  const parts = [`${first.url.href}: ${first.text.slice(0, 3500)}`];
  const want = first.links.filter((l) => l !== first.url.origin + first.url.pathname && l !== first.url.origin + "/")
    .sort((a, b) => Number(/about|product|shop|service|faq|deliver|contact|price/i.test(b)) - Number(/about|product|shop|service|faq|deliver|contact|price/i.test(a))).slice(0, 3);
  for (const l of want) { try { const p = await page(l); parts.push(`${l}: ${p.text.slice(0, 2000)}`); } catch { /* skip pages that fail */ } }
  return parts.join("\n\n").slice(0, 9000);
}
