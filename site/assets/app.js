// PTU Portal — timetable & attendance for students and teachers.
// Static single-page app. Every account's data lives in its own AES-256-GCM encrypted
// bundle (site/data/u/<hash>.json) that only that account's password can decrypt.

import { adminView, bindAdmin, invalidateAdmin } from "./admin.js";
import { teacherAllModules, teacherAddModule, teacherRemoveModule, moveOptions, moveLesson, undoMove, addSession, staffChanges, getSiteContent, siteContent } from "./live.js";
import { initLive, liveLogin, liveHasSession, liveLogout, loadLive, loadModuleMarks, saveSession, changePassword, CHAR_TO_CODE } from "./live.js";

const STORE_KEY = "ptu.session.v1";
const PREF_KEY = "ptu.prefs.v1";
const DAY = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FLAG_ORDER = { "MEETING": 0, "AT RISK": 1, "WARNING": 2, "OK": 3, "No data": 4, "Inactive": 5 };
const MARK = { P: "Present", A: "Authorised absence", U: "Unauthorised absence", ".": "Not recorded" };

const app = document.getElementById("app");
const S = { meta: null, b: null, idx: null, week: null, day: null, prefs: loadPrefs(), live: false, saving: 0 };

// ------------------------------------------------------------------ utilities
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = (n) => String(n).padStart(2, "0");
const fmtMin = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const parseISO = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const toISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (iso, n) => { const d = parseISO(iso); d.setDate(d.getDate() + n); return toISO(d); };
const mondayOf = (iso) => { const d = parseISO(iso); const w = (d.getDay() + 6) % 7; d.setDate(d.getDate() - w); return toISO(d); };
const dow = (iso) => (parseISO(iso).getDay() + 6) % 7;
const todayISO = () => toISO(new Date());
const fmtDate = (iso, opts = {}) => {
  if (!iso) return "—";
  const d = parseISO(iso);
  return `${opts.weekday ? DAY[dow(iso)] + " " : ""}${d.getDate()} ${MONTH[d.getMonth()]}${opts.year ? " " + d.getFullYear() : ""}`;
};
const pct = (x, digits = 0) => (x == null || isNaN(x) ? "—" : `${(x * 100).toFixed(digits)}%`);
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const flagClass = (f) => "flag-" + String(f || "none").toLowerCase().replace(/\s+/g, "-");
const FLAG_LABEL = { MEETING: "Meeting needed", "AT RISK": "At risk", WARNING: "Warning", OK: "On track", "No data": "No marks yet", Inactive: "Inactive" };
const flagChip = (f) => `<span class="chip ${flagClass(f)}">${esc(FLAG_LABEL[f] || f)}</span>`;
const initials = (name) => String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join("").toUpperCase();
const studentName = (s) => [s.last, s.first].filter(Boolean).join(" ");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

function loadPrefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } }
function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify(S.prefs)); } catch { /* ignore */ } }

const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const bytesToB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ crypto & auth
async function bundleUrl(username) {
  const name = (await sha256hex(`${S.meta.pepper}:${username.trim().toLowerCase()}`)).slice(0, 32);
  return `data/u/${name}.json`;
}

async function fetchBundle(username) {
  const res = await fetch(await bundleUrl(username), { cache: "no-cache" });
  if (!res.ok) return null;
  return res.json();
}

async function deriveKey(password, enc) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: b64ToBytes(enc.salt), iterations: enc.iter },
    base, { name: "AES-GCM", length: 256 }, true, ["decrypt"]);
}

async function decryptBundle(enc, key) {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(enc.iv) }, key, b64ToBytes(enc.ct));
  const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"));
  return JSON.parse(await new Response(stream).text());
}

async function login(username, password, remember) {
  const enc = await fetchBundle(username);
  if (!enc) throw new Error("bad");
  const key = await deriveKey(password, enc);
  let bundle;
  try { bundle = await decryptBundle(enc, key); } catch { throw new Error("bad"); }
  const raw = bytesToB64(await crypto.subtle.exportKey("raw", key));
  const record = JSON.stringify({ u: username.trim().toLowerCase(), k: raw, salt: enc.salt });
  sessionStorage.setItem(STORE_KEY, record);
  if (remember) localStorage.setItem(STORE_KEY, record); else localStorage.removeItem(STORE_KEY);
  return bundle;
}

async function restore() {
  const rec = sessionStorage.getItem(STORE_KEY) || localStorage.getItem(STORE_KEY);
  if (!rec) return null;
  try {
    const { u, k, salt } = JSON.parse(rec);
    const enc = await fetchBundle(u);
    if (!enc || enc.salt !== salt) throw new Error("stale"); // data was rebuilt -> sign in again
    const key = await crypto.subtle.importKey("raw", b64ToBytes(k), "AES-GCM", false, ["decrypt"]);
    return await decryptBundle(enc, key);
  } catch {
    logout(false);
    return null;
  }
}

function logout(go = true) {
  if (S.live) liveLogout();
  sessionStorage.removeItem(STORE_KEY);
  localStorage.removeItem(STORE_KEY);
  S.b = null; S.idx = null;
  if (go) { location.hash = ""; render(); }
}

// ------------------------------------------------------------------ data index
function buildIndex(b) {
  const tt = b.timetable;
  const lect = tt.lecturers || {};
  const sessions = [];
  for (const [gid, g] of Object.entries(tt.groups)) {
    for (const [d, s, e, m, t, l, r, wt, wl, id, mv] of g.sessions) {
      sessions.push({ gid, d, s, e, m, t, l, r, wt, wl, id, mv, mod: tt.modules[m] || { name: m, short: m } });
    }
  }
  sessions.sort((a, b2) => (a.d < b2.d ? -1 : a.d > b2.d ? 1 : a.s - b2.s));
  sessions.forEach((x, i) => { x.k = i; });
  const myIds = new Set(b.user.lecturerIds || []);
  const mine = b.role === "teacher" ? sessions.filter((s) => s.l.some((x) => myIds.has(x))) : null;

  // students visible to this account (teacher/admin): key -> {student, modules:[{mod,row}]}
  const students = new Map();
  for (const mod of b.attendance || []) {
    for (const row of mod.students || []) {
      if (!students.has(row.key)) students.set(row.key, { ...row, group: mod.group, modules: [] });
      students.get(row.key).modules.push({ mod, row });
    }
  }
  const attByGroup = {};
  for (const mod of b.attendance || []) (attByGroup[mod.timetableGroup] ||= []).push(mod);
  const dates = sessions.map((s) => s.d);
  return {
    sessions, mine, lect, students, attByGroup,
    first: dates[0] || todayISO(), last: dates[dates.length - 1] || todayISO(),
    groupName: (gid) => { const g = tt.groups[gid]; return g ? `${g.short} · ${g.name}` : gid; },
    lectNames: (ids) => ids.map((x) => lect[x] || "").filter(Boolean).join(", ") || "Teacher not listed",
  };
}

function calendarKeyFor(gids) {
  const cals = new Set(gids.map((g) => S.b.timetable.groups[g]?.calendar).filter(Boolean));
  return cals.size === 1 ? [...cals][0] : "Semester";
}

function weekInfo(mondayIso, calKey) {
  const cal = S.b.calendar[calKey] || S.b.calendar.Semester || [];
  const hit = cal.find((w) => w.wc === mondayIso);
  const note = (S.b.calendar.notes || []).find((n) => n.wc === mondayIso);
  return { label: hit?.label || null, note: note?.text || null };
}

// ------------------------------------------------------------------ shell & routing
function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  return { page: parts[0] || "home", args: parts.slice(1) };
}

function navItems() {
  const r = S.b.role;
  if (r === "student") return [["home", "Today", "home"], ["timetable", "Week", "calendar"], ["attendance", "Attendance", "check"], ["profile", "Me", "user"]];
  const items = [["home", "Today", "home"], ["timetable", r === "admin" ? "Timetables" : "My week", "calendar"],
    ["attendance", "Registers", "check"], ["groups", r === "admin" ? "Groups" : "My students", "users"]];
  if (r === "admin") items.push(["teachers", "Teachers", "briefcase"]);
  if (r === "admin" && S.live) items.push(["admin", "Admin", "settings"]);
  items.push(["profile", "Me", "user"]);
  return items;
}
// the phone tab bar holds at most five places; the rest stay one tap away from Admin
const MOBILE_HIDE = new Set(["teachers", "groups"]);

const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  calendar: '<rect x="3" y="4.5" width="18" height="16.5" rx="2"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  check: '<path d="M9 11.5l2.5 2.5L16 9.5"/><rect x="3" y="3" width="18" height="18" rx="4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c1-3.5 3.5-5.5 6.5-5.5s5.5 2 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c1.8.8 3 2.6 3.6 5.2"/>',
  briefcase: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H3"/>',
  left: '<path d="M15 5l-7 7 7 7"/>', right: '<path d="M9 5l7 7-7 7"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', pin: '<path d="M12 21s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="9" r="2.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>', lock: '<rect x="4" y="10.5" width="16" height="10.5" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17.5v.01"/>', grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  bell: '<path d="M6 17V11a6 6 0 0 1 12 0v6l1.5 2h-15z"/><path d="M10 21h4"/>', book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M9 7h6"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/>', phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
};
const icon = (n, cls = "") => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ""}</svg>`;

function shell(content, active) {
  const items = navItems();
  const u = S.b.user;
  const roleLabel = { student: `Student · Group ${u.group}`, teacher: "Teacher", admin: "Administrator" }[S.b.role];
  return `
  <div class="layout">
    <aside class="sidebar">
      <div class="brand">${logo()}<div><strong>PTU Portal</strong><small>${esc(S.meta.semester || "")}</small></div></div>
      <nav class="side-nav" aria-label="Main">${items.map(([k, label, ic]) => `<a href="#/${k}" class="${active === k ? "active" : ""}">${icon(ic)}<span>${label}</span></a>`).join("")}</nav>
      <div class="side-user"><div class="avatar">${esc(initials(u.name))}</div><div><strong>${esc(u.name)}</strong><small>${esc(roleLabel)}</small></div>
        <button class="icon-btn" data-action="logout" title="Sign out" aria-label="Sign out">${icon("logout")}</button></div>
    </aside>
    <main class="main" id="main">${content}
      <footer class="foot">${S.b.live ? `<span class="live-dot"></span>Up to date as of ${esc(S.b.generated)}` : `Data updated ${esc(S.b.generated)}`}. ${esc(S.meta.institution || "")}</footer>
      <div id="toast" class="toast" role="status" hidden></div>
    </main>
    <nav class="tabbar" aria-label="Main">${items.filter(([k]) => !(S.b.role === "admin" && MOBILE_HIDE.has(k))).map(([k, label, ic]) => `<a href="#/${k}" class="${active === k ? "active" : ""}">${icon(ic)}<span>${label}</span></a>`).join("")}</nav>
  </div>`;
}

function logo() {
  return `<svg class="logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="12" fill="currentColor"/><path d="M14 34V14h9.5a6.5 6.5 0 0 1 0 13H19" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="34" cy="31" r="4" fill="#f2b84b"/></svg>`;
}

function header(title, sub = "", right = "", back = "") {
  return `<header class="page-head">${back ? `<a class="back" href="${back}">${icon("left")}<span>Back</span></a>` : ""}
    <div class="ph-row"><div><h1>${title}</h1>${sub ? `<p class="sub">${sub}</p>` : ""}</div>${right ? `<div class="ph-right">${right}</div>` : ""}</div></header>`;
}

// ------------------------------------------------------------------ login view
// Left half of the sign-in page. Also used for the live preview in Admin > Site content.
function heroStyle(c) { return `--hero:${c.color};--hero-accent:${c.accent}`; }
function heroBgHtml(c) {
  return c.bg ? `<img class="hero-bg" src="${esc(c.bg)}" alt="" style="${bgImgStyle(c)}"><div class="hero-tint" style="background:color-mix(in srgb,${c.color} ${c.tint}%,transparent)"></div>` : "";
}
const bgImgStyle = (c) => `transform:translate(${c.bgDx}%,${c.bgDy}%) scale(${c.bgZoom / 100})`;
const LINK_OK = /^(https:\/\/|http:\/\/|mailto:|tel:|#)/i;
function blockHtml(b) {
  if (!b.show) return "";
  const al = `style="text-align:${b.align}${b.align === "center" ? ";justify-self:center" : b.align === "right" ? ";justify-self:end" : ""}${b.dx || b.dy ? `;transform:translate(${b.dx || 0}px,${b.dy || 0}px)` : ""}"`;
  switch (b.type) {
    case "brand": return `<div class="hb hb-brand brand big" ${al}>${b.logoImg ? `<img class="hb-logo" src="${esc(b.logoImg)}" alt="">` : b.logo ? logo() : ""}<div><strong>${esc(b.name)}</strong><small>${esc(b.institution)}</small></div></div>`;
    case "headline": return b.text ? `<h2 class="hb hb-h-${b.size}" ${al}>${esc(b.text)}</h2>` : "";
    case "lines": return `<ul class="hero-list hb" ${al}>${b.items.filter((x) => x.show && x.text).map((x) => `<li>${icon(x.icon)}<span>${esc(x.text)}</span></li>`).join("")}</ul>`;
    case "text": return b.text ? `<p class="hb hb-text" ${al}>${esc(b.text)}</p>` : "";
    case "image": return b.src ? `<div class="hb" ${al}><img class="hb-img hb-img-${b.size}" src="${esc(b.src)}" alt="${esc(b.alt)}"></div>` : "";
    case "link": return b.label && b.url ? `<div class="hb" ${al}><a class="hb-link ${b.style}" href="${esc(b.url)}" ${/^https?:/i.test(b.url) ? 'target="_blank" rel="noopener noreferrer"' : ""}>${esc(b.label)}</a></div>` : "";
    case "spacer": return `<div class="hb hb-space-${b.size}" aria-hidden="true"></div>`;
  }
  return "";
}
function heroHtml(c) {
  return `<section class="login-hero va-${c.valign}${c.bg ? " has-bg" : ""}" style="${heroStyle(c)}">${heroBgHtml(c)}<div class="hero-inner">${c.blocks.map(blockHtml).join("")}</div></section>`;
}
function renderLogin(err = "") {
  const sc = S.site || siteContent(null);
  document.title = `${sc.formTitle || "Sign in"} · ${sc.blocks.find((b) => b.type === "brand")?.name || "Portal"}`;
  app.innerHTML = `
  <div class="login-wrap">
    ${heroHtml(sc)}
    <section class="login-card">
      <form id="login-form" autocomplete="on" novalidate>
        <h1>${esc(sc.formTitle || "Sign in")}</h1>
        <p class="muted">${esc(S.meta?.semester || "")}</p>
        <label>Username<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required placeholder="Student ID (e.g. U000132) or teacher login"></label>
        <label>Password<span class="pw"><input name="password" type="password" autocomplete="current-password" required placeholder="xxxx-xxxx-xxxx"><button type="button" class="link" data-action="toggle-pw">Show</button></span></label>
        <label class="check"><input type="checkbox" name="remember"> Keep me signed in on this device</label>
        <div class="err" role="alert">${esc(err)}</div>
        <button class="btn primary block" type="submit">Sign in</button>
        ${sc.hint ? `<p class="hint">${esc(sc.hint)}</p>` : ""}
      </form>
    </section>
  </div>`;
  const form = document.getElementById("login-form");
  form.username.focus();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const u = form.username.value.trim(), p = form.password.value;
    const btn = form.querySelector("button[type=submit]");
    if (!u || !p) { form.querySelector(".err").textContent = "Enter your username and password."; return; }
    btn.disabled = true; btn.innerHTML = `<span class="spinner sm"></span> Unlocking your data…`;
    try {
      let b;
      if (S.live) { await liveLogin(u, p, form.remember.checked); btn.innerHTML = `<span class="spinner sm"></span> Loading your data…`; b = await loadLive(); }
      else b = await login(u, p, form.remember.checked);
      start(b);
    } catch (err) {
      btn.disabled = false; btn.textContent = "Sign in";
      form.querySelector(".err").textContent = err?.message && err.message !== "bad" ? `Couldn't load your data: ${err.message}` : "That username and password don't match. Please check and try again.";
      form.password.select();
    }
  });
}

// ------------------------------------------------------------------ timetable rendering
function lanes(items) {
  // assign side-by-side lanes to overlapping sessions within one day
  const sorted = [...items].sort((a, b) => a.s - b.s || b.e - a.e);
  const clusters = []; let cur = null;
  for (const it of sorted) {
    if (!cur || it.s >= cur.end) { cur = { end: it.e, items: [] }; clusters.push(cur); }
    cur.end = Math.max(cur.end, it.e); cur.items.push(it);
  }
  for (const c of clusters) {
    const laneEnds = [];
    for (const it of c.items) {
      let lane = laneEnds.findIndex((end) => end <= it.s);
      if (lane === -1) { lane = laneEnds.length; laneEnds.push(it.e); } else laneEnds[lane] = it.e;
      it._lane = lane;
    }
    for (const it of c.items) it._lanes = laneEnds.length;
  }
  return sorted;
}

function sessionBadge(s) {
  if (s.wt && s.wt !== "Teaching") return `<span class="tag warn">${esc(s.wt)}</span>`;
  return "";
}

function takeLinkFor(s) {
  if (!S.b?.live || S.b.role === "student") return "";
  const mod = S.b.attendance.find((x) => x.editable && x.timetableGroup === s.gid && (x.ttModules || []).includes(s.m));
  if (!mod) return "";
  let i = mod.sessions.findIndex((x) => x.date === s.d && (x.time || "").replace(/\s/g, "").startsWith(fmtMin(s.s)));
  if (i < 0) i = mod.sessions.findIndex((x) => x.date === s.d);
  // no column for this lesson in the register yet: add it first, so marks never land on another day's lesson
  if (i < 0) return `<button class="btn sm take-btn" data-action="take-new" data-sheet="${esc(mod.sheet)}" data-k="${s.k}">${icon("check")} Take attendance</button>`;
  return `<a class="btn sm take-btn" href="#/attendance/${encodeURIComponent(mod.sheet)}/take/${i}">${icon("check")} Take attendance</a>`;
}

function lessonCard(s, { showGroup = false, compact = false, now = false } = {}) {
  const m = s.mod;
  const style = `--tint:${m.tint || "#eef"};--ink:${m.ink || "#223"};--edge:${m.edge || "#557"}`;
  return `<article class="lesson ${compact ? "compact" : ""} ${now ? "is-now" : ""}" style="${esc(style)}">
    <div class="l-time">${fmtMin(s.s)}<small>${fmtMin(s.e)}</small></div>
    <div class="l-body">
      <h4>${esc(m.name)} ${sessionBadge(s)}</h4>
      <p><span class="tag type">${esc(s.t || "")}</span>${showGroup ? `<span class="tag grp">${esc(S.idx.groupName(s.gid))}</span>` : ""}${now ? `<span class="tag live">Now</span>` : ""}</p>
      <dl class="l-facts"><div><dt>Room</dt><dd>${esc(s.r || "—")}</dd></div><div><dt>Teacher</dt><dd>${esc(S.idx.lectNames(s.l))}</dd></div></dl>
      ${s.mv ? `<p class="moved-note">${icon("alert")}<span>Moved from ${esc(movedFromText(s))}${s.mv.note ? `: ${esc(s.mv.note)}` : ""}</span></p>` : ""}
      <div class="l-actions">${s.d <= todayISO() ? takeLinkFor(s) : ""}${canMove(s) ? `<button class="btn sm ghost" data-action="lesson" data-k="${s.k}">Move lesson</button>` : ""}</div>
    </div></article>`;
}

function weekView(sessions, { title = "Timetable", sub = "", showGroup = false, calKey = "Semester", right = "", back = "" } = {}) {
  const idx = S.idx;
  if (!S.week) {
    const t = todayISO();
    S.week = mondayOf(t < idx.first ? idx.first : t > idx.last ? idx.last : t);
    S.day = dow(t) < 6 && mondayOf(t) === S.week ? dow(t) : 0;
  }
  const mon = S.week, sun = addDays(mon, 6);
  const wk = sessions.filter((s) => s.d >= mon && s.d <= sun);
  const days = [0, 1, 2, 3, 4];
  if (wk.some((s) => dow(s.d) === 5)) days.push(5);
  if (wk.some((s) => dow(s.d) === 6)) days.push(6);
  if (!days.includes(S.day)) S.day = 0;
  const info = weekInfo(mon, calKey);
  const t = todayISO();
  const startMin = Math.min(540, ...wk.map((s) => Math.floor(s.s / 60) * 60));
  const endMin = Math.max(1050, ...wk.map((s) => Math.ceil(s.e / 60) * 60));
  const PX = 1.9;
  const hours = []; for (let m = startMin; m <= endMin; m += 60) hours.push(m);
  const nm = nowMin();

  const weeks = []; for (let w = mondayOf(idx.first); w <= idx.last; w = addDays(w, 7)) weeks.push(w);
  const weekOpts = weeks.map((w) => { const wi = weekInfo(w, calKey); return `<option value="${w}" ${w === mon ? "selected" : ""}>${esc(fmtDate(w))} – ${esc(fmtDate(addDays(w, 6)))}${wi.label ? " · " + esc(wi.label) : ""}</option>`; }).join("");

  const toolbar = `<div class="week-bar">
    <button class="icon-btn" data-action="week" data-delta="-7" aria-label="Previous week">${icon("left")}</button>
    <select class="week-select" data-action="week-pick" aria-label="Choose week">${weekOpts}</select>
    <button class="icon-btn" data-action="week" data-delta="7" aria-label="Next week">${icon("right")}</button>
    <button class="btn ghost sm" data-action="week-today">Today</button>
    ${info.label ? `<span class="tag wk">${esc(info.label)}</span>` : ""}
  </div>${info.note ? `<div class="notice">${icon("alert")}<span>${esc(info.note)}</span></div>` : ""}`;

  const grid = `<div class="tt-grid" style="--cols:${days.length};--h:${(endMin - startMin) * PX}px">
    <div class="tt-head"><div></div>${days.map((d) => { const iso = addDays(mon, d); return `<div class="${iso === t ? "today" : ""}"><strong>${DAY[d]}</strong><span>${fmtDate(iso)}</span></div>`; }).join("")}</div>
    <div class="tt-body">
      <div class="tt-hours">${hours.map((m) => `<span style="top:${(m - startMin) * PX}px">${fmtMin(m)}</span>`).join("")}</div>
      ${days.map((d) => {
        const iso = addDays(mon, d);
        const items = lanes(wk.filter((s) => s.d === iso));
        return `<div class="tt-col ${iso === t ? "today" : ""}">
          ${hours.map((m) => `<i class="hl" style="top:${(m - startMin) * PX}px"></i>`).join("")}
          ${iso === t && nm >= startMin && nm <= endMin ? `<i class="now-line" style="top:${(nm - startMin) * PX}px"></i>` : ""}
          ${items.map((s) => {
            const m = s.mod; const w = 100 / s._lanes;
            const style = `top:${(s.s - startMin) * PX}px;height:${Math.max(22, (s.e - s.s) * PX - 3)}px;left:calc(${s._lane * w}% + 2px);width:calc(${w}% - 4px);--tint:${m.tint};--ink:${m.ink};--edge:${m.edge}`;
            const tip = `${m.name} · ${s.t} · ${fmtMin(s.s)}–${fmtMin(s.e)} · Room ${s.r || "—"} · ${S.idx.lectNames(s.l)}${showGroup ? " · " + S.idx.groupName(s.gid) : ""}`;
            return `<button type="button" class="blk ${s.mv ? "moved" : ""}" style="${esc(style)}" title="${esc(tip)}" data-action="lesson" data-k="${s.k}"><b>${esc(m.short || m.name)}</b>
              <span>${fmtMin(s.s)}–${fmtMin(s.e)}${s.t ? ", " + esc(s.t.toLowerCase()) : ""}</span><span class="rm">${icon("pin")}${esc(s.r || "—")}${showGroup ? ", " + esc(S.idx.groupName(s.gid)) : ""}</span>
              <span class="who">${esc(S.idx.lectNames(s.l))}</span>${s.mv ? `<em class="mv">Moved</em>` : s.wt && s.wt !== "Teaching" ? `<em>${esc(s.wt)}</em>` : ""}</button>`;
          }).join("")}
        </div>`;
      }).join("")}
    </div></div>`;

  const dayIso = addDays(mon, S.day);
  const dayItems = wk.filter((s) => s.d === dayIso);
  const mobile = `<div class="day-strip">${days.map((d) => {
      const iso = addDays(mon, d); const n = wk.filter((s) => s.d === iso).length;
      return `<button class="${d === S.day ? "active" : ""} ${iso === t ? "today" : ""}" data-action="day" data-day="${d}"><span>${DAY[d]}</span><strong>${parseISO(iso).getDate()}</strong><i>${n ? "•".repeat(Math.min(n, 4)) : ""}</i></button>`;
    }).join("")}</div>
    <div class="day-list">${dayItems.length ? dayItems.map((s) => lessonCard(s, { showGroup, now: s.d === t && nm >= s.s && nm < s.e })).join("")
      : `<div class="empty">${icon("calendar")}<p>No classes on ${DAY_LONG[S.day]}.</p></div>`}</div>`;

  const total = wk.length;
  const hoursSum = wk.reduce((a, s) => a + (s.e - s.s), 0) / 60;
  return header(title, sub || `${plural(total, "lesson")} this week · ${hoursSum.toFixed(1).replace(/\.0$/, "")} hours`, right, back) +
    `<section class="card tt-card">${toolbar}<div class="tt-desktop">${total ? grid : `<div class="empty">${icon("calendar")}<p>No classes scheduled this week.</p></div>`}</div><div class="tt-mobile">${mobile}</div></section>`;
}

// ------------------------------------------------------------------ attendance widgets
function ring(value, label, cls = "") {
  const v = value == null ? 0 : Math.max(0, Math.min(1, value));
  const C = 2 * Math.PI * 42;
  return `<div class="ring ${cls}"><svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="42" class="trk"/><circle cx="50" cy="50" r="42" class="val" style="stroke-dasharray:${C};stroke-dashoffset:${C * (1 - v)}"/></svg>
    <div><strong>${value == null ? "—" : pct(value)}</strong><small>${esc(label)}</small></div></div>`;
}

function absenceBar(st) {
  const set = S.b.settings;
  const abs = Math.min(1, st.flagPct || 0), ua = Math.min(1, st.uaPct || 0);
  const scale = (x) => Math.min(100, (x / 0.6) * 100); // bar shows 0–60% of planned hours
  return `<div class="absbar" aria-label="Absence ${pct(abs)} of planned hours">
    <div class="track"><span class="fill abs" style="width:${scale(abs)}%"></span><span class="fill ua" style="width:${scale(ua)}%"></span>
      <i style="left:${scale(set.warnUA)}%" title="Warning: unauthorised absence above ${pct(set.warnUA)}"></i>
      <i style="left:${scale(set.atRisk)}%" title="At risk: absence above ${pct(set.atRisk)}"></i>
      <i style="left:${scale(set.meeting)}%" title="Meeting: absence at or above ${pct(set.meeting)}"></i></div>
    <div class="ticks"><span style="left:${scale(set.warnUA)}%">${pct(set.warnUA)}</span><span style="left:${scale(set.atRisk)}%">${pct(set.atRisk)}</span><span style="left:${scale(set.meeting)}%">${pct(set.meeting)}</span></div>
  </div>`;
}

function statTiles(st) {
  return `<div class="tiles">
    <div class="tile"><small>Present</small><strong>${st.P}</strong></div>
    <div class="tile"><small>Authorised absence</small><strong>${st.AA}</strong></div>
    <div class="tile"><small>Unauthorised absence</small><strong>${st.UA}</strong></div>
    <div class="tile"><small>Planned hours</small><strong>${st.planned}</strong></div>
  </div>`;
}

function marksStrip(mod, marks) {
  return `<div class="strip" role="img" aria-label="Lesson-by-lesson attendance">${mod.sessions.map((s, i) => {
    const m = s.status ? "x" : marks[i];
    const tip = `${s.tw || "Week " + s.wk} · ${s.day || ""} ${fmtDate(s.date)} · ${s.time || ""} · ${s.status || MARK[m] || ""}`;
    return `<i class="mk mk-${m === "." ? "n" : m}" title="${esc(tip)}"></i>`;
  }).join("")}</div>`;
}

function sessionTable(mod, marks) {
  const t = todayISO();
  const rows = mod.sessions.map((s, i) => ({ s, m: marks[i] })).reverse();
  return `<div class="table-wrap"><table class="tbl sessions">
    <thead><tr><th>Week</th><th>Date</th><th>Time</th><th>Type</th><th>Status</th></tr></thead>
    <tbody>${rows.map(({ s, m }) => {
      let status;
      if (s.status) status = `<span class="chip flag-none">${esc(s.status)}</span>`;
      else if (m === "P") status = `<span class="chip mk-P">Present</span>`;
      else if (m === "A") status = `<span class="chip mk-A">Authorised absence</span>`;
      else if (m === "U") status = `<span class="chip mk-U">Unauthorised absence</span>`;
      else if (s.date && s.date > t) status = `<span class="chip flag-none">Upcoming</span>`;
      else status = `<span class="chip flag-none">Not recorded</span>`;
      return `<tr><td>${esc(s.tw || s.wk || "")}</td><td>${esc(fmtDate(s.date, { weekday: true }))}${s.held ? `<small class="muted block">held ${esc(fmtDate(s.held))}</small>` : ""}</td><td>${esc(s.time || "")}</td><td>${esc(s.type || "")}</td><td>${status}</td></tr>`;
    }).join("")}</tbody></table></div>`;
}

function policyNote() {
  const s = S.b.settings;
  return `<details class="policy"><summary>How attendance is calculated</summary>
    <p>Percentages use <b>all planned hours of the subject</b> (cancelled lessons removed). A blank (not recorded) lesson is never counted as an absence.</p>
    <ul>
      <li>${flagChip("WARNING")} unauthorised absence above ${pct(s.warnUA)} of planned hours</li>
      <li>${flagChip("AT RISK")} total absence above ${pct(s.atRisk)}${s.includeAA ? " (authorised + unauthorised)" : " (unauthorised only)"}</li>
      <li>${flagChip("MEETING")} absence at or above ${pct(s.meeting)}: a recorded meeting is required</li>
    </ul><p class="muted">Flags are indicators for staff, not academic decisions.</p></details>`;
}

// ------------------------------------------------------------------ student views
// ------------------------------------------------------------------ moving a lesson (teachers of that lesson, admins)
const movedFromText = (s) => { const f = s.mv.from; return `${fmtDate(f.date, { weekday: true })} ${fmtMin(f.start_min)}, room ${f.room || "—"}`; };
function canMove(s) {
  if (!S.live || !s.id || s.d < todayISO()) return false;
  if (S.b.role === "admin") return true;
  return S.b.role === "teacher" && s.l.some((x) => (S.b.user.lecturerIds || []).includes(x));
}
let MV = null; // { s, date, opts, start, room }
function lessonDialog() {
  let d = document.getElementById("ldlg");
  if (!d) {
    d = document.createElement("dialog"); d.id = "ldlg"; d.className = "dlg"; document.body.appendChild(d);
    d.addEventListener("click", onLessonDlg); d.addEventListener("change", onLessonDlg);
  }
  return d;
}
function openLesson(k) {
  const s = S.idx.sessions[k]; if (!s) return;
  MV = { s, date: s.d, opts: null, start: null, room: null };
  const d = lessonDialog(); d.innerHTML = lessonDetailHtml(s); d.showModal();
}
function lessonDetailHtml(s) {
  const m = s.mod;
  return `<div class="form lesson-detail" style="${esc(`--tint:${m.tint || "#e6f0ec"};--edge:${m.edge || "#145a47"}`)}">
    <div class="ld-head"><h3>${esc(m.name)}</h3><button class="icon-btn" data-ld="close" aria-label="Close">✕</button></div>
    <dl class="ld-facts">
      <div><dt>When</dt><dd>${esc(fmtDate(s.d, { weekday: true, year: true }))}, ${fmtMin(s.s)}–${fmtMin(s.e)}</dd></div>
      <div><dt>Room</dt><dd>${esc(s.r || "—")}</dd></div>
      <div><dt>Teacher</dt><dd>${esc(S.idx.lectNames(s.l))}</dd></div>
      <div><dt>Type</dt><dd>${esc(s.t || "—")}</dd></div>
      <div><dt>Group</dt><dd>${esc(S.idx.groupName(s.gid))}</dd></div>
      ${s.wl ? `<div><dt>Week</dt><dd>${esc(s.wl)}</dd></div>` : ""}
    </dl>
    ${s.mv ? `<p class="moved-note">${icon("alert")}<span>Moved from ${esc(movedFromText(s))} by ${esc(s.mv.by || "staff")}${s.mv.note ? `: ${esc(s.mv.note)}` : ""}</span></p>` : ""}
    <div class="row-btns">${s.d <= todayISO() ? takeLinkFor(s) : ""}
      ${canMove(s) ? `<button class="btn primary" data-ld="start-move">Move this lesson</button>` : ""}
      ${canMove(s) && s.mv ? `<button class="btn" data-ld="undo">Put it back</button>` : ""}</div></div>`;
}
function moveHtml() {
  const { s, date, opts, start, room } = MV;
  const dur = s.e - s.s;
  const byStart = new Map();
  for (const o of opts || []) { if (!byStart.has(o.start_min)) byStart.set(o.start_min, []); byStart.get(o.start_min).push(o); }
  const rooms = start != null ? byStart.get(start) || [] : [];
  return `<form class="form move-form" data-ld-form="move"><div class="ld-head"><h3>Move ${esc(s.mod.name)}</h3><button type="button" class="icon-btn" data-ld="close" aria-label="Close">✕</button></div>
    <p class="muted">Now: ${esc(fmtDate(s.d, { weekday: true }))}, ${fmtMin(s.s)}–${fmtMin(s.e)}, room ${esc(s.r || "—")}. </p>
    <p class="fit-note">This lesson lasts <b>${dur} minutes</b>. Each time below keeps the whole ${dur} minutes clear of every other lesson of this group, of the teacher, and of the room you pick.</p>
    <label>Day<input type="date" name="date" value="${esc(date)}" min="${todayISO()}" data-ld="date"></label>
    <fieldset><legend>1. New time</legend>
      ${opts == null ? `<div class="boot inline sm"><div class="spinner"></div><span>Finding free times…</span></div>`
        : byStart.size ? `<div class="slot-grid">${[...byStart.keys()].map((m) => `<button type="button" class="slot ${m === start ? "on" : ""}" data-ld="start" data-m="${m}">${fmtMin(m)}–${fmtMin(m + dur)}<small>${byStart.get(m).length} free room${byStart.get(m).length === 1 ? "" : "s"}</small></button>`).join("")}</div>`
        : `<p class="muted">No free time that day. Try another day.</p>`}</fieldset>
    ${start != null ? `<fieldset><legend>2. Room at ${fmtMin(start)}–${fmtMin(start + dur)}</legend><div class="slot-grid rooms">${rooms.map((o) => `<button type="button" class="slot ${o.room === room ? "on" : ""}" data-ld="room" data-r="${esc(o.room)}">${esc(o.room)}${o.same_room ? "<small>same room</small>" : ""}</button>`).join("")}</div></fieldset>` : ""}
    <label>Message for students and teachers <small class="muted">(optional)</small><input name="note" maxlength="140" placeholder="e.g. Moved because of the exam in room 401"></label>
    <div class="row-btns end"><button type="button" class="btn ghost" data-ld="back">Back</button><button class="btn primary" type="submit" ${room ? "" : "disabled"}>${room ? `Move to ${esc(fmtDate(date, { weekday: true }))} ${fmtMin(start)}, ${esc(room)}` : "Pick a time and room"}</button></div></form>`;
}
async function loadOpts() {
  const d = lessonDialog(); const want = MV.date;
  MV.opts = null; MV.start = null; MV.room = null; d.innerHTML = moveHtml();
  try { const o = await moveOptions(MV.s.id, want); if (MV.date === want) { MV.opts = o; d.innerHTML = moveHtml(); } }
  catch (x) { toast(x.message, true); d.close(); }
}
async function onLessonDlg(e) {
  const d = lessonDialog();
  if (e.type === "change" && e.target.dataset.ld === "date") { MV.date = e.target.value; return loadOpts(); }
  const b = e.target.closest("[data-ld]"); if (!b || e.type !== "click") return;
  const act = b.dataset.ld;
  if (act === "close") return d.close();
  if (act === "back") { d.innerHTML = lessonDetailHtml(MV.s); return; }
  if (act === "start-move") return loadOpts();
  if (act === "start") { MV.start = Number(b.dataset.m); MV.room = null; const n = d.querySelector("[name=note]")?.value; d.innerHTML = moveHtml(); if (n) d.querySelector("[name=note]").value = n; return; }
  if (act === "room") { MV.room = b.dataset.r; const n = d.querySelector("[name=note]")?.value; d.innerHTML = moveHtml(); if (n) d.querySelector("[name=note]").value = n; return; }
  if (act === "undo") {
    b.disabled = true;
    try { await undoMove(MV.s.id); STAFF_CH_AT = 0; d.close(); await reloadLive(); toast("Lesson put back"); } catch (x) { toast(x.message, true); b.disabled = false; }
  }
}
document.addEventListener("submit", async (e) => {
  if (e.target.dataset.ldForm !== "move") return;
  e.preventDefault();
  const btn = e.target.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "Moving…";
  try {
    await moveLesson(MV.s.id, MV.date, MV.start, MV.room, e.target.note.value);
    STAFF_CH_AT = 0;
    lessonDialog().close(); await reloadLive(); toast("Lesson moved. Students will see the change.");
  } catch (x) { toast(x.message, true); btn.disabled = false; btn.textContent = "Try again"; }
});

// the one big thing on a home screen: the lesson happening now, or the next one
function nextTicket(list) {
  const t = todayISO(), nm = nowMin();
  const cur = list.find((s) => s.d === t && nm >= s.s && nm < s.e);
  const nxt = cur || list.find((s) => s.d > t || (s.d === t && s.s > nm));
  if (!nxt) return "";
  const m = nxt.mod;
  const when = cur ? "Now" : nxt.d === t ? `Today, in ${fmtIn(nxt.s - nm)}` : fmtDate(nxt.d, { weekday: true });
  return `<section class="ticket" style="${esc(`--tint:${m.tint || "#e6f0ec"};--edge:${m.edge || "#145a47"}`)}" aria-label="${cur ? "Current lesson" : "Next lesson"}">
    <div class="tk-main"><p class="tk-when">${esc(when)}</p><h2>${esc(m.name)}</h2>
      <p class="tk-time">${fmtMin(nxt.s)}–${fmtMin(nxt.e)}${nxt.t ? `, ${esc(nxt.t.toLowerCase())}` : ""}</p>
      <p class="tk-who">${esc(S.idx.lectNames(nxt.l))}${S.b.role !== "student" ? `, ${esc(S.idx.groupName(nxt.gid))}` : ""}</p>
      ${nxt.mv ? `<p class="moved-note">${icon("alert")}<span>Moved from ${esc(movedFromText(nxt))}${nxt.mv.note ? `: ${esc(nxt.mv.note)}` : ""}</span></p>` : ""}
      ${S.b.role !== "student" && nxt.d <= t ? takeLinkFor(nxt) : ""}</div>
    <div class="tk-room"><small>Room</small><strong>${esc(nxt.r || "—")}</strong></div></section>`;
}
function changesCard(list) {
  const t = todayISO();
  const ch = list.filter((s) => s.mv && s.d >= t).slice(0, 8);
  if (!ch.length) return "";
  return `<section class="card changes"><div class="card-h"><h3>Timetable changes</h3></div><ul class="change-list">${ch.map((s) =>
    `<li><button class="link-row" data-action="lesson" data-k="${s.k}"><b>${esc(s.mod.name)}</b>
      <span>Now <b>${esc(fmtDate(s.d, { weekday: true }))} ${fmtMin(s.s)}, room ${esc(s.r || "—")}</b></span>
      <small class="muted">Was ${esc(movedFromText(s))}${s.mv.note ? `. ${esc(s.mv.note)}` : ""}</small></button></li>`).join("")}</ul></section>`;
}
// Every teacher and admin is told about every timetable change across PTU (not only their own groups).
let STAFF_CH = null, STAFF_CH_AT = 0;
function staffChangesCard() {
  if (!STAFF_CH || Date.now() - STAFF_CH_AT > 60000) {
    STAFF_CH_AT = Date.now();
    staffChanges().then((rows) => {
      const changed = JSON.stringify(rows) !== JSON.stringify(STAFF_CH);
      STAFF_CH = rows;
      if (changed && location.hash.replace(/^#\/?/, "").split("/")[0] in { "": 1, home: 1 }) render();
    }).catch(() => { STAFF_CH = STAFF_CH || []; });
  }
  const t = todayISO();
  const list = (STAFF_CH || []).filter((c) => c.date >= t);
  if (!list.length) return "";
  const byId = new Map(S.idx.sessions.filter((s) => s.id).map((s) => [s.id, s]));
  const mineN = list.filter((c) => c.mine).length;
  return `<section class="card changes" aria-live="polite"><div class="card-h"><h3>Timetable changes</h3>
    <span class="muted small">${list.length} across PTU${mineN ? `, ${mineN} in your groups` : ""}</span></div>
    <ul class="change-list">${list.slice(0, 12).map((c) => {
      const f = c.moved_from || {}, s = byId.get(c.id);
      const inner = `<b>${esc(c.subject)}</b> <span class="muted">${esc(c.group_short)} ${esc(c.group_name)}${c.teachers ? ", " + esc(c.teachers) : ""}</span>
        <span>Now <b>${esc(fmtDate(c.date, { weekday: true }))} ${fmtMin(c.start_min)}–${fmtMin(c.end_min)}, room ${esc(c.room || "—")}</b></span>
        <small class="muted">Was ${esc(fmtDate(f.date, { weekday: true }))} ${fmtMin(f.start_min)}–${fmtMin(f.end_min)}, room ${esc(f.room || "—")}. Moved by ${esc(c.moved_by || "—")}${c.move_note ? `: ${esc(c.move_note)}` : ""}</small>`;
      return `<li class="${c.mine ? "mine" : ""}">${s ? `<button class="link-row" data-action="lesson" data-k="${s.k}">${c.mine ? `<span class="tag">Your group</span>` : ""}${inner}</button>` : `<div class="link-row">${inner}</div>`}</li>`;
    }).join("")}</ul></section>`;
}
const fmtIn = (m) => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + " min" : ""}`.trim();

function studentHome() {
  const b = S.b, u = b.user, t = todayISO();
  const all = S.idx.sessions;
  const todays = all.filter((s) => s.d === t);
  const next = todays.length ? null : all.find((s) => s.d > t);
  const nextDay = next ? all.filter((s) => s.d === next.d) : [];
  const nm = nowMin();
  const totP = b.attendance.reduce((a, m) => a + m.me.stats.P, 0);
  const totRec = b.attendance.reduce((a, m) => a + m.me.stats.rec, 0);
  const flagged = b.attendance.filter((m) => ["WARNING", "AT RISK", "MEETING"].includes(m.me.stats.flag))
    .sort((a, c) => FLAG_ORDER[a.me.stats.flag] - FLAG_ORDER[c.me.stats.flag]);
  const hello = new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 18 ? "Good afternoon" : "Good evening";
  const wi = weekInfo(mondayOf(t), calendarKeyFor([u.timetableGroup]));
  return header(`${hello}, ${esc(u.first)}`, `${esc(fmtDate(t, { weekday: true, year: true }))}${wi.label ? ", " + esc(wi.label) : ""}. Group ${esc(u.group)}`) + nextTicket(all) + changesCard(all) + `
  <div class="grid-2">
    <section class="card"><div class="card-h"><h3>${todays.length ? "Today's classes" : next ? `Next classes · ${esc(fmtDate(next.d, { weekday: true }))}` : "Classes"}</h3><a href="#/timetable" class="link">Full timetable</a></div>
      ${(todays.length ? todays : nextDay).map((s) => lessonCard(s, { now: s.d === t && nm >= s.s && nm < s.e })).join("") || `<div class="empty">${icon("calendar")}<p>No upcoming classes in the timetable.</p></div>`}
    </section>
    <section class="card"><div class="card-h"><h3>Your attendance</h3><a href="#/attendance" class="link">See every lesson</a></div>
      <div class="overview">${ring(totRec ? totP / totRec : null, "attended")}
        <div><p class="big">${totP} <small>of ${totRec} recorded lessons attended</small></p>
        ${flagged.length ? `<p class="warn-text">${icon("alert")} ${plural(flagged.length, "subject")} need${flagged.length === 1 ? "s" : ""} attention</p>` : `<p class="ok-text">You're on track in every subject.</p>`}</div></div>
      <ul class="mini-list">${b.attendance.map((m) => `<li><a href="#/attendance/${encodeURIComponent(m.sheet)}"><span>${esc(m.name)}</span><span class="r">${pct(m.me.stats.recPct)} ${flagChip(m.me.stats.flag)}</span></a></li>`).join("")}</ul>
    </section>
  </div>`;
}

function studentAttendance() {
  const b = S.b;
  const view = S.prefs.attView || "modules";
  const mods = [...b.attendance].sort((a, c) => FLAG_ORDER[a.me.stats.flag] - FLAG_ORDER[c.me.stats.flag] || a.name.localeCompare(c.name));
  if (!mods.length) return header("My attendance") + `<div class="empty card">${icon("check")}<p>No attendance has been recorded for you yet.</p></div>`;
  const all = myLessons();
  const tot = { P: 0, A: 0, U: 0, n: 0, up: 0, x: 0 };
  for (const l of all) tot[l.k]++;
  const rec = tot.P + tot.A + tot.U;
  const worst = mods[0].me.stats.flag;
  const tabs = `<div class="seg-tabs">${[["modules", "By subject"], ["lessons", "Every lesson"], ["months", "By month"]].map(([k, l]) =>
    `<button class="chip-btn ${view === k ? "active" : ""}" data-action="att-view" data-view="${k}">${l}</button>`).join("")}</div>`;
  const summary = `<section class="card att-summary"><div class="mc-row">${ring(rec ? tot.P / rec : null, "attended", "")}
    <div class="mc-stats"><div class="tiles">
      <div class="tile t-ok"><small>Present</small><strong>${tot.P}</strong></div><div class="tile t-warn"><small>Authorised absence</small><strong>${tot.A}</strong></div>
      <div class="tile t-bad"><small>Unauthorised absence</small><strong>${tot.U}</strong></div><div class="tile"><small>Not recorded</small><strong>${tot.n}</strong></div></div>
      <p class="muted">${plural(rec, "lesson")} recorded across ${plural(mods.length, "subject")}${tot.up ? ` · ${tot.up} still to come` : ""}${tot.x ? ` · ${tot.x} cancelled` : ""}. Lowest standing: ${flagChip(worst)}</p></div></div></section>`;
  let body;
  if (view === "lessons") body = lessonList(all);
  else if (view === "months") body = monthTable(all);
  else body = `<div class="mod-grid">${mods.map((m) => {
      const st = m.me.stats;
      return `<a class="card mod-card" href="#/attendance/${encodeURIComponent(m.sheet)}">
        <div class="card-h"><div><h3>${esc(m.name)}</h3><p class="muted">${esc(m.code || "")}${m.leader ? " · " + esc(m.leader) : ""}</p></div>${flagChip(st.flag)}</div>
        <div class="mc-row">${ring(st.recPct, "attended", "sm")}<div class="mc-stats"><p><b>${st.P}</b> present · <b>${st.AA}</b> authorised · <b>${st.UA}</b> unauthorised</p>
        <p class="muted">Absence: ${pct(st.absPct, 1)} of ${st.planned} planned hours</p>${absenceBar(st)}</div></div>
        ${marksStrip(m, m.me.marks)}</a>`;
    }).join("")}</div>`;
  return header("My attendance", `${plural(mods.length, "subject")}, group ${esc(b.user.group)}`) + summary + tabs + body + policyNote();
}

// every attendance session of the signed-in student, with teacher & room from the matching timetable lesson
function myLessons() {
  const t = todayISO(), out = [];
  for (const m of S.b.attendance) {
    m.sessions.forEach((se, i) => {
      const c = m.me.marks[i];
      const k = se.status ? "x" : c === "P" || c === "A" || c === "U" ? c : se.date && se.date > t ? "up" : "n";
      const startMin = /^(\d{1,2}):(\d{2})/.test(se.time || "") ? Number(RegExp.$1) * 60 + Number(RegExp.$2) : null;
      const tt = se.date ? S.idx.sessions.find((x) => x.d === se.date && (startMin == null || Math.abs(x.s - startMin) <= 10) && (!m.ttModules?.length || m.ttModules.includes(x.m))) : null;
      out.push({ m, se, i, k, tt });
    });
  }
  return out.sort((a, c) => (c.se.date || "").localeCompare(a.se.date || "") || (c.se.time || "").localeCompare(a.se.time || ""));
}

const LESSON_LABEL = { P: ["mk-P", "Present"], A: ["mk-A", "Authorised absence"], U: ["mk-U", "Unauthorised absence"], n: ["flag-none", "Not recorded"], up: ["flag-none", "Upcoming"], x: ["flag-none", "Cancelled"] };
function lessonList(all) {
  const f = S.prefs.lessonFilter || "all";
  const groups = { all: (l) => l.k !== "up", absent: (l) => l.k === "A" || l.k === "U", P: (l) => l.k === "P", n: (l) => l.k === "n", up: (l) => l.k === "up" };
  const names = { all: "All so far", absent: "Absences", P: "Present", n: "Not recorded", up: "Upcoming" };
  const chips = Object.keys(groups).map((k) => `<button class="chip-btn ${f === k ? "active" : ""}" data-action="lesson-filter" data-f="${k}">${names[k]} <span>${all.filter(groups[k]).length}</span></button>`).join("");
  const list = all.filter(groups[f] || groups.all);
  let month = "";
  const rows = list.map((l) => {
    const mo = l.se.date ? l.se.date.slice(0, 7) : "";
    const head = mo !== month ? `<li class="month-h">${mo ? `${MONTH[Number(mo.slice(5)) - 1]} ${mo.slice(0, 4)}` : "Date not set"}</li>` : "";
    month = mo;
    const [cls, label] = l.se.status ? ["flag-none", l.se.status] : LESSON_LABEL[l.k];
    const who = l.tt ? [S.idx.lectNames(l.tt.l), l.tt.r].filter(Boolean).join(" · ") : "";
    return `${head}<li class="lesson-row k-${l.k}"><div class="lr-date"><b>${l.se.date ? parseISO(l.se.date).getDate() : "—"}</b><span>${esc(l.se.day || (l.se.date ? DAY[dow(l.se.date)] : ""))}</span></div>
      <div class="lr-main"><a href="#/attendance/${encodeURIComponent(l.m.sheet)}"><b>${esc(l.m.name)}</b></a>
        <small class="muted block">${esc(l.se.time || "")}${l.se.type ? " · " + esc(l.se.type) : ""}${l.se.tw ? " · " + esc(l.se.tw) : ""}${who ? " · " + esc(who) : ""}</small></div>
      <span class="chip ${cls}">${esc(label)}</span></li>`;
  }).join("");
  return `<section class="card"><div class="chips filter-chips">${chips}</div>
    ${list.length ? `<ul class="lesson-list">${rows}</ul>` : `<p class="muted">No lessons match this filter.</p>`}</section>`;
}

function monthTable(all) {
  const by = new Map();
  for (const l of all) {
    if (!l.se.date || l.k === "x" || l.k === "up") continue;
    const k = l.se.date.slice(0, 7);
    if (!by.has(k)) by.set(k, { P: 0, A: 0, U: 0, n: 0 });
    by.get(k)[l.k]++;
  }
  const rows = [...by.entries()].sort().map(([k, v]) => {
    const rec = v.P + v.A + v.U;
    return `<tr><td><b>${MONTH[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}</b></td><td class="num">${v.P}</td><td class="num">${v.A}</td><td class="num">${v.U}</td><td class="num">${v.n}</td>
      <td class="num"><b>${rec ? pct(v.P / rec, 0) : "—"}</b></td><td class="bar-cell">${rec ? `<div class="mini-bar"><i class="p" style="width:${(v.P / rec) * 100}%"></i><i class="a" style="width:${(v.A / rec) * 100}%"></i><i class="u" style="width:${(v.U / rec) * 100}%"></i></div>` : ""}</td></tr>`;
  }).join("");
  return `<section class="card"><div class="table-wrap"><table class="tbl"><thead><tr><th>Month</th><th class="num">Present</th><th class="num">Auth.</th><th class="num">Unauth.</th><th class="num">Not rec.</th><th class="num">Attended</th><th></th></tr></thead>
    <tbody>${rows || `<tr><td colspan="7" class="muted">Nothing recorded yet.</td></tr>`}</tbody></table></div>
    <p class="muted small">"Attended" is the share of recorded lessons you were present at.</p></section>`;
}

function studentModule(sheet) {
  const m = S.b.attendance.find((x) => x.sheet === sheet);
  if (!m) return notFound();
  const st = m.me.stats;
  return header(esc(m.name), `${esc(m.code || "")}${m.leader ? " · Subject leader: " + esc(m.leader) : ""}`, flagChip(st.flag), "#/attendance") + `
  <section class="card"><div class="mc-row">${ring(st.recPct, "of recorded")}
    <div class="mc-stats">${statTiles(st)}<p class="muted">Absence ${pct(st.absPct, 1)} · unauthorised ${pct(st.uaPct, 1)} of planned hours</p>${absenceBar(st)}
    <p class="action">${esc(S.b.settings.actions[st.flag] || "")}</p></div></div>
    ${marksStrip(m, m.me.marks)}<div class="legend"><span><i class="mk mk-P"></i>Present</span><span><i class="mk mk-A"></i>Authorised</span><span><i class="mk mk-U"></i>Unauthorised</span><span><i class="mk mk-n"></i>Not recorded</span><span><i class="mk mk-x"></i>Cancelled</span></div>
  </section>
  <section class="card"><div class="card-h"><h3>Every lesson</h3><span class="muted">${plural(m.sessions.length, "lesson")}</span></div>${sessionTable(m, m.me.marks)}</section>${policyNote()}`;
}

function profile() {
  const b = S.b, u = b.user;
  const rows = b.role === "student"
    ? [["Full name", [u.last, u.first, u.middle].filter(Boolean).join(" ")], ["Group", u.group], ["Number in group", u.no], ["Programme", u.programme], ["Level", u.level], ["Status", u.status], ["Username", b.username]]
    : [["Name", u.name], ["Role", b.role === "admin" ? "Academic Administration" : "Teacher"], ["Username", b.username],
       ["Groups", Object.keys(b.timetable.groups).map((g) => S.idx.groupName(g)).join(", ")], ["Subjects", String(b.attendance.length)]];
  return header("Profile") + `<section class="card profile"><div class="avatar xl">${esc(initials(u.name))}</div>
    <dl>${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v ?? "—")}</dd></div>`).join("")}</dl>
    <button class="btn danger" data-action="logout">${icon("logout")} Sign out</button></section>
    ${S.b.live ? `<section class="card"><h3>Change password</h3>
      <form id="pw-form" class="pw-form"><label>New password<input name="pw1" type="password" autocomplete="new-password" minlength="8" required></label>
      <label>Repeat new password<input name="pw2" type="password" autocomplete="new-password" minlength="8" required></label>
      <div class="err" role="alert"></div><button class="btn primary" type="submit">Update password</button></form></section>
      <section class="card"><h3>Privacy</h3><p class="muted">You only ever see your own data. The database itself checks every request against your login, so other people's timetables and attendance can't be opened from your account.</p></section>`
    : `<section class="card"><h3>Privacy</h3><p class="muted">Your timetable and attendance are stored encrypted. They are unlocked in this browser with your password and never sent anywhere. To change your password, contact the Academic Office.</p></section>`}`;
}

// ------------------------------------------------------------------ teacher / admin views
function attentionRows(limit = 0) {
  const rows = [];
  for (const mod of S.b.attendance) for (const r of mod.students) {
    if (["MEETING", "AT RISK", "WARNING"].includes(r.stats.flag)) rows.push({ mod, r });
  }
  rows.sort((a, c) => FLAG_ORDER[a.r.stats.flag] - FLAG_ORDER[c.r.stats.flag] || c.r.stats.flagPct - a.r.stats.flagPct);
  return limit ? rows.slice(0, limit) : rows;
}

function staffHome() {
  const b = S.b, t = todayISO(), nm = nowMin();
  const isAdmin = b.role === "admin";
  const source = isAdmin ? S.idx.sessions : S.idx.mine;
  const todays = source.filter((s) => s.d === t);
  const next = todays.length ? null : source.find((s) => s.d > t);
  const list = todays.length ? todays : next ? source.filter((s) => s.d === next.d) : [];
  const att = attentionRows();
  const counts = { MEETING: 0, "AT RISK": 0, WARNING: 0 };
  const uniq = new Map();
  for (const { r } of att) { const prev = uniq.get(r.key); if (!prev || FLAG_ORDER[r.stats.flag] < FLAG_ORDER[prev]) uniq.set(r.key, r.stats.flag); }
  for (const f of uniq.values()) counts[f]++;
  const activeStudents = [...S.idx.students.values()].filter((s) => s.status === "Active").length;
  const hello = new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 18 ? "Good afternoon" : "Good evening";
  const wi = weekInfo(mondayOf(t), "Semester");
  return header(`${hello}${isAdmin ? "" : ", " + esc(b.user.name.split(" ")[0])}`, `${esc(fmtDate(t, { weekday: true, year: true }))}${wi.label ? ", " + esc(wi.label) : ""}`) + (isAdmin ? "" : nextTicket(source)) + (S.live ? staffChangesCard() : changesCard(S.idx.sessions)) + `
  <div class="kpis">
    <a class="kpi" href="#/groups"><small>Groups</small><strong>${Object.keys(b.timetable.groups).length}</strong></a>
    <a class="kpi" href="#/groups"><small>Students</small><strong>${activeStudents}</strong></a>
    <a class="kpi" href="#/attendance"><small>${isAdmin ? "Subject registers" : "Subjects you record"}</small><strong>${b.attendance.length}</strong></a>
    <a class="kpi alert" href="#/attendance?flag=any"><small>Students needing attention</small><strong>${uniq.size}</strong>
      <span>${counts.MEETING ? `<em class="flag-meeting">${counts.MEETING} meeting</em>` : ""}${counts["AT RISK"] ? `<em class="flag-at-risk">${counts["AT RISK"]} at risk</em>` : ""}${counts.WARNING ? `<em class="flag-warning">${counts.WARNING} warning</em>` : ""}</span></a>
  </div>
  <div class="grid-2">
    <section class="card"><div class="card-h"><h3>${todays.length ? (isAdmin ? "Today across PTU" : "Your lessons today") : next ? `Next lessons · ${esc(fmtDate(next.d, { weekday: true }))}` : "Lessons"}</h3><a class="link" href="#/timetable">Timetable</a></div>
      <div class="${isAdmin ? "scroll-list" : ""}">${list.map((s) => lessonCard(s, { showGroup: true, now: s.d === t && nm >= s.s && nm < s.e })).join("") || `<div class="empty">${icon("calendar")}<p>No upcoming lessons.</p></div>`}</div>
    </section>
    <section class="card"><div class="card-h"><h3>Students to follow up</h3><a class="link" href="#/attendance">All subjects</a></div>
      ${att.length ? `<ul class="att-list">${att.slice(0, 12).map(({ mod, r }) => `<li><a href="#/student/${encodeURIComponent(r.key)}">
        <div class="avatar sm">${esc(initials(studentName(r)))}</div><div class="grow"><strong>${esc(studentName(r))}</strong><small>${esc(mod.group)} · ${esc(mod.name)}</small></div>
        <div class="r"><span class="muted">${pct(r.stats.flagPct)} absent</span>${flagChip(r.stats.flag)}</div></a></li>`).join("")}</ul>
        ${att.length > 12 ? `<a class="link more" href="#/attendance?flag=any">See all ${att.length}</a>` : ""}` : `<div class="empty">${icon("check")}<p>No students are flagged. Great!</p></div>`}
    </section>
  </div>`;
}

function staffTimetable(args) {
  const b = S.b;
  if (b.role === "admin" && !args[0]) {
    const gid = S.prefs.adminGroup && b.timetable.groups[S.prefs.adminGroup] ? S.prefs.adminGroup : Object.keys(b.timetable.groups)[0];
    return groupTimetable(gid, { picker: true });
  }
  if (args[0] === "group") return groupTimetable(args[1], { back: `#/groups/${encodeURIComponent(args[1])}` });
  return weekView(S.idx.mine, { title: "My week", showGroup: true, calKey: "Semester" });
}

function groupTimetable(gid, { picker = false, back = "" } = {}) {
  const g = S.b.timetable.groups[gid];
  if (!g) return notFound();
  const sessions = S.idx.sessions.filter((s) => s.gid === gid);
  const right = picker ? `<select class="group-select" data-action="admin-group" aria-label="Choose group">${Object.values(S.b.timetable.groups)
    .sort((a, c) => a.short.localeCompare(c.short) || a.name.localeCompare(c.name))
    .map((x) => `<option value="${esc(x.id)}" ${x.id === gid ? "selected" : ""}>${esc(x.short)} · ${esc(x.name)}${x.attGroup ? " (" + esc(x.attGroup) + ")" : ""}</option>`).join("")}</select>` : "";
  return weekView(sessions, { title: `${esc(g.short)} · ${esc(g.name)}`, sub: `${esc(g.programme)}${g.attGroup ? " · Group " + esc(g.attGroup) : ""}`, calKey: g.calendar, right, back });
}

function groupsList() {
  const b = S.b;
  const groups = Object.values(b.timetable.groups).sort((a, c) => (a.attGroup || "zz").localeCompare(c.attGroup || "zz") || a.short.localeCompare(c.short));
  return header(b.role === "admin" ? "Groups" : "My students", b.role === "admin" ? "All groups and their students" : "The groups you teach, and how their attendance is going") + `<div class="group-grid">${groups.map((g) => {
    const mods = S.idx.attByGroup[g.id] || [];
    const studs = new Set(); let flagged = new Set();
    for (const m of mods) for (const r of m.students) { if (r.status === "Active") studs.add(r.key); if (["MEETING", "AT RISK", "WARNING"].includes(r.stats.flag)) flagged.add(r.key); }
    const mine = S.idx.mine ? S.idx.mine.filter((s) => s.gid === g.id).length : null;
    return `<a class="card group-card" href="#/groups/${encodeURIComponent(g.id)}" style="--accent:${esc(g.color)}">
      <div class="gc-top"><span class="gc-code">${esc(g.attGroup || g.short)}</span>${flagged.size ? `<span class="chip flag-warning">${flagged.size} flagged</span>` : ""}</div>
      <h3>${esc(g.programme)}</h3><p class="muted">${esc(g.short)} · ${esc(g.name)}</p>
      <p class="gc-stats"><span><b>${studs.size}</b> students</span><span><b>${mods.length}</b> subjects</span>${mine != null ? `<span><b>${mine}</b> of your lessons</span>` : ""}</p></a>`;
  }).join("")}</div>`;
}

function groupDetail(gid) {
  const g = S.b.timetable.groups[gid];
  if (!g) return notFound();
  const mods = S.idx.attByGroup[gid] || [];
  const studs = new Map();
  for (const m of mods) for (const r of m.students) {
    if (!studs.has(r.key)) studs.set(r.key, { r, P: 0, rec: 0, worst: "OK", n: 0 });
    const x = studs.get(r.key); x.P += r.stats.P; x.rec += r.stats.rec; x.n++;
    if (FLAG_ORDER[r.stats.flag] < FLAG_ORDER[x.worst]) x.worst = r.stats.flag;
  }
  const list = [...studs.values()].sort((a, c) => (a.r.no || 0) - (c.r.no || 0));
  return header(`${esc(g.attGroup ? "Group " + g.attGroup : g.short + " · " + g.name)}`, `${esc(g.programme)} · ${esc(g.short)} ${esc(g.name)}`,
    `<a class="btn ghost" href="#/timetable/group/${encodeURIComponent(gid)}">${icon("calendar")} Group timetable</a>`, "#/groups") + `
  <section class="card"><div class="card-h"><h3>Students</h3><span class="muted">${plural(list.length, "student")}</span></div>
    ${list.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>No.</th><th>Student</th><th>Status</th><th class="num">Attended (recorded)</th><th>Worst flag</th></tr></thead><tbody>
    ${list.map(({ r, P, rec, worst }) => `<tr class="clickable" data-href="#/student/${encodeURIComponent(r.key)}"><td>${esc(r.no)}</td><td><a href="#/student/${encodeURIComponent(r.key)}">${esc(studentName(r))}</a><small class="muted block">${esc(r.middle || "")}</small></td><td>${esc(r.status)}</td><td class="num">${rec ? pct(P / rec) : "—"}</td><td>${flagChip(r.status !== "Active" ? "Inactive" : worst)}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">${icon("users")}<p>No attendance sheets for this group are assigned to you.</p></div>`}
  </section>
  <section class="card"><div class="card-h"><h3>Subjects</h3></div>${moduleCards(mods)}</section>`;
}

function moduleCards(mods) {
  if (!mods.length) return `<div class="empty">${icon("check")}<p>No subjects yet.</p></div>`;
  return `<div class="mod-grid">${mods.map((m) => {
    const act = m.students.filter((r) => r.status === "Active");
    const P = act.reduce((a, r) => a + r.stats.P, 0), rec = act.reduce((a, r) => a + r.stats.rec, 0);
    const fl = { MEETING: 0, "AT RISK": 0, WARNING: 0 };
    act.forEach((r) => { if (r.stats.flag in fl) fl[r.stats.flag]++; });
    const done = m.sessions.filter((s, i) => !s.status && act.some((r) => r.marks[i] !== ".")).length;
    return `<a class="card mod-card" href="#/attendance/${encodeURIComponent(m.sheet)}">
      <div class="card-h"><div><h3>${esc(m.name)}</h3><p class="muted">Group ${esc(m.group)}${m.code ? " · " + esc(m.code) : ""}</p></div><span class="gc-code">${esc(m.group)}</span></div>
      ${m.selfAdded ? `<p class="self-added">Added by you <button class="btn sm ghost" data-action="remove-module" data-sheet="${esc(m.sheet)}">Remove</button></p>` : ""}
      <div class="mc-row">${ring(rec ? P / rec : null, "attended", "sm")}<div class="mc-stats">
        <p><b>${act.length}</b> students · <b>${done}</b> of ${m.planned} lessons recorded</p>
        <p class="flags">${Object.entries(fl).map(([k, v]) => v ? `<span class="chip ${flagClass(k)}">${v} ${esc(k.toLowerCase())}</span>` : "").join("") || `<span class="chip flag-ok">All OK</span>`}</p>
      </div></div></a>`;
  }).join("")}</div>`;
}

function staffAttendance(query) {
  const b = S.b;
  if (query.get("flag")) {
    const rows = attentionRows();
    return header("Students needing attention", `${plural(rows.length, "subject record")} flagged`, "", "#/attendance") +
      `<section class="card"><div class="table-wrap"><table class="tbl"><thead><tr><th>Student</th><th>Group</th><th>Subject</th><th class="num">Absence</th><th class="num">Unauthorised</th><th>Flag</th></tr></thead><tbody>
      ${rows.map(({ mod, r }) => `<tr class="clickable" data-href="#/attendance/${encodeURIComponent(mod.sheet)}/${encodeURIComponent(r.key)}"><td><a href="#/attendance/${encodeURIComponent(mod.sheet)}/${encodeURIComponent(r.key)}">${esc(studentName(r))}</a></td><td>${esc(mod.group)}</td><td>${esc(mod.name)}</td><td class="num">${pct(r.stats.absPct, 1)}</td><td class="num">${pct(r.stats.uaPct, 1)}</td><td>${flagChip(r.stats.flag)}</td></tr>`).join("")}
      </tbody></table></div></section>${policyNote()}`;
  }
  const byGroup = {};
  for (const m of b.attendance) (byGroup[m.group] ||= []).push(m);
  const addBtn = b.role === "teacher" && S.live ? `<button class="btn primary" data-action="add-group">+ Add a group</button>` : "";
  return header("Registers", `${plural(b.attendance.length, "subject")} across ${plural(Object.keys(byGroup).length, "group")}`,
    `<div class="row-btns">${addBtn}<a class="btn ghost" href="#/attendance?flag=any">${icon("alert")} Flagged students</a></div>`) +
    (b.role === "teacher" && S.live ? `<p class="muted small hint">You see the groups you teach. Covering another class? Use <b>Add a group</b> to take its attendance too.</p>` : "") +
    Object.entries(byGroup).sort(([a], [c]) => a.localeCompare(c, undefined, { numeric: true })).map(([g, mods]) =>
      `<h2 class="section-title">Group ${esc(g)} <small>${esc(mods[0].programme || "")}</small></h2>${moduleCards(mods)}`).join("") + policyNote();
}

function needMarks(mods) {
  const missing = mods.filter((m) => m && !m.marksLoaded);
  if (!missing.length) return null;
  Promise.all(missing.map((m) => loadModuleMarks(m, S.b.settings))).then(render).catch((e) => toast(`Couldn't load attendance: ${e.message}`, true));
  return `<div class="boot inline"><div class="spinner"></div><span>Loading attendance…</span></div>`;
}

function staffModule(sheet) {
  const m = S.b.attendance.find((x) => x.sheet === sheet);
  if (!m) return notFound();
  const wait = needMarks([m]); if (wait) return wait;
  const f = S.prefs.modFilter || "all";
  const view = S.prefs.modView || "table";
  const counts = {};
  m.students.forEach((r) => { counts[r.stats.flag] = (counts[r.stats.flag] || 0) + 1; });
  const chips = ["all", "MEETING", "AT RISK", "WARNING", "OK", "No data", "Inactive"].filter((k) => k === "all" || counts[k])
    .map((k) => `<button class="chip-btn ${f === k ? "active" : ""}" data-action="mod-filter" data-flag="${esc(k)}">${k === "all" ? "All" : esc(k)} <span>${k === "all" ? m.students.length : counts[k]}</span></button>`).join("");
  const rows = m.students.filter((r) => f === "all" || r.stats.flag === f);
  const table = `<div class="table-wrap"><table class="tbl sortable" id="mod-table"><thead><tr>
      <th data-sort="no" class="num">No.</th><th data-sort="name">Student</th><th data-sort="P" class="num">P</th><th data-sort="AA" class="num">AA</th><th data-sort="UA" class="num">UA</th>
      <th data-sort="rec" class="num">Attended (recorded)</th><th data-sort="abs" class="num">Absence (of planned hours)</th><th data-sort="flag">Flag</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="clickable" data-href="#/attendance/${encodeURIComponent(sheet)}/${encodeURIComponent(r.key)}" data-no="${r.no}" data-name="${esc(studentName(r))}" data-p="${r.stats.P}" data-aa="${r.stats.AA}" data-ua="${r.stats.UA}" data-rec="${r.stats.recPct ?? -1}" data-abs="${r.stats.flagPct}" data-flag="${FLAG_ORDER[r.stats.flag]}">
      <td class="num">${esc(r.no)}</td><td><a href="#/attendance/${encodeURIComponent(sheet)}/${encodeURIComponent(r.key)}">${esc(studentName(r))}</a>${r.status !== "Active" ? ` <span class="tag">${esc(r.status)}</span>` : ""}</td>
      <td class="num">${r.stats.P}</td><td class="num">${r.stats.AA}</td><td class="num">${r.stats.UA}</td><td class="num">${pct(r.stats.recPct)}</td>
      <td class="num"><span class="bar-cell"><span style="width:${Math.min(100, r.stats.flagPct / 0.6 * 100)}%" class="${flagClass(r.stats.flag)}"></span></span>${pct(r.stats.flagPct, 1)}</td><td>${flagChip(r.stats.flag)}</td></tr>`).join("")}
    </tbody></table></div>`;
  const heat = `<div class="heat-wrap"><table class="heat"><thead><tr><th></th>${m.sessions.map((s) => `<th title="${esc(`${s.tw || ""} ${s.day || ""} ${fmtDate(s.date)} ${s.time || ""}`)}">${esc(String(s.wk ?? ""))}</th>`).join("")}</tr></thead><tbody>
    ${rows.map((r) => `<tr><th><a href="#/attendance/${encodeURIComponent(sheet)}/${encodeURIComponent(r.key)}">${esc(r.no)}. ${esc(studentName(r))}</a></th>${m.sessions.map((s, i) => {
      const k = s.status ? "x" : r.marks[i] === "." ? "n" : r.marks[i];
      return `<td><i class="mk mk-${k}" title="${esc(`${studentName(r)} · ${fmtDate(s.date, { weekday: true })} ${s.time || ""} · ${s.status || MARK[r.marks[i]]}`)}"></i></td>`;
    }).join("")}</tr>`).join("")}</tbody></table></div>
    <div class="legend"><span><i class="mk mk-P"></i>Present</span><span><i class="mk mk-A"></i>Authorised</span><span><i class="mk mk-U"></i>Unauthorised</span><span><i class="mk mk-n"></i>Not recorded</span><span><i class="mk mk-x"></i>Cancelled</span></div>`;
  return header(esc(m.name), `Group ${esc(m.group)}${m.code ? " · " + esc(m.code) : ""} · ${m.planned} planned hours${m.leader ? " · Leader: " + esc(m.leader) : ""}`,
    `${m.editable && S.b.live ? `<a class="btn primary" href="#/attendance/${encodeURIComponent(sheet)}/take">${icon("check")} Take attendance</a>` : ""}<a class="btn ghost" href="#/timetable/group/${encodeURIComponent(m.timetableGroup)}">${icon("calendar")} Timetable</a>`, "#/attendance") + `
  <section class="card"><div class="toolbar"><div class="chips">${chips}</div>
    <div class="seg"><button class="${view === "table" ? "active" : ""}" data-action="mod-view" data-view="table">${icon("list")} Table</button><button class="${view === "grid" ? "active" : ""}" data-action="mod-view" data-view="grid">${icon("grid")} Register</button></div></div>
    ${rows.length ? (view === "grid" ? heat : table) : `<div class="empty"><p>No students match this filter.</p></div>`}
    <p class="muted small">Teaching staff: ${esc((m.teachers || []).join(", ") || "—")}</p>
  </section>${policyNote()}`;
}

function staffStudentModule(sheet, key) {
  const m = S.b.attendance.find((x) => x.sheet === sheet);
  const wait = needMarks([m]); if (wait) return wait;
  const r = m?.students.find((x) => x.key === key);
  if (!r) return notFound();
  const st = r.stats;
  return header(esc(studentName(r)), `${esc(m.name)} · Group ${esc(m.group)} · No. ${esc(r.no)}${r.middle ? " · " + esc(r.middle) : ""}`, flagChip(st.flag), `#/attendance/${encodeURIComponent(sheet)}`) + `
  <section class="card"><div class="mc-row">${ring(st.recPct, "of recorded")}<div class="mc-stats">${statTiles(st)}
    <p class="muted">Absence ${pct(st.absPct, 1)} · unauthorised ${pct(st.uaPct, 1)} of planned hours</p>${absenceBar(st)}
    <p class="action">${esc(S.b.settings.actions[st.flag] || "")}</p><a class="link" href="#/student/${encodeURIComponent(key)}">All subjects for this student →</a></div></div>${marksStrip(m, r.marks)}</section>
  <section class="card"><div class="card-h"><h3>Every lesson</h3></div>${sessionTable(m, r.marks)}</section>`;
}

function staffStudent(key) {
  const s = S.idx.students.get(key);
  if (!s) return notFound();
  const wait = needMarks(s.modules.map((x) => x.mod)); if (wait) return wait;
  const P = s.modules.reduce((a, x) => a + x.row.stats.P, 0), rec = s.modules.reduce((a, x) => a + x.row.stats.rec, 0);
  const gid = s.modules[0]?.mod.timetableGroup;
  return header(esc(studentName(s)), `Group ${esc(s.group)} · No. ${esc(s.no)}${s.middle ? " · " + esc(s.middle) : ""} · ${esc(s.status)}`,
    gid ? `<a class="btn ghost" href="#/timetable/group/${encodeURIComponent(gid)}">${icon("calendar")} Timetable</a>` : "", gid ? `#/groups/${encodeURIComponent(gid)}` : "#/groups") + `
  <section class="card"><div class="overview">${ring(rec ? P / rec : null, "attended")}<div><p class="big">${P} <small>of ${rec} recorded hours across ${plural(s.modules.length, "subject")}</small></p></div></div></section>
  <div class="mod-grid">${s.modules.map(({ mod, row }) => `<a class="card mod-card" href="#/attendance/${encodeURIComponent(mod.sheet)}/${encodeURIComponent(key)}">
    <div class="card-h"><div><h3>${esc(mod.name)}</h3><p class="muted">${esc(mod.code || "")}</p></div>${flagChip(row.stats.flag)}</div>
    <p><b>${row.stats.P}</b> present · <b>${row.stats.AA}</b> authorised · <b>${row.stats.UA}</b> unauthorised · ${pct(row.stats.recPct)} attended</p>${absenceBar(row.stats)}${marksStrip(mod, row.marks)}</a>`).join("")}</div>`;
}

function teachersList() {
  const ts = S.b.teachers || [];
  return header("Teachers", `${plural(ts.length, "teacher")}`) + `<section class="card"><div class="table-wrap"><table class="tbl"><thead><tr><th>Teacher</th><th>Groups</th><th class="num">Lessons</th><th class="num">Attendance modules</th></tr></thead><tbody>
    ${ts.map((t) => { const n = S.idx.sessions.filter((s) => s.l.some((x) => t.ids.includes(x))).length;
      return `<tr class="${t.ids.length ? "clickable" : ""}" ${t.ids.length ? `data-href="#/teachers/${encodeURIComponent(t.name)}"` : ""}><td>${t.ids.length ? `<a href="#/teachers/${encodeURIComponent(t.name)}">${esc(t.name)}</a>` : esc(t.name)}</td><td>${esc(t.groups.map((g) => S.b.timetable.groups[g]?.attGroup || S.idx.groupName(g)).join(", "))}</td><td class="num">${n}</td><td class="num">${t.sheets.length}</td></tr>`; }).join("")}
  </tbody></table></div></section>`;
}

function teacherTimetable(name) {
  const t = (S.b.teachers || []).find((x) => x.name === name);
  if (!t) return notFound();
  return weekView(S.idx.sessions.filter((s) => s.l.some((x) => t.ids.includes(x))), { title: esc(t.name), showGroup: true, back: "#/teachers" });
}

function notFound() {
  return header("Not found") + `<section class="card empty">${icon("alert")}<p>This page doesn't exist or you don't have access to it.</p><a class="btn" href="#/home">Go home</a></section>`;
}


// ------------------------------------------------------------------ take attendance (live mode)
function defaultSessionIdx(m) {
  const t = todayISO();
  const act = m.students.filter((r) => r.status === "Active");
  const incomplete = (i) => !m.sessions[i].status && act.some((r) => r.marks[i] === ".");
  const idxs = m.sessions.map((s, i) => i);
  const today = idxs.filter((i) => m.sessions[i].date === t);
  if (today.length) return today.find(incomplete) ?? today[0];
  const past = idxs.filter((i) => m.sessions[i].date && m.sessions[i].date <= t);
  return past.reverse().find(incomplete) ?? (past.length ? past[past.length - 1] : 0);
}

function sessionLabel(s) {
  return `${s.tw || (s.wk ? "Week " + s.wk : "")} · ${fmtDate(s.date, { weekday: true })} · ${s.time || ""}${s.type ? " · " + s.type : ""}`;
}

function takeAttendance(sheet, idxArg) {
  const m = S.b.attendance.find((x) => x.sheet === sheet);
  if (!m || !S.b.live) return notFound();
  if (!m.editable) return header("Take attendance", "", "", `#/attendance/${encodeURIComponent(sheet)}`) + `<section class="card empty">${icon("lock")}<p>You can view this subject but not record attendance for it.</p></section>`;
  const wait = needMarks([m]); if (wait) return wait;
  let idx = idxArg != null && idxArg !== "" ? Number(idxArg) : defaultSessionIdx(m);
  if (!(idx >= 0 && idx < m.sessions.length)) idx = 0;
  const se = m.sessions[idx];
  const base = `#/attendance/${encodeURIComponent(sheet)}/take/`;
  const rows = m.students;
  const counts = { P: 0, A: 0, U: 0, ".": 0 };
  rows.filter((r) => r.status === "Active").forEach((r) => counts[r.marks[idx]]++);
  const opts = m.sessions.map((s, i) => `<option value="${i}" ${i === idx ? "selected" : ""}>${esc(sessionLabel(s))}${s.status ? " · " + esc(s.status) : ""}</option>`).join("");
  const disabled = !!se.status;
  return header("Take attendance", `${esc(m.name)} · Group ${esc(m.group)}`, `<a class="btn ghost" href="#/attendance/${encodeURIComponent(sheet)}">Done</a>`, `#/attendance/${encodeURIComponent(sheet)}`) + `
  <section class="card take">
    <div class="week-bar">
      <a class="icon-btn" href="${base}${Math.max(0, idx - 1)}" aria-label="Previous lesson">${icon("left")}</a>
      <select class="week-select" data-action="take-session" data-base="${esc(base)}" aria-label="Choose lesson">${opts}</select>
      <a class="icon-btn" href="${base}${Math.min(m.sessions.length - 1, idx + 1)}" aria-label="Next lesson">${icon("right")}</a>
    </div>
    <div class="take-meta">
      <label>Lesson status
        <select data-action="take-status" data-sheet="${esc(sheet)}" data-idx="${idx}">
          ${["", "Cancelled", "Public holiday", "Rescheduled"].map((v) => `<option value="${v}" ${v === (se.status || "") ? "selected" : ""}>${v || "Took place"}</option>`).join("")}
        </select></label>
      <div class="take-counts"><span class="chip mk-P">${counts.P} present</span><span class="chip mk-A">${counts.A} authorised</span><span class="chip mk-U">${counts.U} unauthorised</span><span class="chip flag-none">${counts["."]} not marked</span></div>
    </div>
    ${disabled ? `<div class="notice">${icon("alert")}<span>This lesson is marked “${esc(se.status)}”, so it doesn't count towards attendance.</span></div>` : `
    <div class="take-actions"><button class="btn sm" data-action="take-all" data-sheet="${esc(sheet)}" data-idx="${idx}">Mark everyone not yet marked as present</button></div>
    <ul class="take-list">${rows.map((r) => {
      const cur = r.marks[idx];
      const off = r.status !== "Active";
      return `<li class="${off ? "inactive" : ""}"><div class="avatar sm">${esc(initials(studentName(r)))}</div>
        <div class="grow"><strong>${esc(r.no)}. ${esc(studentName(r))}</strong><small>${off ? esc(r.status) : `${pct(r.stats.recPct)} attended · ${esc(r.stats.flag)}`}</small></div>
        <div class="mark-seg" role="group" aria-label="Attendance for ${esc(studentName(r))}">
          ${[["P", "P", "Present"], ["A", "AA", "Authorised absence"], ["U", "UA", "Unauthorised absence"]].map(([c, label, title]) =>
            `<button class="mk-btn mk-${c} ${cur === c ? "on" : ""}" ${off ? "disabled" : ""} title="${title}" aria-pressed="${cur === c}" data-action="mark" data-sheet="${esc(sheet)}" data-idx="${idx}" data-student="${esc(r.key)}" data-code="${c}">${label}</button>`).join("")}
        </div></li>`;
    }).join("")}</ul>`}
    <p class="muted small">Changes save automatically. Tap a selected mark again to clear it.</p>
  </section>`;
}

function toast(msg, bad = false) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg; el.hidden = false; el.className = "toast" + (bad ? " bad" : "");
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, bad ? 6000 : 2200);
}

async function applyMarks(sheet, idx, changes, status) {
  const m = S.b.attendance.find((x) => x.sheet === sheet);
  const se = m.sessions[idx];
  S.saving++;
  try {
    await saveSession(m, idx, changes, status === undefined ? se.status : status, S.b.settings);
    S.idx = buildIndex(S.b);
    render();
    toast("Saved");
  } catch (e) {
    render();
    toast(`Not saved: ${e.message || e}`, true);
  } finally { S.saving--; }
}

// ------------------------------------------------------------------ teacher: add another group's register
let ADDED = false;
async function reloadLive() { S.b = await loadLive(); S.idx = buildIndex(S.b); render(); }
async function openAddGroup() {
  let d = document.getElementById("tdlg");
  if (!d) {
    d = document.createElement("dialog"); d.id = "tdlg"; d.className = "dlg"; document.body.appendChild(d);
    d.addEventListener("click", (e) => {
      const a = e.target.closest("[data-action]"); if (!a) return;
      if (a.dataset.action === "close-dlg") d.close();
      if (a.dataset.action === "join-module") {
        a.disabled = true; a.textContent = "Adding…";
        teacherAddModule(a.dataset.sheet).then(() => { a.textContent = "Added ✓"; a.classList.add("done"); ADDED = true; })
          .catch((x) => { a.disabled = false; a.textContent = "Add"; toast(x.message, true); });
      }
    });
    d.addEventListener("close", () => { if (ADDED) { ADDED = false; reloadLive().then(() => toast("Group added")); } });
    d.addEventListener("input", (e) => {
      if (e.target.name !== "q") return;
      const v = e.target.value.toLowerCase();
      d.querySelectorAll("[data-find]").forEach((el) => { el.hidden = v && !el.dataset.find.includes(v); });
    });
  }
  d.innerHTML = `<div class="form"><h3>Add a group</h3><p class="muted">Pick the subject you are teaching. You'll see its students and can take attendance straight away.</p><div class="spinner"></div></div>`;
  d.showModal();
  try {
    const rows = (await teacherAllModules()).filter((r) => !r.mine);
    const by = {};
    for (const r of rows) (by[r.group_code] ||= []).push(r);
    d.innerHTML = `<div class="form"><h3>Add a group</h3><p class="muted">Pick the subject you are teaching. You'll see its students and can take attendance straight away.</p>
      <input name="q" type="search" placeholder="Search group or subject" aria-label="Search group or subject" autocomplete="off">
      <div class="pick-list">${Object.entries(by).sort(([a], [c]) => a.localeCompare(c, undefined, { numeric: true })).map(([g, ms]) =>
        `<section data-find="${esc((g + " " + (ms[0].group_name || "") + " " + ms.map((m) => m.name).join(" ")).toLowerCase())}"><h4>Group ${esc(g)} <small class="muted">${esc(ms[0].programme || "")}</small></h4>
        ${ms.map((m) => `<div class="pick-row" data-find="${esc((g + " " + m.name).toLowerCase())}"><span>${esc(m.name)}</span><button class="btn sm" data-action="join-module" data-sheet="${esc(m.id)}">Add</button></div>`).join("")}</section>`).join("") || `<p class="muted">You already have every group.</p>`}</div>
      <div class="row-btns end"><button class="btn primary" data-action="close-dlg">Done</button></div></div>`;
    d.querySelector("input")?.focus();
  } catch (x) { d.close(); toast(x.message, true); }
}

// ------------------------------------------------------------------ render
function render() {
  if (!S.b) return renderLogin();
  const [path, qs] = location.hash.replace(/^#/, "").split("?");
  const query = new URLSearchParams(qs || "");
  const parts = path.replace(/^\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const page = parts[0] || "home", args = parts.slice(1);
  const role = S.b.role;
  let html, active = page;
  if (role === "student") {
    if (page === "home") html = studentHome();
    else if (page === "timetable") html = weekView(S.idx.sessions, { title: "My week", calKey: calendarKeyFor([S.b.user.timetableGroup]) });
    else if (page === "attendance") html = args[0] ? studentModule(args[0]) : studentAttendance();
    else if (page === "profile") html = profile();
    else html = notFound();
  } else {
    if (page === "home") html = staffHome();
    else if (page === "timetable") { html = staffTimetable(args); if (args[0] === "group") active = "groups"; }
    else if (page === "groups") html = args[0] ? groupDetail(args[0]) : groupsList();
    else if (page === "attendance") html = args[1] === "take" ? takeAttendance(args[0], args[2]) : args[1] ? staffStudentModule(args[0], args[1]) : args[0] ? staffModule(args[0]) : staffAttendance(query);
    else if (page === "student") { html = staffStudent(args[0]); active = "groups"; }
    else if (page === "admin" && role === "admin" && S.live) html = adminView(args, ADMIN_CTX);
    else if (page === "teachers" && role === "admin") html = args[0] ? teacherTimetable(args[0]) : teachersList();
    else if (page === "profile") html = profile();
    else html = notFound();
  }
  app.innerHTML = shell(html, active);
  const h1 = app.querySelector(".page-head h1");
  document.title = `${h1 ? h1.textContent : "PTU Portal"} · PTU Portal`;
}

const ADMIN_CTX = {
  S, header, notFound, toast, heroHtml,
  render: () => render(),
  reload: async () => { invalidateAdmin(); S.b = await loadLive(); S.idx = buildIndex(S.b); render(); },
};
bindAdmin(app);

function start(bundle) {
  S.b = bundle;
  S.idx = buildIndex(bundle);
  S.week = null;
  if (!location.hash || location.hash === "#") location.hash = "#/home"; else render();
}

// ------------------------------------------------------------------ events
app.addEventListener("click", (e) => {
  const a = e.target.closest("[data-action]");
  if (a) {
    const act = a.dataset.action;
    if (act === "logout") return logout();
    if (act === "toggle-pw") { const i = a.previousElementSibling; i.type = i.type === "password" ? "text" : "password"; a.textContent = i.type === "password" ? "Show" : "Hide"; return; }
    if (act === "week") { S.week = addDays(S.week, Number(a.dataset.delta)); S.day = 0; return render(); }
    if (act === "week-today") { const t = todayISO(); S.week = mondayOf(t); S.day = Math.min(dow(t), 5); return render(); }
    if (act === "day") { S.day = Number(a.dataset.day); return render(); }
    if (act === "mod-filter") { S.prefs.modFilter = a.dataset.flag; savePrefs(); return render(); }
    if (act === "lesson") { e.preventDefault(); return openLesson(Number(a.dataset.k)); }
    if (act === "take-new") {
      e.preventDefault(); a.disabled = true; a.textContent = "Opening…";
      const s = S.idx.sessions[Number(a.dataset.k)];
      document.getElementById("ldlg")?.close();
      return addSession(a.dataset.sheet, s.d, `${fmtMin(s.s)} - ${fmtMin(s.e)}`, s.t)
        .then(reloadLive).then(() => {
          const m = S.b.attendance.find((x) => x.sheet === a.dataset.sheet);
          const i = m.sessions.findIndex((x) => x.date === s.d && (x.time || "").replace(/\s/g, "").startsWith(fmtMin(s.s)));
          location.hash = `#/attendance/${encodeURIComponent(m.sheet)}/take/${i}`;
        }).catch((x) => { toast(x.message, true); a.disabled = false; });
    }
    if (act === "add-group") { e.preventDefault(); return openAddGroup(); }
    if (act === "remove-module") {
      e.preventDefault();
      if (a.dataset.confirm !== "1") { a.dataset.confirm = "1"; a.textContent = "Tap again to remove"; return; }
      return teacherRemoveModule(a.dataset.sheet).then(reloadLive).then(() => toast("Removed")).catch((x) => toast(x.message, true));
    }
    if (act === "att-view") { S.prefs.attView = a.dataset.view; savePrefs(); return render(); }
    if (act === "lesson-filter") { S.prefs.lessonFilter = a.dataset.f; savePrefs(); return render(); }
    if (act === "mod-view") { S.prefs.modView = a.dataset.view; savePrefs(); return render(); }
    if (act === "mark") {
      const m = S.b.attendance.find((x) => x.sheet === a.dataset.sheet), idx = Number(a.dataset.idx);
      const row = m.students.find((r) => r.key === a.dataset.student);
      const next = row.marks[idx] === a.dataset.code ? null : CHAR_TO_CODE[a.dataset.code];
      a.closest(".mark-seg").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === a && !!next));
      return applyMarks(m.sheet, idx, [{ studentId: row.key, code: next }]);
    }
    if (act === "take-all") {
      const m = S.b.attendance.find((x) => x.sheet === a.dataset.sheet), idx = Number(a.dataset.idx);
      const changes = m.students.filter((r) => r.status === "Active" && r.marks[idx] === ".").map((r) => ({ studentId: r.key, code: "P" }));
      if (!changes.length) return toast("Everyone already has a mark");
      a.disabled = true;
      return applyMarks(m.sheet, idx, changes);
    }
  }
  const th = e.target.closest("th[data-sort]");
  if (th) return sortTable(th);
  const tr = e.target.closest("tr[data-href]");
  if (tr && !e.target.closest("a")) location.hash = tr.dataset.href;
});

app.addEventListener("submit", async (e) => {
  if (e.target.id !== "pw-form") return;
  e.preventDefault();
  const f = e.target, err = f.querySelector(".err");
  if (f.pw1.value.length < 8) { err.textContent = "Use at least 8 characters."; return; }
  if (f.pw1.value !== f.pw2.value) { err.textContent = "The two passwords don't match."; return; }
  try { await changePassword(f.pw1.value); f.reset(); err.textContent = ""; toast("Password updated"); }
  catch (x) { err.textContent = x.message || "Couldn't update the password."; }
});

app.addEventListener("change", (e) => {
  const el = e.target;
  if (el.dataset.action === "week-pick") { S.week = el.value; S.day = 0; render(); }
  if (el.dataset.action === "admin-group") { S.prefs.adminGroup = el.value; savePrefs(); render(); }
  if (el.dataset.action === "take-session") location.hash = el.dataset.base + el.value;
  if (el.dataset.action === "take-status") applyMarks(el.dataset.sheet, Number(el.dataset.idx), [], el.value || null);
});

function sortTable(th) {
  const table = th.closest("table"), tbody = table.tBodies[0];
  const key = th.dataset.sort, dir = th.dataset.dir === "asc" ? "desc" : "asc";
  table.querySelectorAll("th").forEach((x) => delete x.dataset.dir);
  th.dataset.dir = dir;
  const val = (tr) => key === "name" ? tr.dataset.name : Number(tr.dataset[key === "P" ? "p" : key.toLowerCase()]);
  [...tbody.rows].sort((a, b) => { const x = val(a), y = val(b); const c = typeof x === "string" ? x.localeCompare(y) : x - y; return dir === "asc" ? c : -c; })
    .forEach((r) => tbody.appendChild(r));
}

let lastHash = location.hash;
window.addEventListener("hashchange", () => {
  const prevPage = lastHash.split("/")[1], nextPage = location.hash.split("/")[1];
  lastHash = location.hash;
  if (prevPage !== nextPage) S.week = null;
  render();
  document.getElementById("main")?.scrollTo?.(0, 0);
  window.scrollTo(0, 0);
});

// ------------------------------------------------------------------ boot
(async function boot() {
  try {
    S.meta = await (await fetch("data/meta.json", { cache: "no-cache" })).json();
  } catch {
    app.innerHTML = `<div class="boot"><p>The portal data hasn't been published yet. Ask the administrator to run the data build.</p></div>`;
    return;
  }
  if (!S.meta.supabase?.url && (!window.crypto?.subtle || !window.DecompressionStream)) {
    app.innerHTML = `<div class="boot"><p>Please open PTU Portal in an up-to-date browser (Chrome, Edge, Safari or Firefox) over https.</p></div>`;
    return;
  }
  if (!S.meta.supabase?.url && !S.meta.pepper) {
    app.innerHTML = `<div class="boot"><div class="brand big-dark">${logo()}<strong>PTU Portal</strong></div><p>The portal is almost ready: the administrator still needs to connect the database (see the README, "Setting up").</p></div>`;
    return;
  }
  if (S.meta.supabase?.url) {
    S.live = true;
    initLive(S.meta);
    S.site = await Promise.race([getSiteContent(), new Promise((r) => setTimeout(() => r(siteContent(null)), 2500))]);
    if (await liveHasSession()) {
      try { return start(await loadLive()); } catch { await liveLogout(); }
    }
    return renderLogin();
  }
  const b = await restore();
  if (b) start(b); else renderLogin();
})();
