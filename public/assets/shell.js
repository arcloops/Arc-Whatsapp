/* Shared shell for every signed-in page: icon rail, top bar, small helpers. */
(function () {
  const ICONS = {
    overview: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/>',
    contacts: '<path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/>',
    ai: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
    team: '<path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
    campaigns: '<path d="M3 11v2a1 1 0 001 1h2l5 4V6L6 10H4a1 1 0 00-1 1z"/><path d="M15 9a4 4 0 010 6M18 6a8 8 0 010 12"/>',
    settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  };
  // [path, label, icon, adminOnly, secondary]: secondary items move into "More" on phones.
  const NAV = [["/", "Overview", "overview", 0, 0], ["/inbox", "Inbox", "inbox", 0, 0], ["/contacts", "Contacts", "contacts", 0, 0], ["/campaigns", "Campaigns", "campaigns", 1, 0], ["/ai", "AI assistant", "ai", 1, 1], ["/team", "Team", "team", 0, 1], ["/settings", "Settings", "settings", 1, 1]];
  const DOTS = '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>';
  const CHEV = '<path d="M11 17l-5-5 5-5M18 17l-5-5 5-5"/>';
  if (localStorage.getItem("rail") === "compact") document.documentElement.classList.add("rail-compact");
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function api(path, opts) {
    const r = await fetch("/api" + path, opts);
    if (r.status === 401) { location.href = "/login"; throw new Error("signed out"); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Request failed");
    return j;
  }
  const send = (m, p, body) => api(p, { method: m, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  function toast(t) { let e = $("#toast"); if (!e) { e = document.createElement("div"); e.id = "toast"; e.className = "toast"; e.setAttribute("role", "status"); document.body.append(e); } e.textContent = t; e.style.display = "block"; clearTimeout(toast.t); toast.t = setTimeout(() => (e.style.display = "none"), 5000); }
  const ago = (t) => { if (!t) return "Never"; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "Just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : new Date(t).toLocaleDateString([], { day: "numeric", month: "short" }); };
  const clock = (t) => { const d = new Date(t), n = new Date(); return d.toDateString() === n.toDateString() ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" }); };
  const initials = (n) => (String(n || "?").replace(/^\+/, "").trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("") || "?").toUpperCase();
  const title = (c) => c.name || "+" + c.wa_id;

  function build() {
    const page = document.body.dataset.page, heading = document.body.dataset.title || "";
    const main = $("#main");
    const shell = document.createElement("div"); shell.className = "shell";
    const rail = document.createElement("aside"); rail.className = "rail";
    const link = ([h, l, k, adm, sec]) => `<a class="ni ${page === k ? "on" : ""} ${adm ? "adm" : ""} ${sec ? "sec" : ""}" href="${h}" title="${l}" aria-label="${l}"${page === k ? ' aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg><span class="lb">${l}</span>${k === "inbox" ? '<span class="badge" id="navBadge" hidden></span>' : ""}</a>`;
    rail.innerHTML = NAV.map(link).join("") +
      `<button class="ni more-btn" id="moreBtn" aria-label="More" aria-haspopup="true"><svg viewBox="0 0 24 24" aria-hidden="true">${DOTS}</svg><span class="lb">More</span></button>` +
      `<div class="grow"></div><button class="ni tog" id="railTog" aria-label="Collapse sidebar" title="Collapse or expand the sidebar"><svg viewBox="0 0 24 24" aria-hidden="true">${CHEV}</svg><span class="lb">Collapse</span></button>` +
      `<button class="me-btn" id="meBtn" aria-label="Account" title="Account"><span class="av">?</span><span class="mt"><b id="meNameR"></b><i id="meRoleR"></i></span></button>`;
        const top = document.createElement("header"); top.className = "top";
    top.innerHTML = `<a href="/" aria-label="Home" class="mk"><img class="logo" src="/assets/logo/arcloops-loop-color.svg" alt=""></a><h1>${esc(heading)}</h1><a class="pill adm hide-m" id="aiPill" href="/ai"><i></i><span id="aiTxt">AI</span></a><a class="pill hide-m" id="conn" href="/settings"><i></i><span id="connTxt">Checking…</span></a>`;
    shell.append(top, rail, main); document.body.prepend(shell);
    const menu = document.createElement("div"); menu.className = "me-menu"; menu.hidden = true; menu.innerHTML = `<div class="mlinks">${NAV.filter((n) => n[4]).map((n) => `<a class="${n[3] ? "adm" : ""}" href="${n[0]}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[n[2]]}</svg>${n[1]}</a>`).join("")}</div><div class="who"><b id="meName"></b><span id="meRole"></span></div><button id="out">Sign out</button>`;
    document.body.append(menu);
    const toggleMenu = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; };
    $("#meBtn").onclick = toggleMenu; $("#moreBtn").onclick = toggleMenu;
    $("#railTog").onclick = () => { const c = document.documentElement.classList.toggle("rail-compact"); localStorage.setItem("rail", c ? "compact" : "wide"); };
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") { menu.hidden = true; document.querySelectorAll(".back.open").forEach((m) => m.classList.remove("open")); } });
    document.addEventListener("click", (e) => { if (!menu.contains(e.target)) menu.hidden = true; });
    $("#out").onclick = async () => { await fetch("/logout", { method: "POST" }); location.href = "/login"; };
  }

  async function boot() {
    const [st, me] = await Promise.all([api("/status"), api("/me")]);
    const admin = me.role === "admin";
    document.querySelectorAll(".adm").forEach((e) => (e.hidden = !admin));
    $("#conn").classList.toggle("on", st.connected); $("#connTxt").textContent = st.connected ? "WhatsApp connected" : "Not connected";
    const mode = st.ai.mode, on = mode !== "off" && st.ai.key;
    $("#aiPill").classList.toggle("on", on); $("#aiTxt").textContent = !st.ai.key ? "AI not connected" : mode === "auto" ? "AI replies" : mode === "suggest" ? "AI suggests" : "AI off";
    $("#meBtn .av").textContent = initials(me.name); $("#meNameR").textContent = me.name; $("#meRoleR").textContent = admin ? "Admin" : "Employee"; $("#meName").textContent = me.name; $("#meRole").textContent = (admin ? "Admin" : "Employee") + " · " + me.username;
    me.status = st; return me;
  }
  // Turns "[Campaign: Eid offer] Hi Sara..." into a small tag plus plain text, and Meta's raw errors into one clear sentence.
  const clean = (body) => {
    let t = String(body ?? ""), tag = "", m;
    if ((m = t.match(/^\[(Campaign(?: test)?): ([^\]]*)\]\s*/))) { tag = m[1] + " · " + m[2]; t = t.slice(m[0].length); }
    else if ((m = t.match(/^\[template: ([^\]]*)\]$/))) { tag = "Template · " + m[1]; t = ""; }
    if ((m = t.match(/^\[(image|video|document|audio|sticker)(?:: ([^\]]*))?\]\s*/))) { const L = { image: "Photo", video: "Video", document: "Document", audio: "Voice or audio", sticker: "Sticker" }[m[1]]; tag += (tag ? " · " : "") + L + (m[2] ? " · " + m[2] : ""); t = t.slice(m[0].length); }
    return { tag, text: t };
  };
  const failWhy = (err) => {
    const e = String(err || ""), code = (e.match(/^\s*(\d{5,6})\b/) || [])[1];
    const map = { 131042: "WhatsApp could not charge the account. Check the payment method in Meta billing.", 131047: "More than 24 hours since the customer last wrote. Use an approved template instead.", 131026: "This number is not on WhatsApp or cannot receive messages.", 131049: "Meta held this marketing message back to protect the customer experience.", 130429: "Sending too fast. Try again in a moment.", 131030: "This number is not on the allowed test list." };
    return { text: map[code] || e.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 140), full: e };
  };
  window.desk = { $, esc, api, send, toast, ago, clock, initials, title, boot, clean, failWhy };
  build();
})();
