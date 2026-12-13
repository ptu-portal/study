// Admin panel: see and control everything. Every change goes straight to the database as the
// signed-in administrator (row-level security allows admins everything, nobody else).
import { parseAttendanceWorkbook, parseTimetableWorkbook, parseTimetableJson, buildDataset, newPassword, sheetRows } from "./importers.js";
import { planImport, applyPlan } from "./sync.js";
import { getClient, getSiteContent, setSiteContent, siteContent, SITE_ICONS, BLOCK_TYPES } from "./live.js";

let A = null;          // cached admin data
let loading = null;
let loadError = null;
let pendingPlan = null; // import preview waiting for "Apply"
let lastResult = null;
let C = null;           // context from app.js (helpers, render, toast, reload)

// Admin areas, grouped the way the work is done: people, classes, data
const SECTIONS = [
  ["", "Overview", []],
  ["timetable", "Timetable", []],
  ["students", "People", [["students", "Students"], ["teachers", "Teachers"], ["logins", "Logins"], ["ids", "Student IDs"]]],
  ["groups", "Classes", [["groups", "Groups"], ["modules", "Subjects"]]],
  ["sync", "Excel & data", [["sync", "Excel & OneDrive"], ["activity", "Activity"]]],
  ["settings", "Settings", [["settings", "Settings"], ["mail", "E-mail alerts"], ["content", "Sign-in page"]]],
];
function adminNav(tab) {
  const sec = SECTIONS.find(([k, , kids]) => k === tab || kids.some(([c]) => c === tab)) || SECTIONS[0];
  const link = (k, l, on) => `<a href="#/admin${k ? "/" + k : ""}" class="${on ? "active" : ""}" ${on ? 'aria-current="page"' : ""}>${l}</a>`;
  return `<nav class="admin-tabs" aria-label="Admin areas">${SECTIONS.map(([k, l]) => link(k, l, sec[0] === k)).join("")}</nav>` +
    (sec[2].length ? `<nav class="admin-sub" aria-label="${esc(sec[1])}">${sec[2].map(([k, l]) => link(k, l, k === tab)).join("")}</nav>` : "");
}

async function all(table, select = "*", build = (q) => q) {
  const sb = getClient(); const out = [];
  for (let f = 0; ; f += 1000) {
    const { data, error } = await build(sb.from(table).select(select)).range(f, f + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data); if (data.length < 1000) return out;
  }
}

export function invalidateAdmin() { A = null; }

async function loadAdmin() {
  const sb = getClient();
  const [groups, students, teachers, modules, moduleTeachers, groupTeachers, profiles, settings, ttModules, syncLog, secrets, contacts] = await Promise.all([
    all("groups"), all("students"), all("teachers"), all("modules"), all("module_teachers"), all("group_teachers"), all("profiles"),
    sb.from("settings").select("*").eq("id", 1).single().then((r) => r.data), all("tt_modules"),
    sb.from("sync_log").select("*").order("at", { ascending: false }).limit(40).then((r) => r.data || []),
    all("secrets", "key,value,updated_at"), all("contacts").catch(() => []),
  ]);
  const sec = Object.fromEntries(secrets.map((s) => [s.key, s.value]));
  A = { groups, students, teachers, modules, moduleTeachers, groupTeachers, profiles, settings, ttModules, syncLog, sec, contacts };
}

function need() {
  if (A) return null;
  if (loadError) return `<section class="card state-error" role="alert"><h3>The admin data didn't load</h3><p>${esc(loadError)}</p><p class="muted">Check your internet connection, then try again. Nothing you entered was lost.</p><button class="btn primary" data-admin="retry-load">Try again</button></section>`;
  if (!loading) loading = loadAdmin().then(() => { loading = null; loadError = null; C.render(); }).catch((e) => { loading = null; loadError = e.message; C.render(); });
  return `<div class="boot inline" role="status"><div class="spinner"></div><span>Loading admin data…</span></div>`;
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const opt = (v, label, sel) => `<option value="${esc(v)}" ${sel ? "selected" : ""}>${esc(label)}</option>`;
const ago = (t) => { if (!t) return "never"; const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

// ------------------------------------------------------------------ entry
export function adminView(args, ctx) {
  C = ctx;
  const tab = args[0] || "";
  if (tab !== "content") SC = null;
  if (tab !== "ids") IDS = null;
  if (tab !== "mail") MAIL = null;
  const nav = adminNav(tab);
  const wait = need(); if (wait) return C.header("Admin panel") + nav + wait;
  const body = { "": overview, sync: syncPage, timetable: timetablePage, groups: groupsPage, students: studentsPage, teachers: teachersPage, modules: modulesPage, logins: loginsPage,
    settings: settingsPage, content: contentPage, mail: mailPage, ids: idsPage, activity: activityPage }[tab];
  return body ? body(args.slice(1)) .replace("<!--NAV-->", nav) : C.notFound();
}

const page = (title, sub, right, body) => C.header(title, sub, right) + "<!--NAV-->" + body;

// ------------------------------------------------------------------ overview
function overview() {
  const st = A.sec.onedrive_state || {}, od = A.sec.onedrive || {};
  const pend = A.sec.pending_logins || [];
  const lastErr = A.syncLog.find((l) => l.kind === "onedrive" && l.summary?.error);
  const lastOk = A.syncLog.find((l) => l.kind === "onedrive" && !l.summary?.error);
  const active = A.students.filter((s) => s.status === "Active").length;
  return page("Admin panel", "See and control everything in the portal", "", `
  <div class="kpis">
    <a class="kpi" href="#/admin/students"><small>Students</small><strong>${A.students.length}</strong><span><em class="flag-ok">${active} active</em></span></a>
    <a class="kpi" href="#/admin/teachers"><small>Teachers</small><strong>${A.teachers.length}</strong></a>
    <a class="kpi" href="#/admin/modules"><small>Subject registers</small><strong>${A.modules.length}</strong></a>
    <a class="kpi" href="#/admin/logins"><small>Logins</small><strong>${A.profiles.length}</strong></a>
  </div>
  ${pend.length ? `<section class="card notice-card"><div class="card-h"><h3>${pend.length} new logins were created by the OneDrive sync</h3></div>
    <p class="muted">New students or teachers appeared in the Excel files. Download their usernames and passwords, give them out, then clear the list.</p>
    <div class="row-btns"><button class="btn primary" data-admin="dl-pending">Download new logins (.csv)</button><button class="btn ghost" data-admin="clear-pending">Clear list</button></div></section>` : ""}
  <div class="grid-2">
    <section class="card"><div class="card-h"><h3>OneDrive sync</h3><a class="link" href="#/admin/sync">Open</a></div>
      ${od.refreshToken ? `<p><span class="chip flag-ok">Connected</span> ${esc(od.account || "")}</p>
        <p class="muted">Last successful sync: <b>${esc(ago(lastOk?.at || st.lastRun))}</b>${lastErr && (!lastOk || lastErr.at > lastOk.at) ? `<br><span class="warn-text">Last attempt failed: ${esc(lastErr.summary.error)}</span>` : ""}</p>`
        : `<p><span class="chip flag-none">Not connected</span></p><p class="muted">You can still upload the Excel files by hand on the Excel &amp; OneDrive page. To sync automatically every 15 minutes, follow "OneDrive sync" in the README.</p>`}
    </section>
    <section class="card"><div class="card-h"><h3>Recent activity</h3><a class="link" href="#/admin/activity">All</a></div>
      <ul class="mini-list">${A.syncLog.slice(0, 6).map((l) => `<li><a href="#/admin/activity"><span>${esc(kindLabel(l.kind))}${l.summary?.error ? " · failed" : ""}</span><span class="r muted">${esc(ago(l.at))}</span></a></li>`).join("") || `<li class="muted">Nothing yet.</li>`}</ul>
    </section>
  </div>`);
}
const kindLabel = (k) => ({ "attendance-excel": "Attendance Excel uploaded", "timetable-xlsx": "Timetable (.xlsx) uploaded", "timetable-json": "Timetable JSON uploaded",
  onedrive: "OneDrive sync", "admin-edit": "Edited in admin panel", test: "Import" }[k] || k);

// ------------------------------------------------------------------ Excel & OneDrive
function syncPage() {
  const od = A.sec.onedrive || {}, st = A.sec.onedrive_state || {};
  const plan = pendingPlan;
  const W = { new: "new", changed: "changed", total: "in file", removed: "removed", keptManual: "kept (edited by hand)", notInExcel: "not in the file (kept)",
    add: "to add", change: "to change", clear: "to clear", websiteWins: "website kept (newer)" };
  const T = { groups: "Groups", lessons: "Timetable lessons", teachers: "Teachers", students: "Students", modules: "Modules", sessions: "Lessons in the register", marks: "Attendance marks", subjects: "Subjects", calendar: "Calendar" };
  const counts = plan ? Object.entries(plan.counts).map(([k, v]) => `<tr><th>${esc(T[k] || k)}</th><td>${Object.entries(v).map(([a, b]) => `<b>${b}</b> ${esc(W[a] || a)}`).join(" · ")}</td></tr>`).join("") : "";
  return page("Excel & OneDrive", "Keep the website and the Excel files in step", "", `
  <section class="card"><div class="card-h"><h3>Automatic two-way sync</h3>${od.refreshToken ? `<span class="chip flag-ok">Connected</span>` : `<span class="chip flag-none">Not connected</span>`}</div>
    ${od.refreshToken ? `<p>Connected to <b>${esc(od.account || "your Microsoft account")}</b>. Every 15 minutes, marks and cancelled lessons entered on the website are written into the Excel tracker, and changes made in Excel come back here. Last run: <b>${esc(ago(st.lastRun))}</b>.</p>`
      : `<p class="muted">Not connected yet. Follow the README section "OneDrive sync" (about 10 minutes, free). Until then, upload the files below whenever they change.</p>`}
    <details class="policy"><summary>How conflicts are handled</summary><ul>
      <li>A mark typed in Excel fills an empty cell on the website, and changes a mark that came from Excel.</li>
      <li>A mark entered on the website is written into Excel at the next sync. If the same cell was also changed in Excel in those 15 minutes, the website's mark wins.</li>
      <li>Clearing a cell in Excel removes the mark on the website, and clearing a mark on the website clears the Excel cell.</li></ul></details>
  </section>
  <section class="card"><div class="card-h"><h3>Upload files by hand</h3></div>
    <div class="upload-grid">
      <label class="drop" data-kind="attendance"><input type="file" accept=".xlsx" data-admin-file="attendance" hidden>
        <strong>Attendance tracker</strong><span>PTU_Attendance_Tracker….xlsx</span><em>Choose file</em></label>
      <label class="drop" data-kind="timetable"><input type="file" accept=".xlsx,.json" data-admin-file="timetable" hidden>
        <strong>Timetable</strong><span>Timetable export (.xlsx) or timetable builder file (.json)</span><em>Choose file</em></label>
    </div>
    <p class="muted small">The file is read in your browser. Nothing changes until you press Apply.</p>
    <div id="import-status">${plan ? `<h4>Preview: ${esc(plan.fileName)}</h4><table class="tbl"><tbody>${counts}</tbody></table>
      ${plan.ds.marks ? `<label class="inline-field">When a mark differs
        <select data-admin="marks-policy">${opt("merge", "Recommended: newest edit wins (website marks are kept and written to Excel)", plan.marksPolicy === "merge")}${opt("excel", "Excel always wins (overwrite website marks)", plan.marksPolicy === "excel")}${opt("keep", "Only add missing marks, change nothing", plan.marksPolicy === "keep")}</select></label>` : ""}
      ${plan.ds.lessons ? `<p class="muted small">The timetable is replaced by this file. Lessons you added or edited by hand in the admin panel are kept.</p>` : ""}
      <div class="row-btns"><button class="btn primary" data-admin="apply-import">Apply</button><button class="btn ghost" data-admin="cancel-import">Cancel</button></div>` : ""}
      ${lastResult ? `<div class="notice ok">${lastResult}</div>` : ""}</div>
  </section>
  <section class="card"><div class="card-h"><h3>Download from the website</h3></div>
    <div class="row-btns"><button class="btn" data-admin="export-attendance">Attendance register (.xlsx)</button><button class="btn" data-admin="export-students">Students (.csv)</button></div>
    <p class="muted small">The register has a summary sheet and one sheet per module with every lesson and P / AA / UA mark, as currently on the website.</p>
  </section>`);
}

async function handleFile(input) {
  const file = input.files[0]; if (!file) return;
  const kind = input.dataset.adminFile;
  const box = document.getElementById("import-status");
  box.innerHTML = `<div class="boot inline sm"><div class="spinner"></div><span>Reading ${esc(file.name)}…</span></div>`;
  try {
    const mapping = A.settings.mapping?.groups ? A.settings.mapping : await (await fetch("assets/default-mapping.json")).json();
    let timetable = null, attendance = null, source;
    if (/\.json$/i.test(file.name)) { timetable = parseTimetableJson(JSON.parse(await file.text())); source = "timetable-json"; }
    else {
      const wb = await readWorkbook(await file.arrayBuffer());
      if (wb.getWorksheet("__SOURCE_SCHEDULE")) { timetable = parseTimetableWorkbook(wb); source = "timetable-xlsx"; }
      else { attendance = parseAttendanceWorkbook(wb, mapping); source = "attendance-excel"; }
    }
    if (kind === "attendance" && !attendance) throw new Error("That file is a timetable, not the attendance tracker.");
    if (kind === "timetable" && !timetable) throw new Error("That file is the attendance tracker, not a timetable.");
    const ds = buildDataset({ timetable, attendance, mapping, existingTeachers: A.teachers });
    if (!timetable) { delete ds.groups; delete ds.tt_modules; delete ds.lessons; }
    if (!attendance) { delete ds.group_teachers; }
    if (!A.settings.mapping?.groups) await getClient().from("settings").update({ mapping }).eq("id", 1);
    pendingPlan = await planImport(getClient(), ds, { marksPolicy: "merge" });
    pendingPlan.fileName = file.name; pendingPlan.kind = source;
    lastResult = null;
  } catch (e) {
    pendingPlan = null; lastResult = null;
    C.toast(e.message, true);
  }
  input.value = "";
  C.render();
}

async function readWorkbook(buf) {
  await loadScript("assets/vendor/exceljs.min.js");
  const wb = new window.ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb;
}
const loadScript = (src) => new Promise((ok, bad) => {
  if (document.querySelector(`script[src="${src}"]`)) return window.ExcelJS ? ok() : document.querySelector(`script[src="${src}"]`).addEventListener("load", ok);
  const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => bad(new Error("Couldn't load the Excel reader")); document.head.appendChild(s);
});

async function applyImport(btn) {
  const plan = pendingPlan; if (!plan) return;
  btn.disabled = true;
  const box = document.getElementById("import-status");
  try {
    const res = await applyPlan(getClient(), plan, { kind: plan.kind, onProgress: (s) => { box.innerHTML = `<div class="boot inline sm"><div class="spinner"></div><span>Saving: ${esc(s)}…</span></div>`; } });
    pendingPlan = null;
    lastResult = `Done. ${res.newLogins.length ? `${res.newLogins.length} new logins were created; the file with their passwords has been downloaded.` : "No new logins were needed."}`;
    if (res.newLogins.length) downloadCsv(`ptu-new-logins-${Date.now()}.csv`, [["Role", "Username", "Password", "Name"], ...res.newLogins.map((l) => [l.role, l.username, l.password, l.name])]);
    A = null; await C.reload();
  } catch (e) { C.toast(`Import failed: ${e.message}`, true); btn.disabled = false; C.render(); }
}

function downloadCsv(name, rows) {
  const csv = "﻿" + rows.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function exportAttendance(btn) {
  btn.disabled = true; btn.textContent = "Preparing…";
  try {
    await loadScript("assets/vendor/exceljs.min.js");
    const b = C.S.b;
    const mods = b.attendance;
    const { loadModuleMarks } = await import("./live.js");
    for (const m of mods) await loadModuleMarks(m, b.settings);
    const wb = new window.ExcelJS.Workbook();
    wb.creator = "PTU Portal";
    const sum = wb.addWorksheet("Summary");
    sum.addRow(["Group", "Module sheet", "Module", "No.", "Student", "Status", "Present", "Auth. absence", "Unauth. absence", "Recorded", "Present % of module hours", "Absence % of module hours", "Flag"]);
    sum.getRow(1).font = { bold: true };
    for (const m of mods) for (const r of m.students) {
      const s = r.stats; sum.addRow([m.group, m.sheet, m.name, r.no, `${r.last || ""} ${r.first || ""} ${r.middle || ""}`.trim(), r.status, s.P, s.AA, s.UA, s.rec, s.presentPct, s.absPct, s.flag]);
    }
    sum.getColumn(11).numFmt = "0.0%"; sum.getColumn(12).numFmt = "0.0%"; sum.views = [{ state: "frozen", ySplit: 1 }];
    for (const m of mods) {
      const ws = wb.addWorksheet(m.sheet.slice(0, 31));
      ws.addRow([`${m.name}${m.code ? "  (" + m.code + ")" : ""}`]).font = { bold: true, size: 13 };
      ws.addRow(["Group", m.group, "Planned hours", m.planned, "Teaching staff", (m.teachers || []).join(", ")]);
      ws.addRow([]);
      const meta = [["Week", (s) => s.tw || s.wk], ["Date", (s) => s.date], ["Day", (s) => s.day], ["Time", (s) => s.time], ["Type", (s) => s.type], ["Status", (s) => s.status || ""]];
      for (const [label, f] of meta) ws.addRow(["", "", "", label, ...m.sessions.map(f)]).font = { color: { argb: "FF5D6B68" } };
      const head = ws.addRow(["No.", "Student", "Status", "Flag", ...m.sessions.map((_, i) => i + 1)]); head.font = { bold: true };
      for (const r of m.students) {
        const row = ws.addRow([r.no, `${r.last || ""} ${r.first || ""}`.trim(), r.status, r.stats.flag, ...r.marks.split("").map((c) => ({ P: "P", A: "AA", U: "UA" }[c] || ""))]);
        r.marks.split("").forEach((c, i) => { if (c === "U" || c === "A" || c === "P") row.getCell(5 + i).fill = { type: "pattern", pattern: "solid", fgColor: { argb: { P: "FFE3F5EA", A: "FFFFF3D6", U: "FFFDE4E1" }[c] } }; });
      }
      ws.getColumn(2).width = 30; ws.views = [{ state: "frozen", xSplit: 4, ySplit: 10 }];
    }
    const buf = await wb.xlsx.writeBuffer();
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    a.download = `PTU_attendance_from_website_${new Date().toISOString().slice(0, 10)}.xlsx`; a.click();
  } catch (e) { C.toast(`Export failed: ${e.message}`, true); }
  btn.disabled = false; btn.textContent = "Attendance register (.xlsx)";
}


// ------------------------------------------------------------------ timetable editor
const TT = new Map(); // "<group>|<monday>" -> lessons (loaded on demand)
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const toMin = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + (m || 0); };
const isoAdd = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monday = (iso) => { const d = new Date(iso + "T12:00:00Z"); return isoAdd(iso, -((d.getUTCDay() + 6) % 7)); };
const wd = (iso) => (new Date(iso + "T12:00:00Z").getUTCDay() + 6) % 7;
const ttKey = () => `${C.S.prefs.admTG}|${C.S.prefs.admTW}`;
function lecturerName(id) { const t = A.teachers.find((x) => (x.lecturer_ids || []).includes(id)); return t ? t.name : id; }
function teacherOfLecturer(ids) { return A.teachers.find((t) => (t.lecturer_ids || []).some((x) => (ids || []).includes(x)))?.id || ""; }

function timetablePage() {
  const P = C.S.prefs;
  const groups = [...A.groups].sort((a, b) => a.programme.localeCompare(b.programme) || a.name.localeCompare(b.name));
  if (!P.admTG || !groups.some((g) => g.id === P.admTG)) P.admTG = groups[0]?.id;
  if (!P.admTW) P.admTW = monday(new Date().toISOString().slice(0, 10));
  const key = ttKey();
  let list = TT.get(key);
  if (!list) {
    TT.set(key, null);
    const wk = P.admTW;
    getClient().from("lessons").select("*").eq("group_id", P.admTG).gte("date", wk).lte("date", isoAdd(wk, 6)).order("date").order("start_min")
      .then(({ data, error }) => { if (error) C.toast(error.message, true); TT.set(key, data || []); C.render(); });
  }
  const g = A.groups.find((x) => x.id === P.admTG);
  const mod = (id) => A.ttModules.find((m) => m.id === id);
  const byDay = {};
  for (const l of list || []) (byDay[wd(l.date)] ||= []).push(l);
  const body = list == null ? `<div class="boot inline sm"><div class="spinner"></div><span>Loading lessons…</span></div>`
    : Object.keys(byDay).length === 0 ? `<p class="muted">No lessons this week for this group.</p>`
    : Object.entries(byDay).map(([d, ls]) => `<h4 class="tt-day">${DAYS[d]} <small class="muted">${esc(ls[0].date)}</small></h4>
      <div class="table-wrap"><table class="tbl tt-edit"><colgroup><col style="width:120px"><col><col style="width:28%"><col style="width:110px"><col style="width:90px"></colgroup><tbody>${ls.map((l) => {
        const m = mod(l.module_id);
        return `<tr class="${l.hidden ? "is-hidden" : ""}"><td class="nowrap">${hm(l.start_min)}–${hm(l.end_min)}</td>
        <td><span class="swatch" style="background:${esc(m?.tint || "#eee")};border-color:${esc(m?.edge || "#ccc")}"></span><b>${esc(m?.name || l.module_id || "—")}</b>
          <small class="muted block">${esc(l.type || "")}${l.manual ? " · edited by hand" : ""}${l.hidden ? " · deleted" : ""}</small></td>
        <td>${esc((l.lecturer_ids || []).map(lecturerName).join(", "))}</td><td>${esc(l.room || "")}</td>
        <td class="row-btns">${l.hidden ? `<button class="btn sm" data-admin="restore-lesson" data-id="${esc(l.id)}">Restore</button>`
          : `<button class="btn sm" data-admin="edit-lesson" data-id="${esc(l.id)}">Edit</button>`}</td></tr>`;
      }).join("")}</tbody></table></div>`).join("");
  return page("Timetable", g ? `${g.programme} · ${g.name}` : "", `<button class="btn primary" data-admin="edit-lesson" data-id="">+ Add lesson</button>`, `
  <section class="card"><div class="toolbar">
    <select data-admin-pref="admTG" aria-label="Group">${groups.map((x) => opt(x.id, `${x.code ? x.code + " · " : ""}${x.short} ${x.name}`, x.id === P.admTG)).join("")}</select>
    <div class="row-btns"><button class="btn sm" data-admin="tt-week" data-delta="-7" aria-label="Previous week">‹</button>
      <input type="date" value="${esc(P.admTW)}" data-admin-pref="admTW" aria-label="Week starting">
      <button class="btn sm" data-admin="tt-week" data-delta="7" aria-label="Next week">›</button></div></div>
    <p class="muted small">Week of ${esc(P.admTW)}. Changes show on everyone's timetable straight away. A lesson you edit or delete here keeps your version even if a new timetable file is uploaded later.</p>
    ${body}</section>
  <section class="card"><div class="card-h"><h3>Subjects</h3><button class="btn sm" data-admin="edit-subject" data-id="">+ Add subject</button></div>
    <div class="chips">${[...A.ttModules].sort((a, b) => a.name.localeCompare(b.name)).map((m) => `<button class="chip subj" data-admin="edit-subject" data-id="${esc(m.id)}" style="background:${esc(m.tint || "#eee")};color:${esc(m.ink || "#222")};border-color:${esc(m.edge || "#ccc")}">${esc(m.name)}</button>`).join("")}</div></section>`);
}

function lessonForm(id) {
  const l = id ? (TT.get(ttKey()) || []).find((x) => x.id === id) : { date: C.S.prefs.admTW, start_min: 540, end_min: 620, type: "Lecture", lecturer_ids: [], week_type: "Teaching" };
  if (!l) return "";
  const subj = [...A.ttModules].sort((a, b) => a.name.localeCompare(b.name));
  const tid = teacherOfLecturer(l.lecturer_ids);
  return form(id ? "Edit lesson" : "Add lesson", "save-lesson", `
    <input type="hidden" name="id" value="${esc(id || "")}">
    <div class="f3"><label>Date<input type="date" name="date" required value="${esc(l.date)}"></label>
      <label>Starts<input type="time" name="start" required value="${hm(l.start_min)}"></label>
      <label>Ends<input type="time" name="end" required value="${hm(l.end_min)}"></label></div>
    <label>Subject<select name="module_id" required>${subj.map((m) => opt(m.id, m.name, m.id === l.module_id)).join("")}</select></label>
    <div class="f2"><label>Type<input name="type" list="ltypes" value="${esc(l.type || "")}"><datalist id="ltypes"><option>Lecture</option><option>Seminar</option><option>Lab</option><option>Tutorial</option><option>Exam</option></datalist></label>
      <label>Room<input name="room" value="${esc(l.room || "")}"></label></div>
    <label>Teacher<select name="teacher">${opt("", "— none —", !tid)}${[...A.teachers].sort((a, b) => a.name.localeCompare(b.name)).map((t) => opt(t.id, t.name, t.id === tid)).join("")}</select></label>
    ${id ? `<fieldset><legend>Apply the change to</legend>
      <label class="check"><input type="radio" name="scope" value="one" checked> Only this lesson</label>
      <label class="check"><input type="radio" name="scope" value="following"> This and every later week (same subject, weekday and time)</label>
      <label class="check"><input type="radio" name="scope" value="all"> Every week of the semester (same subject, weekday and time)</label></fieldset>`
      : `<label>Repeat every week until <small class="muted">(optional)</small><input type="date" name="until"></label>`}`,
    id ? `<button type="button" class="btn danger" data-admin="delete-lesson" data-id="${esc(id)}">Delete…</button>` : "");
}

function subjectForm(id) {
  const m = A.ttModules.find((x) => x.id === id) || { tint: "#E8F1FB", ink: "#1F3B57", edge: "#8DB3DA" };
  return form(id ? "Edit subject" : "Add subject", "save-subject", `
    <input type="hidden" name="id" value="${esc(id || "")}">
    <label>Name<input name="name" required value="${esc(m.name || "")}"></label>
    <div class="f2"><label>Short name<input name="short" value="${esc(m.short || "")}"></label><label>Code<input name="code" value="${esc(m.code || "")}"></label></div>
    <div class="f3"><label>Background<input type="color" name="tint" value="${esc(m.tint)}"></label><label>Text<input type="color" name="ink" value="${esc(m.ink)}"></label><label>Border<input type="color" name="edge" value="${esc(m.edge)}"></label></div>`);
}

// lessons of the same series: same group, subject, weekday and start time
async function seriesIds(l, scope) {
  if (scope === "one") return [l.id];
  let qy = getClient().from("lessons").select("id,date").eq("group_id", l.group_id).eq("module_id", l.module_id).eq("start_min", l.start_min).eq("hidden", false);
  if (scope === "following") qy = qy.gte("date", l.date);
  const { data, error } = await qy; if (error) throw error;
  return data.filter((x) => wd(x.date) === wd(l.date)).map((x) => x.id);
}

async function saveLesson(f, v) {
  const sb = getClient();
  const s = toMin(v.start), e = toMin(v.end);
  if (e <= s) throw new Error("The lesson must end after it starts.");
  const t = A.teachers.find((x) => x.id === v.teacher);
  const fields = { module_id: v.module_id, type: v.type || null, room: v.room || null, start_min: s, end_min: e, lecturer_ids: t ? [(t.lecturer_ids || [])[0] || t.id] : [], manual: true };
  if (v.id) {
    const l = (TT.get(ttKey()) || []).find((x) => x.id === v.id);
    const ids = await seriesIds(l, v.scope);
    const shift = (new Date(v.date) - new Date(l.date)) / 864e5;
    if (shift && v.scope === "one") fields.date = v.date;
    if (shift && v.scope !== "one") {
      const { data } = await sb.from("lessons").select("id,date").in("id", ids);
      for (const r of data) await q(sb.from("lessons").update({ ...fields, date: isoAdd(r.date, shift) }).eq("id", r.id));
    } else for (let i = 0; i < ids.length; i += 200) await q(sb.from("lessons").update(fields).in("id", ids.slice(i, i + 200)));
    await logEdit(`Edited ${ids.length} lesson${ids.length > 1 ? "s" : ""} of ${A.ttModules.find((m) => m.id === v.module_id)?.name || v.module_id}`);
  } else {
    const rows = [];
    for (let d = v.date; d <= (v.until || v.date); d = isoAdd(d, 7)) rows.push({ ...fields, group_id: C.S.prefs.admTG, date: d, week_type: "Teaching" });
    if (rows.length > 60) throw new Error("That repeats more than 60 times; pick an earlier end date.");
    await q(sb.from("lessons").insert(rows));
    await logEdit(`Added ${rows.length} lesson${rows.length > 1 ? "s" : ""}`);
  }
  TT.clear();
}

async function deleteLesson(b) {
  const l = (TT.get(ttKey()) || []).find((x) => x.id === b.dataset.id);
  openDialog(`<div class="form"><h3>Delete lesson</h3><p>${esc(A.ttModules.find((m) => m.id === l.module_id)?.name || "")}, ${esc(DAYS[wd(l.date)])} ${hm(l.start_min)}</p>
    <div class="col-btns"><button class="btn danger" data-admin="delete-lesson-go" data-id="${esc(l.id)}" data-scope="one">Delete only this lesson</button>
    <button class="btn danger" data-admin="delete-lesson-go" data-id="${esc(l.id)}" data-scope="following">Delete this and every later week</button>
    <button class="btn danger" data-admin="delete-lesson-go" data-id="${esc(l.id)}" data-scope="all">Delete it from every week</button>
    <button class="btn ghost" data-admin="close">Cancel</button></div></div>`);
}

// ------------------------------------------------------------------ selection (bulk actions)
const SEL = { students: new Set(), logins: new Set(), teachers: new Set() };
const selBox = (kind, id) => `<input type="checkbox" class="sel" aria-label="Select" data-sel="${kind}" value="${esc(id)}" ${SEL[kind].has(id) ? "checked" : ""}>`;
const selAll = (kind, ids) => `<input type="checkbox" class="sel" aria-label="Select all shown" data-sel-all="${kind}" data-ids="${esc(ids.join("\n"))}" ${ids.length && ids.every((i) => SEL[kind].has(i)) ? "checked" : ""}>`;
function bulkBar(kind, actions) {
  const n = SEL[kind].size;
  return `<div class="bulk-bar ${n ? "on" : ""}" role="region" aria-label="Actions for selected">
    <b>${n} selected</b>${actions.map(([act, label, cls]) => `<button class="btn sm ${cls || ""}" data-admin="${act}" ${n ? "" : "disabled"}>${label}</button>`).join("")}
    <button class="btn sm ghost" data-admin="sel-clear" data-kind="${kind}" ${n ? "" : "disabled"}>Clear selection</button></div>`;
}

// ------------------------------------------------------------------ groups
function groupsPage() {
  const count = (g) => A.students.filter((s) => s.group_id === g.id).length;
  const gs = [...A.groups].sort((a, b) => a.programme.localeCompare(b.programme) || a.name.localeCompare(b.name));
  return page("Groups", `${A.groups.length} groups`, `<button class="btn primary" data-admin="edit-group" data-id="">+ Add group</button>`, `
  <section class="card"><div class="table-wrap"><table class="tbl"><thead><tr><th>Attendance code</th><th>Group</th><th>Programme</th><th class="num">Students</th><th>Teachers</th><th></th></tr></thead><tbody>
  ${gs.map((g) => `<tr><td>${g.code ? `<b>${esc(g.code)}</b>` : `<span class="muted">none</span>`}</td><td><span class="swatch" style="background:${esc(g.color || "#ccc")};border-color:${esc(g.color || "#ccc")}"></span>${esc(g.short)} ${esc(g.name)}</td>
    <td>${esc(g.programme)}</td><td class="num">${count(g)}</td>
    <td><small>${esc(A.groupTeachers.filter((x) => x.group_id === g.id).map((x) => A.teachers.find((t) => t.id === x.teacher_id)?.name).filter(Boolean).join(", ")) || "—"}</small></td>
    <td class="row-btns"><button class="btn sm" data-admin="edit-group" data-id="${esc(g.id)}">Edit</button><a class="btn sm ghost" href="#/timetable/group/${encodeURIComponent(g.id)}">Timetable</a></td></tr>`).join("")}
  </tbody></table></div>
  <p class="muted small">The attendance code links a timetable group to its sheet in the Excel tracker (for example 308).</p></section>`);
}

function groupForm(id) {
  const g = A.groups.find((x) => x.id === id) || { calendar: "Semester", color: "#2F6F5E" };
  const n = A.students.filter((s) => s.group_id === id).length;
  return form(id ? "Edit group" : "Add group", "save-group", `
    <input type="hidden" name="id" value="${esc(id || "")}">
    <div class="f2"><label>Short name<input name="short" required value="${esc(g.short || "")}" placeholder="e.g. IPC"></label>
    <label>Group name<input name="name" required value="${esc(g.name || "")}" placeholder="e.g. Group 1"></label></div>
    <label>Programme<input name="programme" required value="${esc(g.programme || "")}" list="progs"><datalist id="progs">${[...new Set(A.groups.map((x) => x.programme))].map((p) => `<option>${esc(p)}</option>`).join("")}</datalist></label>
    <div class="f3"><label>Attendance code<input name="code" value="${esc(g.code || "")}" placeholder="e.g. 308"></label>
    <label>Calendar<select name="calendar">${[...new Set(["Semester", ...A.groups.map((x) => x.calendar)])].map((c) => opt(c, c, c === g.calendar)).join("")}</select></label>
    <label>Colour<input type="color" name="color" value="${esc(g.color || "#2F6F5E")}"></label></div>
    <fieldset><legend>Teachers who see this group</legend><div class="checks">${[...A.teachers].sort((a, b) => a.name.localeCompare(b.name)).map((t) => `<label><input type="checkbox" name="gt" value="${esc(t.id)}" ${A.groupTeachers.some((x) => x.group_id === id && x.teacher_id === t.id) ? "checked" : ""}> ${esc(t.name)}</label>`).join("")}</div></fieldset>`,
    id ? `<button type="button" class="btn danger" data-admin="delete-group" data-id="${esc(id)}" ${n ? `title="Move or delete its ${n} students first"` : ""}>Delete group</button>` : "");
}

// ------------------------------------------------------------------ students
function studentsPage() {
  const q = (C.S.prefs.admQ || "").toLowerCase(), g = C.S.prefs.admG || "";
  const login = new Map(A.profiles.filter((p) => p.student_id).map((p) => [p.student_id, p.username]));
  const list = A.students.filter((s) => (!g || s.group_code === g) && (!q || `${s.first_name} ${s.last_name} ${s.middle_name} ${s.id}`.toLowerCase().includes(q)))
    .sort((a, b) => a.group_code.localeCompare(b.group_code, undefined, { numeric: true }) || a.no - b.no);
  const groups = [...new Set(A.students.map((s) => s.group_code))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return page("Students", `${A.students.length} students`, `<button class="btn primary" data-admin="edit-student" data-id="">+ Add student</button>`, `
  <section class="card"><div class="toolbar">
    <input class="search" type="search" placeholder="Search name…" aria-label="Search students by name" value="${esc(C.S.prefs.admQ || "")}" data-admin-pref="admQ">
    <select data-admin-pref="admG" aria-label="Group">${opt("", "All groups", !g)}${groups.map((x) => opt(x, "Group " + x, x === g)).join("")}</select></div>
    ${bulkBar("students", [["bulk-move", "Move to group…"], ["bulk-status", "Change status…"], ["bulk-logins", "New passwords"], ["bulk-delete", "Delete…", "danger"]])}
    <div class="table-wrap"><table class="tbl"><thead><tr><th class="chk">${selAll("students", list.map((x) => x.id))}</th><th>Group</th><th class="num">No.</th><th>Student ID</th><th>Name</th><th>Status</th><th>Login</th><th></th></tr></thead><tbody>
    ${list.map((s) => `<tr class="${SEL.students.has(s.id) ? "selected" : ""}"><td class="chk">${selBox("students", s.id)}</td><td>${esc(s.group_code)}</td><td class="num">${s.no}</td><td>${s.ptu_id ? `<code>${esc(s.ptu_id)}</code>` : `<span class="muted">—</span>`}</td><td><b>${esc(s.last_name)} ${esc(s.first_name)}</b><small class="muted block">${esc(s.middle_name || "")}</small></td>
      <td>${s.status === "Active" ? `<span class="chip flag-ok">Active</span>` : `<span class="chip flag-none">${esc(s.status)}</span>`}</td>
      <td>${login.get(s.id) ? `<code>${esc(login.get(s.id))}</code>` : `<span class="muted">none</span>`}</td>
      <td class="row-btns"><button class="btn sm" data-admin="edit-student" data-id="${esc(s.id)}">Edit</button>
        ${login.get(s.id) ? `<button class="btn sm" data-admin="reset-pw" data-user="${esc(login.get(s.id))}">New password</button>` : `<button class="btn sm" data-admin="create-login" data-kind="student" data-id="${esc(s.id)}">Create login</button>`}</td></tr>`).join("")}
    </tbody></table></div></section>`);
}

function studentForm(id) {
  const s = A.students.find((x) => x.id === id) || { status: "Active" };
  const groups = A.groups.filter((g) => g.code);
  return form(id ? "Edit student" : "Add student", "save-student", `
    <input type="hidden" name="id" value="${esc(id || "")}">
    <div class="f2"><label>Group<select name="group_code" required ${id ? "disabled" : ""}>${groups.map((g) => opt(g.code, `${g.code} · ${g.short} ${g.name}`, g.code === s.group_code)).join("")}</select></label>
    <label>No. in group<input name="no" type="number" min="1" required value="${esc(s.no ?? nextNo(groups[0]?.code))}" ${id ? "disabled" : ""}></label></div>
    <label>Last name<input name="last_name" required value="${esc(s.last_name || "")}"></label>
    <label>First name<input name="first_name" required value="${esc(s.first_name || "")}"></label>
    <label>Middle name<input name="middle_name" value="${esc(s.middle_name || "")}"></label>
    <div class="f2"><label>Student ID <small class="muted">(becomes the login)</small><input name="ptu_id" value="${esc(s.ptu_id || "")}" placeholder="e.g. U000132" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*"></label>
    <label>E-mail <small class="muted">(for lesson alerts)</small><input name="email" type="email" value="${esc(emailOf("student", id))}"></label></div>
    <label>Status<select name="status">${["Active", "Transferred out", "Withdrawn", "Suspended", "On leave"].map((x) => opt(x, x, x === s.status)).join("")}</select></label>
    <label>Notes<textarea name="notes" rows="2">${esc(s.notes || "")}</textarea></label>`,
    id ? `<button type="button" class="btn danger" data-admin="delete-student" data-id="${esc(id)}">Delete student</button>` : "");
}
const nextNo = (code) => Math.max(0, ...A.students.filter((s) => s.group_code === code).map((s) => s.no)) + 1;

// ------------------------------------------------------------------ teachers
function teachersPage() {
  const login = new Map(A.profiles.filter((p) => p.teacher_id).map((p) => [p.teacher_id, p.username]));
  return page("Teachers", `${A.teachers.length} teachers`, `<button class="btn primary" data-admin="edit-teacher" data-id="">+ Add teacher</button>`, `
  <section class="card">${bulkBar("teachers", [["bulk-t-logins", "New passwords"], ["bulk-t-delete", "Delete…", "danger"]])}
  <div class="table-wrap"><table class="tbl"><thead><tr><th class="chk">${selAll("teachers", A.teachers.map((t) => t.id))}</th><th>Name</th><th>E-mail</th><th>Groups</th><th>Subjects they record</th><th>Login</th><th></th></tr></thead><tbody>
  ${[...A.teachers].sort((a, b) => a.name.localeCompare(b.name)).map((t) => {
    const mods = A.moduleTeachers.filter((x) => x.teacher_id === t.id).map((x) => x.module_id);
    const grps = A.groupTeachers.filter((x) => x.teacher_id === t.id).map((x) => A.groups.find((g) => g.id === x.group_id)).filter(Boolean);
    return `<tr class="${SEL.teachers.has(t.id) ? "selected" : ""}"><td class="chk">${selBox("teachers", t.id)}</td><td><b>${esc(t.name)}</b></td><td><small>${esc(emailOf("teacher", t.id)) || `<span class="muted">none</span>`}</small></td><td>${esc(grps.map((g) => g.code || g.short).join(", "))}</td><td><small>${esc(mods.join(", ")) || "—"}</small></td>
      <td>${login.get(t.id) ? `<code>${esc(login.get(t.id))}</code>` : `<span class="muted">none</span>`}</td>
      <td class="row-btns"><button class="btn sm" data-admin="edit-teacher" data-id="${esc(t.id)}">Edit</button>
      ${login.get(t.id) ? `<button class="btn sm" data-admin="reset-pw" data-user="${esc(login.get(t.id))}">New password</button>` : `<button class="btn sm" data-admin="create-login" data-kind="teacher" data-id="${esc(t.id)}">Create login</button>`}</td></tr>`;
  }).join("")}</tbody></table></div></section>`);
}

function teacherForm(id) {
  const t = A.teachers.find((x) => x.id === id) || { lecturer_ids: [] };
  const mods = new Set(A.moduleTeachers.filter((x) => x.teacher_id === id).map((x) => x.module_id));
  const grps = new Set(A.groupTeachers.filter((x) => x.teacher_id === id).map((x) => x.group_id));
  return form(id ? "Edit teacher" : "Add teacher", "save-teacher", `
    <input type="hidden" name="id" value="${esc(id || "")}">
    <label>Full name<input name="name" required value="${esc(t.name || "")}"></label>
    ${id ? "" : `<label>Username<input name="username" pattern="[a-z0-9][a-z0-9._\\-]*" placeholder="e.g. a.karimova" required></label>`}
    <label>E-mail <small class="muted">(for lesson alerts)</small><input name="email" type="email" value="${esc(emailOf("teacher", id))}"></label>
    <label>Timetable IDs <small class="muted">(from the timetable file, comma separated)</small><input name="lecturer_ids" value="${esc((t.lecturer_ids || []).join(", "))}"></label>
    <fieldset><legend>Records attendance for</legend><div class="checks">${A.modules.map((m) => `<label><input type="checkbox" name="mod" value="${esc(m.id)}" ${mods.has(m.id) ? "checked" : ""}> ${esc(m.id)}</label>`).join("")}</div></fieldset>
    <fieldset><legend>Sees the timetable of</legend><div class="checks">${A.groups.map((g) => `<label><input type="checkbox" name="grp" value="${esc(g.id)}" ${grps.has(g.id) ? "checked" : ""}> ${esc(g.code || g.short + " " + g.name)}</label>`).join("")}</div></fieldset>`,
    id ? `<button type="button" class="btn danger" data-admin="delete-teacher" data-id="${esc(id)}">Delete teacher</button><button type="button" class="btn" data-admin="replace-teacher" data-id="${esc(id)}">Replace with another teacher…</button>` : "");
}

// ------------------------------------------------------------------ modules
function modulesPage() {
  return page("Subjects", `${A.modules.length} subject registers`, `<button class="btn primary" data-admin="edit-module" data-id="">+ Add subject register</button>`, `
  <section class="card"><div class="table-wrap"><table class="tbl"><thead><tr><th>Sheet</th><th>Module</th><th>Group</th><th class="num">Planned hours</th><th>Teachers</th><th></th></tr></thead><tbody>
  ${[...A.modules].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true })).map((m) => `<tr><td><code>${esc(m.id)}</code></td><td><b>${esc(m.name)}</b><small class="muted block">${esc(m.code || "")}</small></td>
    <td>${esc(m.group_code)}</td><td class="num">${m.planned ?? "—"}</td>
    <td><small>${esc(A.moduleTeachers.filter((x) => x.module_id === m.id).map((x) => A.teachers.find((t) => t.id === x.teacher_id)?.name || x.teacher_id).join(", "))}</small></td>
    <td class="row-btns"><button class="btn sm" data-admin="edit-module" data-id="${esc(m.id)}">Edit</button><a class="btn sm" href="#/attendance/${encodeURIComponent(m.id)}">Register</a></td></tr>`).join("")}
  </tbody></table></div></section>`);
}

function moduleForm(id) {
  const m = A.modules.find((x) => x.id === id) || { timetable_modules: [] };
  const groups = A.groups.filter((g) => g.code);
  return form(id ? `Edit ${id}` : "Add subject register", "save-module", `
    <input type="hidden" name="orig" value="${esc(id || "")}">
    ${id ? "" : `<label>Sheet name (unique)<input name="id" required placeholder="e.g. 308_Physics"></label>
      <label>Group<select name="group_code">${groups.map((g) => opt(g.code, `${g.code} · ${g.short}`, false)).join("")}</select></label>`}
    <label>Module name<input name="name" required value="${esc(m.name || "")}"></label>
    <div class="f2"><label>Code<input name="code" value="${esc(m.code || "")}"></label><label>Planned hours (= 100%)<input name="planned" type="number" min="1" value="${esc(m.planned ?? "")}"></label></div>
    <label>Module leader<input name="leader" value="${esc(m.leader || "")}"></label>
    <label>Timetable subjects shown as this module<select name="tt" multiple size="6">${A.ttModules.sort((a, b) => a.name.localeCompare(b.name)).map((t) => opt(t.id, t.name, (m.timetable_modules || []).includes(t.id))).join("")}</select></label>
    ${id ? `<p class="muted small">Lessons of this module are listed in its register. Add a lesson there with "Add lesson" in the take-attendance screen.</p>` : ""}`);
}

// ------------------------------------------------------------------ logins
function loginsPage() {
  const q = (C.S.prefs.admLQ || "").toLowerCase();
  const list = A.profiles.filter((p) => !q || `${p.username} ${p.display_name}`.toLowerCase().includes(q)).sort((a, b) => a.role.localeCompare(b.role) || a.username.localeCompare(b.username, undefined, { numeric: true }));
  return page("Logins", `${A.profiles.length} logins`, `<button class="btn primary" data-admin="new-admin">+ Add administrator</button>`, `
  <section class="card"><div class="toolbar"><input class="search" type="search" placeholder="Search…" aria-label="Search logins" value="${esc(C.S.prefs.admLQ || "")}" data-admin-pref="admLQ">
    <div class="row-btns"><button class="btn sm" data-admin="create-missing">Create logins for everyone missing one</button></div></div>
    <p class="muted small">Passwords are stored encrypted and can't be shown. "New password" sets a fresh one and shows it once.</p>
    ${bulkBar("logins", [["bulk-l-reset", "New passwords"], ["bulk-l-delete", "Remove logins…", "danger"]])}
    <div class="table-wrap"><table class="tbl"><thead><tr><th class="chk">${selAll("logins", list.map((p) => p.username))}</th><th>Username</th><th>Name</th><th>Role</th><th></th></tr></thead><tbody>
    ${list.map((p) => `<tr class="${SEL.logins.has(p.username) ? "selected" : ""}"><td class="chk">${selBox("logins", p.username)}</td><td><code>${esc(p.username)}</code></td><td>${esc(p.display_name || "")}</td><td>${esc({ student: "Student", teacher: "Teacher", admin: "Administrator" }[p.role])}</td>
      <td class="row-btns"><button class="btn sm" data-admin="reset-pw" data-user="${esc(p.username)}">New password</button>
      <button class="btn sm" data-admin="edit-login" data-user="${esc(p.username)}">Change…</button>
      <button class="btn sm ghost" data-admin="delete-login" data-user="${esc(p.username)}">Remove</button></td></tr>`).join("")}
    </tbody></table></div></section>`);
}

// ------------------------------------------------------------------ settings
function settingsPage() {
  const s = A.settings;
  return page("Settings", "Thresholds, labels and how the Excel files map onto the timetable", "", `
  <section class="card"><form data-admin-form="save-settings" class="form">
    <div class="f3"><label>Warning: unauthorised absence above (%)<input name="warn_ua" type="number" step="0.1" min="0" max="100" value="${(s.warn_ua * 100).toFixed(1)}"></label>
    <label>At risk: absence above (%)<input name="at_risk" type="number" step="0.1" min="0" max="100" value="${(s.at_risk * 100).toFixed(1)}"></label>
    <label>Meeting: absence at or above (%)<input name="meeting" type="number" step="0.1" min="0" max="100" value="${(s.meeting * 100).toFixed(1)}"></label></div>
    <label class="check"><input type="checkbox" name="include_aa" ${s.include_aa ? "checked" : ""}> Count authorised absence towards "at risk" and "meeting"</label>
    <div class="f2"><label>Institution<input name="institution" value="${esc(s.institution || "")}"></label><label>Semester label<input name="semester" value="${esc(s.semester || "")}"></label></div>
    <label>Mapping between the Excel tracker and the timetable (JSON)
      <textarea name="mapping" rows="14" spellcheck="false" class="mono">${esc(JSON.stringify(s.mapping || {}, null, 2))}</textarea></label>
    <p class="muted small"><b>groups</b>: attendance group code → timetable group id. <b>moduleSheets</b>: attendance sheet → timetable subject ids. <b>teacherAliases</b>: other spellings of teacher names.</p>
    <div class="row-btns"><button class="btn primary" type="submit">Save settings</button></div></form></section>`);
}

// ------------------------------------------------------------------ sign-in page content
// Every part of the page is a block: it can be shown or hidden, edited, moved (arrows or drag) and deleted, and new ones can be added.
let SC = null;      // draft being edited (kept as typed; cleaned only for the preview and when saving)
const NEW_BLOCK = {
  text: () => ({ type: "text", text: "Write your message here", align: "left" }),
  image: () => ({ type: "image", src: "", alt: "", size: "m", align: "left" }),
  link: () => ({ type: "link", label: "Contact the Academic Office", url: "https://", style: "solid", align: "left" }),
  lines: () => ({ type: "lines", items: [{ icon: "check", text: "New line", show: true }], align: "left" }),
  spacer: () => ({ type: "spacer", size: "m" }),
  headline: () => ({ type: "headline", text: "New headline", size: "m", align: "left" }),
};
const SIZE = [["s", "Small"], ["m", "Medium"], ["l", "Large"]], ALIGN = [["left", "Left"], ["center", "Centre"], ["right", "Right"]];
const sel = (attrs, list, cur) => `<select ${attrs}>${list.map(([v, l]) => opt(v, l, v === cur)).join("")}</select>`;
function lum(hex) { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
const contrastWarn = (c) => c.bg ? "" : (1.05 / (lum(c.color) + 0.05) < 4.5 ? "This colour is too light for the white text. Pick a darker one so people can read the page." : "");
const fld = (b, k, label, v, max, extra = "") => `<label>${label}<input data-b="${b.id}" data-k="${k}" value="${esc(v)}" maxlength="${max}" ${extra}></label>`;
function imgPicker(b, k, label) {
  return `<div class="bg-box">${b[k] ? `<img src="${esc(b[k])}" alt="">` : `<span class="muted">No image yet.</span>`}
    <label class="btn">${b[k] ? "Replace" : "Upload"} ${label}<input type="file" accept="image/jpeg,image/png,image/webp" data-admin-img data-b="${b.id}" data-k="${k}" hidden></label>
    ${b[k] ? `<button type="button" class="btn" data-admin="blk-img-clear" data-b="${b.id}" data-k="${k}">Remove</button>` : ""}</div>`;
}
function blockBody(b) {
  const al = `<label>Position${sel(`data-b="${b.id}" data-k="align"`, ALIGN, b.align || "left")}</label>`;
  if (b.type === "brand") return `<div class="f2">${fld(b, "name", "Portal name", b.name, 40)}${fld(b, "institution", "University name", b.institution, 80)}</div>
    <label class="check"><input type="checkbox" data-b="${b.id}" data-k="logo" ${b.logo !== false ? "checked" : ""}> Show the logo mark</label>
    <div><b>Your own logo</b> <small class="muted">(replaces the logo mark)</small>${imgPicker(b, "logoImg", "logo")}</div>${al}`;
  if (b.type === "headline") return `${fld(b, "text", "Text", b.text, 140)}<div class="f2"><label>Size${sel(`data-b="${b.id}" data-k="size"`, SIZE, b.size || "m")}</label>${al}</div>`;
  if (b.type === "text") return `<label>Text<textarea data-b="${b.id}" data-k="text" rows="3" maxlength="600">${esc(b.text)}</textarea></label>${al}`;
  if (b.type === "image") return `${imgPicker(b, "src", "image")}${fld(b, "alt", "Description for screen readers (optional)", b.alt || "", 100)}<div class="f2"><label>Size${sel(`data-b="${b.id}" data-k="size"`, SIZE, b.size || "m")}</label>${al}</div>`;
  if (b.type === "link") return `<div class="f2">${fld(b, "label", "Button text", b.label, 60)}${fld(b, "url", "Address (https://…, mailto:…, tel:…)", b.url, 300)}</div>
    <div class="f2"><label>Look${sel(`data-b="${b.id}" data-k="style"`, [["solid", "Filled"], ["outline", "Outline"]], b.style || "solid")}</label>${al}</div>`;
  if (b.type === "spacer") return `<label>Height${sel(`data-b="${b.id}" data-k="size"`, SIZE, b.size || "m")}</label>`;
  if (b.type === "lines") return `${b.items.map((it, i) => `<div class="line-row">
      <label>Icon${sel(`data-b="${b.id}" data-k="icon" data-i="${i}"`, SITE_ICONS.map((x) => [x, x]), it.icon)}</label>
      <label>Text<input data-b="${b.id}" data-k="text" data-i="${i}" value="${esc(it.text)}" maxlength="140"></label>
      <label class="check"><input type="checkbox" data-b="${b.id}" data-k="show" data-i="${i}" ${it.show !== false ? "checked" : ""}> Show</label>
      <button type="button" class="btn sm" data-admin="line-del" data-b="${b.id}" data-i="${i}" aria-label="Delete line ${i + 1}">Delete</button></div>`).join("")}
    ${b.items.length < 8 ? `<div><button type="button" class="btn sm" data-admin="line-add" data-b="${b.id}">+ Add a line</button></div>` : ""}${al}`;
  return "";
}
function blockCard(b, i, n) {
  const name = BLOCK_TYPES[b.type] || b.type;
  return `<div class="blk-card ${b.show === false ? "off" : ""}" data-card="${b.id}">
    <div class="blk-h"><span class="grip" draggable="true" data-drag="${b.id}" title="Drag to move" aria-hidden="true">⠿</span><strong>${esc(name)}</strong>
      <label class="check"><input type="checkbox" data-b="${b.id}" data-k="show" ${b.show !== false ? "checked" : ""}> Show</label><span class="grow"></span>
      <button type="button" class="btn sm" data-admin="blk-move" data-b="${b.id}" data-d="-1" ${i === 0 ? "disabled" : ""} aria-label="Move ${esc(name)} up">↑ Up</button>
      <button type="button" class="btn sm" data-admin="blk-move" data-b="${b.id}" data-d="1" ${i === n - 1 ? "disabled" : ""} aria-label="Move ${esc(name)} down">↓ Down</button>
      <button type="button" class="btn sm danger" data-admin="blk-del" data-b="${b.id}" aria-label="Delete ${esc(name)}">Delete</button></div>
    ${blockBody(b)}${b.type === "spacer" ? "" : `<details class="nudge"><summary>Fine position</summary><div class="f2">
      <label><span>Move right / left <output>${b.dx || 0}</output> px</span><input type="range" data-b="${b.id}" data-k="dx" min="-400" max="400" step="5" value="${b.dx || 0}"></label>
      <label><span>Move down / up <output>${b.dy || 0}</output> px</span><input type="range" data-b="${b.id}" data-k="dy" min="-400" max="400" step="5" value="${b.dy || 0}"></label></div></details>`}</div>`;
}
function contentPage() {
  if (!SC) { getSiteContent().then((c) => { SC = c; C.S.site = c; C.render(); }); return page("Sign-in page", "", "", `<section class="card"><p class="muted">Loading…</p></section>`); }
  const c = SC;
  return page("Sign-in page", "Show, hide, edit, move and add anything on the page people see before they sign in", "", `
  <div class="site-edit"><section class="card"><form data-admin-form="save-content" class="form" id="content-form">
    <h3>What is on the page</h3>
    <p class="muted small">Each block can be hidden, edited, moved (drag the dots, or use the arrows) or deleted. Blocks sit on top of the background photo.</p>
    <div class="blk-list">${c.blocks.map((b, i) => blockCard(b, i, c.blocks.length)).join("")}</div>
    <div class="blk-add"><span class="muted">Add:</span>${["headline", "text", "image", "link", "lines", "spacer"].map((t) => `<button type="button" class="btn sm" data-admin="blk-add" data-type="${t}">+ ${esc(BLOCK_TYPES[t])}</button>`).join("")}</div>
    <h3>Background</h3>
    <div class="f3"><label>Background colour<input type="color" data-g="color" value="${esc(c.color)}"></label>
    <label>Icon and button colour<input type="color" data-g="accent" value="${esc(c.accent)}"></label>
    <label>Where the blocks sit${sel('data-g="valign"', [["top", "Top"], ["middle", "Middle"], ["bottom", "Bottom"]], c.valign)}</label></div>
    <fieldset><legend>Background photo (optional)</legend><div class="bg-box">
      ${c.bg ? `<img src="${esc(c.bg)}" alt="Current background photo">` : `<span class="muted">No photo. The background colour is used.</span>`}
      <label class="btn">${c.bg ? "Replace photo" : "Upload photo"}<input type="file" accept="image/jpeg,image/png,image/webp" data-admin-bg hidden></label>
      ${c.bg ? `<button type="button" class="btn" data-admin="bg-remove">Remove photo</button>` : ""}</div>
      ${c.bg ? `<p class="muted small">Tip: drag the photo inside the preview to place it.</p>
      <div class="f3"><label><span>Left / right <output id="bgx-out">${c.bgDx}</output>%</span><input type="range" data-g="bgDx" min="-100" max="100" step="1" value="${c.bgDx}"></label>
      <label><span>Up / down <output id="bgy-out">${c.bgDy}</output>%</span><input type="range" data-g="bgDy" min="-100" max="100" step="1" value="${c.bgDy}"></label>
      <label><span>Zoom <output id="bgz-out">${c.bgZoom}</output>%</span><input type="range" data-g="bgZoom" min="30" max="300" step="5" value="${c.bgZoom}"></label></div>
      <div><button type="button" class="btn sm" data-admin="bg-center">Centre the photo</button></div>` : ""}
      ${c.bg ? `<label><span>How much colour covers the photo: <output id="tint-out">${c.tint}</output>%</span><input type="range" data-g="tint" min="0" max="95" step="5" value="${c.tint}"><small class="muted">Higher makes the text easier to read.</small></label>` : ""}
    </fieldset>
    <h3>Sign-in box</h3>
    <div class="f2"><label>Title<input data-g="formTitle" value="${esc(c.formTitle)}" maxlength="40"></label>
    <label>Help text under the button <small class="muted">(empty hides it)</small><input data-g="hint" value="${esc(c.hint)}" maxlength="300"></label></div>
    <p class="contrast-warn" id="cwarn" role="status" ${contrastWarn(c) ? "" : "hidden"}>${esc(contrastWarn(c))}</p>
    <div class="row-btns"><button class="btn primary" type="submit">Save for everyone</button><button class="btn" type="button" data-admin="content-reset">Reset to default</button></div>
    <p class="muted small">Saved changes show on the sign-in page straight away for everyone. Photos are shrunk automatically.</p></form></section>
  <section class="preview" aria-label="Preview"><h3>Preview</h3><div id="content-preview">${C.heroHtml(siteContent(c))}</div></section></div>`);
}
function refreshPreview() {
  const c = siteContent(SC);
  document.getElementById("content-preview").innerHTML = C.heroHtml(c);
  const w = document.getElementById("cwarn"), t = contrastWarn(c); w.hidden = !t; w.textContent = t;
  const o = document.getElementById("tint-out"); if (o) o.textContent = c.tint;
  for (const [id, v] of [["bgx-out", c.bgDx], ["bgy-out", c.bgDy], ["bgz-out", c.bgZoom]]) { const e = document.getElementById(id); if (e) e.textContent = v; }
  document.querySelector("#content-preview .login-hero")?.classList.toggle("has-bg", !!c.bg);
}
function editField(el) {  // a form control changed: write it into the draft and refresh the preview
  const val = el.type === "checkbox" ? el.checked : el.type === "range" ? Number(el.value) : el.value;
  if (el.type === "range") { const o = el.closest("label")?.querySelector("output"); if (o) o.textContent = val; }
  if (el.dataset.g) SC[el.dataset.g] = val;
  else { const b = SC.blocks.find((x) => x.id === el.dataset.b); if (!b) return; if (el.dataset.i !== undefined) b.items[Number(el.dataset.i)][el.dataset.k] = val; else b[el.dataset.k] = val; }
  if (el.type === "checkbox" && el.dataset.k === "show") C.render(); else refreshPreview();
}
function moveBlock(id, to) { const i = SC.blocks.findIndex((x) => x.id === id); if (i < 0) return; const [b] = SC.blocks.splice(i, 1); SC.blocks.splice(Math.max(0, Math.min(SC.blocks.length, to)), 0, b); C.render(); }
function shrinkImage(file, max = 1600, keepAlpha = false) {
  return new Promise((resolve, reject) => {
    const rd = new FileReader(), img = new Image();
    rd.onerror = () => reject(new Error("That file could not be read."));
    rd.onload = () => { img.src = rd.result; };
    img.onload = () => {
      const k = Math.min(1, max / img.width), cv = document.createElement("canvas");
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      if (keepAlpha && file.type === "image/png") { const png = cv.toDataURL("image/png"); if (png.length < 450000) return resolve(png); }
      let q = 0.82, out = cv.toDataURL("image/jpeg", q);
      while (out.length > 450000 && q > 0.4) { q -= 0.1; out = cv.toDataURL("image/jpeg", q); }
      out.length > 600000 ? reject(new Error("This photo is too detailed. Try a smaller one.")) : resolve(out);
    };
    img.onerror = () => reject(new Error("That file is not a photo the browser can read.")); rd.readAsDataURL(file);
  });
}
const newId = () => "b" + Math.random().toString(36).slice(2, 8);
function contentClick(a, b) {  // returns true when handled
  if (a === "bg-remove") { SC.bg = ""; C.render(); return true; }
  if (a === "bg-center") { SC.bgDx = 0; SC.bgDy = 0; SC.bgZoom = 100; C.render(); return true; }
  if (a === "blk-add") { SC.blocks.push({ id: newId(), show: true, ...NEW_BLOCK[b.dataset.type]() }); C.render(); return true; }
  if (a === "blk-del") { SC.blocks = SC.blocks.filter((x) => x.id !== b.dataset.b); C.render(); return true; }
  if (a === "blk-move") { const i = SC.blocks.findIndex((x) => x.id === b.dataset.b); moveBlock(b.dataset.b, i + Number(b.dataset.d)); return true; }
  if (a === "blk-img-clear") { SC.blocks.find((x) => x.id === b.dataset.b)[b.dataset.k] = ""; C.render(); return true; }
  if (a === "line-add") { const bl = SC.blocks.find((x) => x.id === b.dataset.b); if (bl.items.length < 8) bl.items.push({ icon: "check", text: "New line", show: true }); C.render(); return true; }
  if (a === "line-del") { SC.blocks.find((x) => x.id === b.dataset.b).items.splice(Number(b.dataset.i), 1); C.render(); return true; }
  return false;
}

// ------------------------------------------------------------------ Student IDs (login = Student ID)
let IDS = null;     // { file, rows: [{name, sid, email, sheet, cands, pick}], result }
const nameKey = (s) => String(s || "").normalize("NFKD").toLowerCase().replace(/[‘’ʻʼ`´'ʹ′]/g, "").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean).sort().join("");
function lev(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const cur = [i]; for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[b.length];
}
const cellText = (v) => String(v && typeof v === "object" ? (v.text ?? v.result ?? (v.richText || []).map((r) => r.text).join("") ?? "") : (v ?? "")).trim();
function parseStudentList(wb) {
  const found = new Map();
  wb.eachSheet((ws) => {
    const rows = sheetRows(ws);
    const hi = rows.slice(0, 6).findIndex((r) => r.some((c) => /^student id$/i.test(cellText(c))) && r.some((c) => /^f\.?\s?i\.?\s?sh/i.test(cellText(c))));
    if (hi < 0) return;
    const h = rows[hi].map(cellText), ni = h.findIndex((x) => /^f\.?\s?i\.?\s?sh/i.test(x)), si = h.findIndex((x) => /^student id$/i.test(x)), ei = h.findIndex((x) => /^e-?mail$/i.test(x));
    for (const r of rows.slice(hi + 1)) {
      const name = cellText(r[ni]).replace(/\s+/g, " "), sid = cellText(r[si]);
      if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,24}$/.test(sid) || found.has(sid.toLowerCase())) continue;
      found.set(sid.toLowerCase(), { name, sid, email: ei >= 0 ? cellText(r[ei]) : "", sheet: ws.name });
    }
  });
  return [...found.values()];
}
function matchStudents(list) {
  const keyOf = (s) => nameKey(`${s.last_name} ${s.first_name} ${s.middle_name || ""}`);
  const db = A.students.map((s) => ({ s, k: keyOf(s) }));
  const taken = new Set();
  const rows = list.map((x) => ({ ...x, k: nameKey(x.name), cands: [], pick: "" }));
  for (const r of rows) { // exact name first
    const c = db.filter((d) => d.k === r.k && !taken.has(d.s.id)).map((d) => d.s.id);
    r.cands = c; if (c.length === 1) { r.pick = c[0]; taken.add(c[0]); }
  }
  for (const r of rows) { // then a close spelling (one or two letters different), only when it is the single best choice
    if (r.pick) continue;
    const sc = db.filter((d) => !taken.has(d.s.id)).map((d) => [lev(r.k, d.k), d.s.id]).filter(([d]) => d <= 3).sort((a, b) => a[0] - b[0]);
    if (sc.length && (sc.length === 1 || sc[0][0] < sc[1][0])) { r.pick = sc[0][1]; r.close = true; taken.add(sc[0][1]); }
  }
  for (const r of rows) if (!r.pick && r.cands.length > 1) { r.pick = r.cands.find((id) => !taken.has(id)) || ""; if (r.pick) taken.add(r.pick); r.dup = true; }
  return rows;
}
function idsPage() {
  if (!hasV7()) return page("Student IDs", "", "", `<section class="card state-error" role="alert"><h3>One database update is missing</h3><p>Run <b>update-7.sql</b> in the Supabase SQL Editor first (New query, paste, Run), then reload this page.</p></section>`);
  const loginOf = (id) => A.profiles.find((p) => p.student_id === id)?.username || "";
  const withId = A.students.filter((s) => s.ptu_id).length;
  const head = `<section class="card"><h3>Use the university Student ID as the login</h3>
    <p>Upload the university's student list (Excel, with the columns <b>F.I.Sh</b>, <b>Student ID</b> and <b>Email</b>). The portal matches each person by name, saves their Student ID and e-mail, and changes their login to the Student ID. <b>Passwords stay the same.</b></p>
    <p class="muted small">${withId} of ${A.students.length} students already have a Student ID.</p>
    <label class="btn primary">Choose the student list<input type="file" accept=".xlsx" data-admin-ids hidden></label></section>`;
  if (IDS?.result) return page("Student IDs", "", "", head + `<section class="card state-ok" role="status"><h3>Done</h3><p>${IDS.result.done} students updated, ${IDS.result.renamed} logins changed to the Student ID.</p>
    ${IDS.result.errors.length ? `<p><b>${IDS.result.errors.length} need attention:</b></p><ul>${IDS.result.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
    <div class="row-btns"><button class="btn primary" data-admin="ids-csv">Download the new login list (CSV)</button></div>
    <p class="muted small">The list has the new usernames. Passwords are not in it: students keep their current password, or use "New passwords" on the Students page.</p></section>`);
  if (!IDS?.rows) return page("Student IDs", "Login = Student ID", "", head);
  const rows = IDS.rows, unmatched = rows.filter((r) => !r.pick), used = new Set(rows.map((r) => r.pick).filter(Boolean));
  const left = A.students.filter((s) => !used.has(s.id));
  const label = (s) => `${s.group_code} · ${s.last_name} ${s.first_name} ${s.middle_name || ""}`.trim();
  return page("Student IDs", `${rows.length} students in ${esc(IDS.file)}`, "", head + `<section class="card">
    <p><b>${rows.length - unmatched.length}</b> matched${unmatched.length ? `, <b>${unmatched.length}</b> need a choice below` : ""}.${rows.some((r) => r.close) ? " Rows marked <span class=\"chip flag-warn\">check</span> matched a slightly different spelling." : ""}</p>
    <div class="table-wrap"><table class="tbl"><thead><tr><th>Name in the list</th><th>Student ID</th><th>E-mail</th><th>Student in the portal</th><th>Login after</th></tr></thead><tbody>
    ${rows.map((r, i) => `<tr class="${r.pick ? "" : "selected"}"><td>${esc(r.name)}${r.close ? ` <span class="chip flag-warn">check</span>` : ""}${r.dup ? ` <span class="chip flag-warn">duplicate</span>` : ""}</td><td><code>${esc(r.sid)}</code></td><td><small>${esc(r.email)}</small></td>
      <td><select data-ids-pick="${i}" aria-label="Student for ${esc(r.name)}">${opt("", "— skip —", !r.pick)}${(r.pick ? [A.students.find((s) => s.id === r.pick)] : []).concat(left).filter(Boolean).map((s) => opt(s.id, label(s), s.id === r.pick)).join("")}</select></td>
      <td>${r.pick ? `<code>${esc(r.sid.toLowerCase())}</code>${loginOf(r.pick) && loginOf(r.pick) !== r.sid.toLowerCase() ? ` <small class="muted">was ${esc(loginOf(r.pick))}</small>` : ""}` : ""}</td></tr>`).join("")}
    </tbody></table></div>
    ${left.length ? `<details><summary>${left.length} students in the portal are not in the list (they keep their old login)</summary><ul>${left.map((s) => `<li>${esc(label(s))} <small class="muted">${esc(s.status)}</small></li>`).join("")}</ul></details>` : ""}
    <div class="row-btns"><button class="btn primary" data-admin="ids-apply">Save Student IDs and change logins</button><button class="btn" data-admin="ids-cancel">Cancel</button></div></section>`);
}
async function idsFile(input) {
  const file = input.files[0]; if (!file) return;
  try {
    const list = parseStudentList(await readWorkbook(await file.arrayBuffer()));
    if (!list.length) throw new Error("I couldn't find a table with the columns F.I.Sh and Student ID in that file.");
    IDS = { file: file.name, rows: matchStudents(list) };
  } catch (e) { IDS = null; C.toast(e.message, true); }
  input.value = ""; C.render();
}
async function idsApply(btn) {
  btn.disabled = true; const sb = getClient(); const res = { done: 0, renamed: 0, errors: [], csv: [["Role", "Username", "Name", "Student ID", "E-mail"]] };
  const picks = IDS.rows.filter((r) => r.pick); let n = 0;
  for (const r of picks) {
    btn.textContent = `Saving ${++n} of ${picks.length}…`;
    try {
      const st = A.students.find((x) => x.id === r.pick), u = r.sid.toLowerCase();
      await q(sb.from("students").update({ ptu_id: r.sid }).eq("id", st.id));
      if (r.email) await setContact(sb, "student", st.id, r.email);
      const prof = A.profiles.find((p) => p.student_id === st.id);
      if (prof && prof.username !== u) { await rpc("admin_rename_login", { p_old: prof.username, p_new: u }); res.renamed++; }
      res.csv.push(["student", prof ? u : "(no login yet)", `${st.last_name} ${st.first_name}`, r.sid, r.email]);
      res.done++;
    } catch (e) { res.errors.push(`${r.name} (${r.sid}): ${e.message}`); }
  }
  try { await logEdit(`Student IDs: ${res.done} saved, ${res.renamed} logins renamed`); } catch { /* log only */ }
  IDS = { result: res }; A = null; C.render();
}

// ------------------------------------------------------------------ E-mail alerts
let MAIL = null;    // { s: settings, log: [] }
async function loadMail() {
  const sb = getClient();
  await sb.rpc("refresh_mail_log");
  const [s, log] = await Promise.all([rpc("get_mail_settings", {}), sb.from("mail_log").select("*").order("at", { ascending: false }).limit(25).then((r) => r.data || [])]);
  MAIL = { s, log };
}
function mailPage() {
  if (!MAIL) { loadMail().then(() => C.render()).catch((e) => { MAIL = { error: e.message }; C.render(); }); return page("E-mail alerts", "", "", `<section class="card"><p class="muted">Loading…</p></section>`); }
  if (MAIL.error) { const e = MAIL.error; MAIL = null; return page("E-mail alerts", "", "", `<section class="card state-error" role="alert"><h3>E-mail settings didn't load</h3><p>${esc(e)}</p><p class="muted">Run update-7.sql in Supabase first (see the README).</p></section>`); }
  const s = MAIL.s, ck = (k, label) => `<label class="check"><input type="checkbox" name="${k}" ${s[k] ? "checked" : ""}> ${label}</label>`;
  return page("E-mail alerts", "Tell students and staff by e-mail when a lesson is moved", "", `
  <section class="card"><form data-admin-form="save-mail" class="form" id="mail-form">
    ${ck("enabled", "<b>Send e-mails when a lesson is moved or put back</b>")}
    <label>Send e-mails with<select name="provider"><option value="microsoft"${s.provider === "microsoft" ? " selected" : ""}>My Microsoft 365 work mailbox${s.ms_account ? " (" + esc(s.ms_account) + ")" : ""}</option><option value="brevo"${s.provider !== "microsoft" ? " selected" : ""}>Brevo (free service)</option></select></label>
    ${s.provider === "microsoft" ? `<p class="muted small">Mail goes out from the connected work mailbox within 5 minutes. ${s.pending ? `<b>${s.pending}</b> waiting to be sent.` : ""} The Brevo key and sender below are not used.</p>` : ""}
    <div class="f2"><label>Brevo API key <small class="muted">${s.has_key ? "(saved; type a new one to replace it)" : "(not saved yet)"}</small><input name="api_key" type="password" autocomplete="off" placeholder="${s.has_key ? "••••••••••••" : "xkeysib-…"}"></label>
    <label>Website address in the e-mail<input name="site_url" value="${esc(s.site_url || location.origin + location.pathname)}"></label></div>
    <div class="f2"><label>Sender e-mail <small class="muted">(must be verified in Brevo)</small><input name="sender_email" type="email" value="${esc(s.sender_email || "")}" placeholder="academic@pharmatechuni.uz"></label>
    <label>Sender name<input name="sender_name" value="${esc(s.sender_name || "PTU Portal")}"></label></div>
    <fieldset><legend>Who gets the e-mail</legend>
      ${ck("notify_students", `Students of that group <small class="muted">(${s.students_with_email} students have an e-mail saved)</small>`)}
      ${ck("notify_group_teachers", "Teachers of that lesson and group")}
      ${ck("notify_all_teachers", `Every teacher <small class="muted">(${s.teachers_with_email} teachers have an e-mail saved)</small>`)}
      <label>Extra addresses <small class="muted">(for example the Academic Office, separated by commas)</small><input name="extra_recipients" value="${esc(s.extra_recipients || "")}"></label></fieldset>
    <div class="row-btns"><button class="btn primary" type="submit">Save e-mail settings</button></div></form></section>
  <section class="card"><h3>Try it</h3><div class="toolbar"><input type="email" id="mail-test-to" placeholder="your e-mail address" aria-label="Send a test e-mail to"><button class="btn" data-admin="mail-test">Send a test e-mail</button></div>
    <p class="muted small">Save the settings first, and switch the alerts on. The test goes only to the address you type.</p></section>
  <section class="card"><div class="card-h"><h3>Latest e-mails</h3><button class="btn sm" data-admin="mail-refresh">Refresh</button></div>
    <div class="table-wrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th class="num">People</th><th>Result</th></tr></thead><tbody>
    ${MAIL.log.map((l) => `<tr><td>${esc(new Date(l.at).toLocaleString())}</td><td>${esc(l.subject || l.kind)}</td><td class="num">${l.recipients}</td><td><span class="chip ${l.status === "sent" ? "flag-ok" : l.status === "failed" ? "flag-risk" : "flag-none"}">${esc(l.status)}</span>${l.detail ? ` <small class="muted">${esc(l.detail)}</small>` : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">Nothing sent yet.</td></tr>`}
    </tbody></table></div></section>
  ${s.provider === "microsoft" ? `<section class="card"><h3>Set up sending from your work mailbox</h3><ol>
    <li>Do the OneDrive connection steps in the README (Microsoft app registration, <code>MS_CLIENT_ID</code> and <code>SUPABASE_SERVICE_KEY</code> secrets). On the app's <b>API permissions</b> add the delegated permission <b>Mail.Send</b>.</li>
    <li>In GitHub → Settings → Secrets and variables → Actions → Variables add <code>MS_SCOPES</code> = <code>offline_access Files.ReadWrite.All Mail.Send</code> and <code>MS_MAIL_ENABLED</code> = <code>true</code>.</li>
    <li>Run the <b>OneDrive login</b> workflow and sign in with your work account. Then switch the alerts on here and send a test.</li></ol>
    <p class="muted small">E-mails are sent as you, so they pass the university's own spam checks. Microsoft allows about 30 messages a minute, so big groups take a few minutes.</p></section>` : ""}
  <section class="card"><h3>Set up Brevo (free, 300 e-mails a day)</h3><ol>
    <li>Create a free account at <b>brevo.com</b>.</li>
    <li>Go to <b>Senders, domains &amp; dedicated IPs → Senders → Add a sender</b>, enter the address the e-mails should come from and confirm the e-mail Brevo sends you.</li>
    <li>Go to <b>SMTP &amp; API → API keys → Generate a new API key</b> and paste it above.</li>
    <li>Switch the alerts on, save, then send a test e-mail to yourself.</li></ol>
    <p class="muted small">Free plan: 300 e-mails a day (about 12 lessons with 25 recipients). Students' and teachers' addresses are kept private: only administrators can read them, and every person receives their own copy.</p></section>`);
}

// ------------------------------------------------------------------ activity
function activityPage() {
  return page("Activity", "Imports, OneDrive syncs and admin changes", "", `
  <section class="card"><div class="table-wrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>Details</th></tr></thead><tbody>
  ${A.syncLog.map((l) => `<tr><td>${esc(new Date(l.at).toLocaleString())}</td><td>${esc(kindLabel(l.kind))}</td><td><small>${esc(summaryText(l.summary))}</small></td></tr>`).join("") || `<tr><td colspan="3" class="muted">Nothing yet.</td></tr>`}
  </tbody></table></div></section>
  <section class="card"><div class="card-h"><h3>Latest attendance changes</h3><button class="btn sm" data-admin="load-marklog">Show</button></div><div id="marklog"></div></section>`);
}
function summaryText(s = {}) {
  if (s.error) return "Failed: " + s.error;
  const parts = [];
  if (s.pushed != null) parts.push(`${s.pushed} marks written to Excel, ${s.cleared || 0} cleared, ${s.statusPushed || 0} lesson statuses`);
  const c = s.counts || s.pull || {};
  if (c.marks) parts.push(`marks +${c.marks.add} ~${c.marks.change} −${c.marks.clear}`);
  if (c.students) parts.push(`students +${c.students.new} ~${c.students.changed}`);
  if (c.lessons) parts.push(`timetable ${c.lessons.total} lessons`);
  if (s.timetable) parts.push(s.timetable);
  if (s.newLogins) parts.push(`${s.newLogins} new logins`);
  if (s.what) parts.push(s.what);
  return parts.join(" · ") || "—";
}

// ------------------------------------------------------------------ dialogs & actions
function form(title, action, fields, extra = "") {
  return `<form data-admin-form="${action}" class="form"><h3>${esc(title)}</h3>${fields}
    <div class="row-btns end">${extra}<span class="grow"></span><button type="button" class="btn ghost" data-admin="close">Cancel</button><button class="btn primary" type="submit">Save</button></div></form>`;
}
export function openDialog(html) {
  let d = document.getElementById("dlg");
  if (!d) { d = document.createElement("dialog"); d.id = "dlg"; d.className = "dlg"; document.body.appendChild(d); d.addEventListener("click", onClick); d.addEventListener("submit", onSubmit); d.addEventListener("change", onChange); }
  d.innerHTML = html; d.showModal();
  d.querySelector("input:not([type=hidden]):not([disabled]),select,textarea")?.focus();
}
const closeDialog = () => document.getElementById("dlg")?.close();

function showPassword(user, pw) {
  openDialog(`<div class="form"><h3>New password</h3><p>Username: <code>${esc(user)}</code></p><p class="pw-show"><code>${esc(pw)}</code></p>
    <p class="muted small">Write it down or copy it now; it won't be shown again. The person can change it under Profile.</p>
    <div class="row-btns end"><button class="btn primary" data-admin="close">Done</button></div></div>`);
}


// A student's login is their Student ID (e.g. u000132); group-number (308-01) only when no Student ID is known yet.
const uStudent = (st) => (st.ptu_id ? String(st.ptu_id).trim().toLowerCase() : `${String(st.group_code).toLowerCase()}-${String(st.no).padStart(2, "0")}`);
const emailOf = (kind, ref) => A.contacts.find((c) => c.kind === kind && c.ref === ref)?.email || "";
const hasV7 = () => !A.students.length || "ptu_id" in A.students[0];   // false until update-7.sql has been run
async function setContact(sb, kind, ref, email) {
  if (!hasV7()) return;
  email = (email || "").trim();
  if (!email) return q(sb.from("contacts").delete().eq("kind", kind).eq("ref", ref));
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error(`"${email}" is not an e-mail address`);
  return q(sb.from("contacts").upsert({ kind, ref, email }));
}
function confirmDialog(title, body, action, label, extra = "") {
  openDialog(`<form class="form" data-admin-form="${action}"><h3>${esc(title)}</h3>${body}${extra}
    <div class="row-btns end"><span class="grow"></span><button type="button" class="btn ghost" data-admin="close">Keep everything</button><button class="btn danger" type="submit">${esc(label)}</button></div></form>`);
}
async function resetMany(users) {
  const out = [];
  for (const u of users) { const pw = newPassword(); await rpc("admin_set_password", { p_username: u, p_password: pw }); const p = A.profiles.find((x) => x.username === u); out.push([p?.role || "", u, pw, p?.display_name || ""]); }
  downloadCsv(`ptu-passwords-${Date.now()}.csv`, [["Role", "Username", "Password", "Name"], ...out]);
  C.toast(`${out.length} new password${out.length === 1 ? "" : "s"} set; the list has been downloaded`);
}

async function rpc(fn, args) { const { data, error } = await getClient().rpc(fn, args); if (error) throw new Error(error.message); return data; }
async function q(p) { const { error } = await p; if (error) throw new Error(error.message); }
async function logEdit(what) { await getClient().from("sync_log").insert({ kind: "admin-edit", summary: { what } }); }

async function onClick(e) {
  const b = e.target.closest("[data-admin]"); if (!b) return;
  const a = b.dataset.admin;
  const sb = getClient();
  if (SC && contentClick(a, b)) return;
  if (a === "ids-cancel") { IDS = null; return C.render(); }
  if (a === "ids-apply") return idsApply(b);
  if (a === "ids-csv") return downloadCsv(`ptu-student-logins-${Date.now()}.csv`, IDS.result.csv);
  if (a === "mail-refresh") { MAIL = null; return C.render(); }
  if (a === "mail-test") {
    const to = document.getElementById("mail-test-to").value; b.disabled = true;
    try { await rpc("send_test_mail", { p_to: to }); C.toast("Test e-mail sent. Check the list below in a minute."); } catch (x) { C.toast(x.message, true); }
    b.disabled = false; return;
  }
  if (a === "content-reset") return confirmDialog("Reset the sign-in page?", "<p>The original words, colours and photo come back for everyone.</p>", "do-content-reset", "Reset sign-in page");
  try {
    if (a === "close") return closeDialog();
    if (a === "retry-load") { loadError = null; return C.render(); }
    if (a === "edit-group") return openDialog(groupForm(b.dataset.id));
    if (a === "delete-group") {
      const n = A.students.filter((x) => x.group_id === b.dataset.id).length;
      if (n) return C.toast(`This group still has ${n} students. Move or delete them first (Students → select → Move to group).`, true);
      if (b.dataset.confirm !== "1") { b.dataset.confirm = "1"; b.textContent = "Tap again to delete the group and its timetable"; return; }
      await q(sb.from("modules").delete().eq("group_id", b.dataset.id));
      await q(sb.from("groups").delete().eq("id", b.dataset.id));
      await logEdit(`Deleted group ${b.dataset.id}`); closeDialog(); C.toast("Group deleted"); A = null; TT.clear(); return C.reload();
    }
    if (a === "sel-clear") { SEL[b.dataset.kind].clear(); return C.render(); }
    if (a === "bulk-move") {
      const gs = A.groups.filter((g) => g.code).sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }));
      return openDialog(form(`Move ${SEL.students.size} student${SEL.students.size === 1 ? "" : "s"}`, "save-bulk-move", `
        <label>New group<select name="group">${gs.map((g) => opt(g.id, `${g.code} · ${g.short} ${g.name}`, false)).join("")}</select></label>
        <p class="muted small">They get the next free numbers in the new group, and their logins are renamed to match (for example 308-21). Attendance already recorded stays with them.</p>`));
    }
    if (a === "bulk-status") return openDialog(form(`Change status of ${SEL.students.size} student${SEL.students.size === 1 ? "" : "s"}`, "save-bulk-status", `
        <label>New status<select name="status">${["Active", "Transferred out", "Withdrawn", "Suspended", "On leave"].map((x) => opt(x, x, false)).join("")}</select></label>
        <p class="muted small">Only Active students count in attendance flags.</p>`));
    if (a === "bulk-logins") {
      b.disabled = true; const out = [];
      for (const id of SEL.students) {
        const st = A.students.find((x) => x.id === id); if (!st) continue;
        const prof = A.profiles.find((p) => p.student_id === id); const pw = newPassword();
        if (prof) await rpc("admin_set_password", { p_username: prof.username, p_password: pw });
        else await rpc("admin_upsert_login", { p_username: uStudent(st), p_password: pw, p_role: "student", p_student: id, p_teacher: null, p_display: `${st.last_name} ${st.first_name}`, p_reset: true });
        out.push(["student", prof?.username || uStudent(st), pw, `${st.last_name} ${st.first_name}`]);
      }
      downloadCsv(`ptu-passwords-${Date.now()}.csv`, [["Role", "Username", "Password", "Name"], ...out]);
      C.toast(`${out.length} passwords set; the list has been downloaded`); A = null; return C.render();
    }
    if (a === "bulk-delete") return confirmDialog(`Delete ${SEL.students.size} student${SEL.students.size === 1 ? "" : "s"}?`,
      `<p>Their logins and all their attendance marks are deleted too. This can't be undone.</p><p class="muted small">To keep their history, change their status to "Withdrawn" instead.</p>`, "do-bulk-delete", `Delete ${SEL.students.size}`);
    if (a === "bulk-t-logins") { b.disabled = true; await resetMany([...SEL.teachers].map((id) => A.profiles.find((p) => p.teacher_id === id)?.username).filter(Boolean)); return; }
    if (a === "bulk-t-delete") return confirmDialog(`Delete ${SEL.teachers.size} teacher${SEL.teachers.size === 1 ? "" : "s"}?`,
      `<p>Their logins are removed and they disappear from their registers. Lessons keep their time and room. This can't be undone.</p><p class="muted small">To hand their classes to someone else first, use Edit → Replace with another teacher.</p>`, "do-bulk-t-delete", `Delete ${SEL.teachers.size}`);
    if (a === "bulk-l-reset") { b.disabled = true; await resetMany([...SEL.logins]); return; }
    if (a === "bulk-l-delete") return confirmDialog(`Remove ${SEL.logins.size} login${SEL.logins.size === 1 ? "" : "s"}?`,
      `<p>These people can no longer sign in. Their students, teachers and attendance stay; you can create new logins for them later.</p>`, "do-bulk-l-delete", `Remove ${SEL.logins.size}`);
    if (a === "replace-teacher") {
      const t = A.teachers.find((x) => x.id === b.dataset.id);
      return openDialog(form(`Replace ${t.name}`, "save-replace", `<input type="hidden" name="from" value="${esc(t.id)}">
        <label>Give all of ${esc(t.name)}'s registers, groups and timetable lessons to<select name="to">${[...A.teachers].filter((x) => x.id !== t.id).sort((x, y) => x.name.localeCompare(y.name)).map((x) => opt(x.id, x.name, false)).join("")}</select></label>
        <label class="check"><input type="checkbox" name="del"> Then delete ${esc(t.name)} and their login</label>`));
    }
    if (a === "edit-login") {
      const p = A.profiles.find((x) => x.username === b.dataset.user);
      return openDialog(form(`Change login ${p.username}`, "save-login", `<input type="hidden" name="old" value="${esc(p.username)}">
        <label>Username<input name="username" required pattern="[a-z0-9][a-z0-9._\\-]*" value="${esc(p.username)}"></label>
        <label>Role<select name="role">${[["student", "Student"], ["teacher", "Teacher"], ["admin", "Administrator"]].map(([v, l]) => opt(v, l, v === p.role)).join("")}</select></label>
        <label>Teacher record <small class="muted">(for teachers and admins who also teach)</small><select name="teacher">${opt("", "— none —", !p.teacher_id)}${[...A.teachers].sort((x, y) => x.name.localeCompare(y.name)).map((t) => opt(t.id, t.name, t.id === p.teacher_id)).join("")}</select></label>
        <label>Student record <small class="muted">(for students)</small><select name="student">${opt("", "— none —", !p.student_id)}${[...A.students].sort((x, y) => x.group_code.localeCompare(y.group_code, undefined, { numeric: true }) || x.no - y.no).map((st) => opt(st.id, `${st.group_code} · ${st.no}. ${st.last_name} ${st.first_name}`, st.id === p.student_id)).join("")}</select></label>`));
    }
    if (a === "edit-student") return openDialog(studentForm(b.dataset.id));
    if (a === "edit-teacher") return openDialog(teacherForm(b.dataset.id));
    if (a === "edit-module") return openDialog(moduleForm(b.dataset.id));
    if (a === "edit-lesson") return openDialog(lessonForm(b.dataset.id));
    if (a === "edit-subject") return openDialog(subjectForm(b.dataset.id));
    if (a === "delete-lesson") return deleteLesson(b);
    if (a === "delete-lesson-go") {
      const l = (TT.get(ttKey()) || []).find((x) => x.id === b.dataset.id);
      const ids = await seriesIds(l, b.dataset.scope);
      for (let i = 0; i < ids.length; i += 200) await q(sb.from("lessons").update({ hidden: true, manual: true }).in("id", ids.slice(i, i + 200)));
      await logEdit(`Deleted ${ids.length} lesson${ids.length > 1 ? "s" : ""}`);
      TT.clear(); closeDialog(); C.toast(`Deleted ${ids.length} lesson${ids.length > 1 ? "s" : ""}`); return C.reload();
    }
    if (a === "restore-lesson") { await q(sb.from("lessons").update({ hidden: false }).eq("id", b.dataset.id)); TT.clear(); C.toast("Restored"); return C.reload(); }
    if (a === "tt-week") { C.S.prefs.admTW = isoAdd(C.S.prefs.admTW, Number(b.dataset.delta)); return C.render(); }
    if (a === "new-admin") return openDialog(form("Add administrator", "save-admin", `<label>Username<input name="username" required pattern="[a-z0-9][a-z0-9._\\-]*"></label><label>Name<input name="name" required></label>`));
    if (a === "reset-pw") { const pw = newPassword(); await rpc("admin_set_password", { p_username: b.dataset.user, p_password: pw }); return showPassword(b.dataset.user, pw); }
    if (a === "create-login") {
      const pw = newPassword();
      if (b.dataset.kind === "student") {
        const s = A.students.find((x) => x.id === b.dataset.id);
        const u = uStudent(s);
        await rpc("admin_upsert_login", { p_username: u, p_password: pw, p_role: "student", p_student: s.id, p_teacher: null, p_display: `${s.last_name} ${s.first_name}`, p_reset: true });
        showPassword(u, pw);
      } else {
        const t = A.teachers.find((x) => x.id === b.dataset.id);
        await rpc("admin_upsert_login", { p_username: t.id, p_password: pw, p_role: "teacher", p_student: null, p_teacher: t.id, p_display: t.name, p_reset: true });
        showPassword(t.id, pw);
      }
      A = null; return C.render();
    }
    if (a === "create-missing") {
      b.disabled = true;
      const have = new Set(A.profiles.flatMap((p) => [p.student_id, p.teacher_id]).filter(Boolean));
      const out = [];
      for (const t of A.teachers) if (!have.has(t.id)) { const pw = newPassword(); await rpc("admin_upsert_login", { p_username: t.id, p_password: pw, p_role: "teacher", p_student: null, p_teacher: t.id, p_display: t.name, p_reset: false }); out.push(["teacher", t.id, pw, t.name]); }
      for (const s of A.students) if (s.status === "Active" && !have.has(s.id)) { const u = `${s.group_code.toLowerCase()}-${String(s.no).padStart(2, "0")}`; const pw = newPassword(); await rpc("admin_upsert_login", { p_username: u, p_password: pw, p_role: "student", p_student: s.id, p_teacher: null, p_display: `${s.last_name} ${s.first_name}`, p_reset: false }); out.push(["student", u, pw, `${s.last_name} ${s.first_name}`]); }
      if (out.length) downloadCsv(`ptu-new-logins-${Date.now()}.csv`, [["Role", "Username", "Password", "Name"], ...out]);
      C.toast(out.length ? `${out.length} logins created; passwords downloaded` : "Everyone already has a login");
      A = null; return C.render();
    }
    if (a === "delete-login") {
      if (b.dataset.confirm !== "1") { b.dataset.confirm = "1"; b.textContent = "Tap again to remove"; return; }
      await rpc("admin_delete_login", { p_username: b.dataset.user }); C.toast("Login removed"); A = null; return C.render();
    }
    if (a === "delete-student" || a === "delete-teacher") {
      if (b.dataset.confirm !== "1") { b.dataset.confirm = "1"; b.textContent = "Tap again to delete (attendance is deleted too)"; return; }
      const table = a === "delete-student" ? "students" : "teachers";
      const prof = A.profiles.find((p) => p[a === "delete-student" ? "student_id" : "teacher_id"] === b.dataset.id);
      if (prof) await rpc("admin_delete_login", { p_username: prof.username });
      await q(sb.from(table).delete().eq("id", b.dataset.id));
      await logEdit(`Deleted ${table.slice(0, -1)} ${b.dataset.id}`);
      closeDialog(); C.toast("Deleted"); A = null; return C.reload();
    }
    if (a === "dl-pending") { const p = A.sec.pending_logins || []; return downloadCsv("ptu-new-logins.csv", [["Role", "Username", "Password", "Name"], ...p.map((l) => [l.role, l.username, l.password, l.name])]); }
    if (a === "clear-pending") { await q(sb.from("secrets").delete().eq("key", "pending_logins")); A = null; return C.render(); }
    if (a === "apply-import") return applyImport(b);
    if (a === "cancel-import") { pendingPlan = null; return C.render(); }
    if (a === "export-attendance") return exportAttendance(b);
    if (a === "export-students") return downloadCsv("ptu-students.csv", [["Group", "No.", "Last name", "First name", "Middle name", "Status", "Login"],
      ...A.students.map((s) => [s.group_code, s.no, s.last_name, s.first_name, s.middle_name, s.status, A.profiles.find((p) => p.student_id === s.id)?.username || ""])]);
    if (a === "load-marklog") {
      const { data, error } = await sb.from("marks_log").select("*").order("changed_at", { ascending: false }).limit(150);
      if (error) throw error;
      const who = new Map(A.profiles.map((p) => [p.user_id, p.display_name || p.username]));
      document.getElementById("marklog").innerHTML = `<div class="table-wrap"><table class="tbl"><thead><tr><th>When</th><th>Student</th><th>Change</th><th>By</th></tr></thead><tbody>${data.map((r) =>
        `<tr><td>${esc(new Date(r.changed_at).toLocaleString())}</td><td>${esc(r.student_id)}</td><td>${esc(r.old_code || "—")} → ${esc(r.new_code || "—")}</td><td>${esc(r.changed_by ? who.get(r.changed_by) || "?" : r.source === "excel" ? "Excel" : "system")}</td></tr>`).join("")}</tbody></table></div>`;
      return;
    }
  } catch (err) { C.toast(err.message || String(err), true); }
}

async function onSubmit(e) {
  const f = e.target.closest("form[data-admin-form]"); if (!f) return;
  e.preventDefault();
  const a = f.dataset.adminForm, v = Object.fromEntries(new FormData(f).entries()), sb = getClient();
  const btn = f.querySelector("button[type=submit]"); if (btn) btn.disabled = true;
  try {
    if (a === "save-student") {
      const row = { first_name: v.first_name.trim(), last_name: v.last_name.trim(), middle_name: v.middle_name?.trim() || null, status: v.status, notes: v.notes || null };
      if (hasV7()) row.ptu_id = v.ptu_id?.trim() || null;
      if (v.id) await q(sb.from("students").update(row).eq("id", v.id));
      else {
        const g = A.groups.find((x) => x.code === v.group_code);
        const id = `${v.group_code}|${Number(v.no)}`;
        if (A.students.some((s) => s.id === id)) throw new Error(`Group ${v.group_code} already has a student No. ${v.no}`);
        await q(sb.from("students").insert({ ...row, id, group_code: v.group_code, group_id: g.id, no: Number(v.no), programme: g.programme }));
        v.id = id;
      }
      await setContact(sb, "student", v.id, v.email);
      await logEdit(`${v.id ? "Edited" : "Added"} student ${v.last_name} ${v.first_name}`);
    } else if (a === "save-teacher") {
      const ids = v.lecturer_ids.split(",").map((x) => x.trim()).filter(Boolean);
      const id = v.id || v.username.trim().toLowerCase();
      if (!v.id && A.teachers.some((t) => t.id === id)) throw new Error("That username is taken");
      if (!ids.length) ids.push(id); // a timetable id is needed to put them on lessons
      await q(sb.from("teachers").upsert({ id, name: v.name.trim(), lecturer_ids: ids }));
      await setContact(sb, "teacher", id, v.email);
      const mods = [...f.querySelectorAll("input[name=mod]:checked")].map((x) => x.value);
      const grps = [...f.querySelectorAll("input[name=grp]:checked")].map((x) => x.value);
      await q(sb.from("module_teachers").delete().eq("teacher_id", id));
      if (mods.length) await q(sb.from("module_teachers").insert(mods.map((m) => ({ module_id: m, teacher_id: id }))));
      await q(sb.from("group_teachers").delete().eq("teacher_id", id));
      if (grps.length) await q(sb.from("group_teachers").insert(grps.map((g) => ({ group_id: g, teacher_id: id }))));
      if (!v.id) { const pw = newPassword(); await rpc("admin_upsert_login", { p_username: id, p_password: pw, p_role: "teacher", p_student: null, p_teacher: id, p_display: v.name.trim(), p_reset: false }); await logEdit(`Added teacher ${v.name}`); A = null; await C.reload(); return showPassword(id, pw); }
      await logEdit(`Edited teacher ${v.name}`);
    } else if (a === "save-module") {
      const tt = [...f.querySelector("select[name=tt]").selectedOptions].map((o) => o.value);
      const row = { name: v.name.trim(), code: v.code || null, leader: v.leader || null, planned: v.planned ? Number(v.planned) : null, timetable_modules: tt };
      if (v.orig) await q(sb.from("modules").update(row).eq("id", v.orig));
      else { const g = A.groups.find((x) => x.code === v.group_code); await q(sb.from("modules").insert({ ...row, id: v.id.trim(), group_id: g.id, group_code: g.code })); }
      await logEdit(`${v.orig ? "Edited" : "Added"} module ${v.orig || v.id}`);
    } else if (a === "save-admin") {
      const pw = newPassword();
      await rpc("admin_upsert_login", { p_username: v.username, p_password: pw, p_role: "admin", p_student: null, p_teacher: null, p_display: v.name, p_reset: false });
      A = null; C.render(); return showPassword(v.username, pw);
    } else if (a === "do-content-reset") {
      await setSiteContent({}); SC = siteContent(null); C.S.site = SC; await logEdit("Reset the sign-in page"); closeDialog(); C.toast("Back to the original sign-in page."); C.render();
    } else if (a === "save-content") {
      const c = siteContent(SC); const imgs = c.blocks.reduce((n, x) => n + (x.src?.length || 0) + (x.logoImg?.length || 0), 0) + c.bg.length;
      if (imgs > 1800000) throw new Error("The images together are too big. Remove one or use smaller images.");
      await setSiteContent(c); SC = c; C.S.site = c; await logEdit("Changed the sign-in page"); C.toast("Saved. The sign-in page is updated for everyone.");
    } else if (a === "save-mail") {
      const f2 = new FormData(f), on = (k) => f2.get(k) === "on";
      await rpc("set_mail_settings", { p: { enabled: on("enabled"), provider: f2.get("provider"), api_key: f2.get("api_key") || "", sender_email: f2.get("sender_email"), sender_name: f2.get("sender_name"), notify_students: on("notify_students"), notify_group_teachers: on("notify_group_teachers"), notify_all_teachers: on("notify_all_teachers"), extra_recipients: f2.get("extra_recipients"), site_url: f2.get("site_url") } });
      MAIL = null; await logEdit("Changed the e-mail alert settings"); C.toast("Saved");
    } else if (a === "save-settings") {
      let mapping; try { mapping = JSON.parse(v.mapping); } catch (x) { throw new Error("The mapping is not valid JSON: " + x.message); }
      const pctv = (x) => Number(x) / 100;
      await q(sb.from("settings").update({ warn_ua: pctv(v.warn_ua), at_risk: pctv(v.at_risk), meeting: pctv(v.meeting), include_aa: !!v.include_aa, institution: v.institution, semester: v.semester, mapping }).eq("id", 1));
      await logEdit("Changed settings");

    } else if (a === "save-group") {
      const row = { short: v.short.trim(), name: v.name.trim(), programme: v.programme.trim(), code: v.code.trim() || null, calendar: v.calendar, color: v.color };
      const id = v.id || "g_" + (row.code || row.short).toLowerCase().replace(/[^a-z0-9]+/g, "") + "_" + Date.now().toString(36);
      if (v.id) await q(sb.from("groups").update(row).eq("id", id)); else await q(sb.from("groups").insert({ ...row, id }));
      if (v.id && row.code) await q(sb.from("students").update({ group_code: row.code, programme: row.programme }).eq("group_id", id));
      const gt = [...f.querySelectorAll("input[name=gt]:checked")].map((x) => x.value);
      await q(sb.from("group_teachers").delete().eq("group_id", id));
      if (gt.length) await q(sb.from("group_teachers").insert(gt.map((t) => ({ group_id: id, teacher_id: t }))));
      await logEdit(`${v.id ? "Edited" : "Added"} group ${row.short} ${row.name}`); TT.clear();
    } else if (a === "save-bulk-move") {
      const g = A.groups.find((x) => x.id === v.group);
      let no = Math.max(0, ...A.students.filter((x) => x.group_id === g.id).map((x) => x.no));
      for (const id of SEL.students) {
        const st = A.students.find((x) => x.id === id); if (!st || st.group_id === g.id) continue;
        no += 1; const nid = `${g.code}|${no}`;
        await q(sb.from("students").update({ id: nid, group_code: g.code, group_id: g.id, no, programme: g.programme }).eq("id", id));
        const prof = A.profiles.find((p) => p.student_id === id);
        if (prof && prof.username === uStudent(st.group_code, st.no) && !A.profiles.some((p) => p.username === uStudent(g.code, no))) await rpc("admin_rename_login", { p_old: prof.username, p_new: uStudent(g.code, no) });
      }
      await logEdit(`Moved ${SEL.students.size} students to group ${g.code}`); SEL.students.clear();
    } else if (a === "save-bulk-status") {
      const ids = [...SEL.students];
      for (let i = 0; i < ids.length; i += 200) await q(sb.from("students").update({ status: v.status }).in("id", ids.slice(i, i + 200)));
      await logEdit(`Set ${ids.length} students to ${v.status}`); SEL.students.clear();
    } else if (a === "do-bulk-delete") {
      for (const id of SEL.students) { const prof = A.profiles.find((p) => p.student_id === id); if (prof) await rpc("admin_delete_login", { p_username: prof.username }); }
      const ids = [...SEL.students];
      for (let i = 0; i < ids.length; i += 200) await q(sb.from("students").delete().in("id", ids.slice(i, i + 200)));
      await logEdit(`Deleted ${ids.length} students`); SEL.students.clear();
    } else if (a === "do-bulk-t-delete") {
      for (const id of SEL.teachers) { const prof = A.profiles.find((p) => p.teacher_id === id); if (prof && prof.role === "teacher") await rpc("admin_delete_login", { p_username: prof.username }); }
      const ids = [...SEL.teachers];
      await q(sb.from("teachers").delete().in("id", ids));
      await logEdit(`Deleted ${ids.length} teachers`); SEL.teachers.clear();
    } else if (a === "do-bulk-l-delete") {
      for (const u of SEL.logins) await rpc("admin_delete_login", { p_username: u });
      await logEdit(`Removed ${SEL.logins.size} logins`); SEL.logins.clear();
    } else if (a === "save-replace") {
      const n = await rpc("admin_replace_teacher", { p_from: v.from, p_to: v.to, p_delete_old: !!v.del });
      await logEdit(`Replaced ${v.from} with ${v.to} (${n} lessons)`); TT.clear();
    } else if (a === "save-login") {
      if (v.username !== v.old) await rpc("admin_rename_login", { p_old: v.old, p_new: v.username });
      await rpc("admin_set_role", { p_username: v.username, p_role: v.role, p_student: v.student || null, p_teacher: v.teacher || null });
      await logEdit(`Changed login ${v.old}`);
    } else if (a === "save-lesson") {
      await saveLesson(f, v);
    } else if (a === "save-subject") {
      const row = { name: v.name.trim(), short: v.short || null, code: v.code || null, tint: v.tint, ink: v.ink, edge: v.edge };
      const id = v.id || "m_" + v.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 40) + "_" + Date.now().toString(36);
      await q(v.id ? sb.from("tt_modules").update(row).eq("id", id) : sb.from("tt_modules").insert({ ...row, id }));
      await logEdit(`${v.id ? "Edited" : "Added"} subject ${row.name}`);
    }
    closeDialog(); C.toast("Saved"); A = null; await C.reload();
  } catch (err) { C.toast(err.message || String(err), true); if (btn) btn.disabled = false; }
}

function onChange(e) {
  const el = e.target;
  if (el.dataset.sel) { SEL[el.dataset.sel][el.checked ? "add" : "delete"](el.value); return C.render(); }
  if (el.dataset.selAll) { const ids = el.dataset.ids ? el.dataset.ids.split("\n") : []; ids.forEach((i) => SEL[el.dataset.selAll][el.checked ? "add" : "delete"](i)); return C.render(); }
  if (el.dataset.adminFile) return handleFile(el);
  if ("adminIds" in el.dataset) return idsFile(el);
  if (el.dataset.idsPick !== undefined && IDS?.rows) { IDS.rows[Number(el.dataset.idsPick)].pick = el.value; IDS.rows[Number(el.dataset.idsPick)].close = false; return C.render(); }
  if ("adminBg" in el.dataset) { const file = el.files[0]; if (!file) return; return shrinkImage(file).then((d) => { SC.bg = d; C.render(); }).catch((x) => C.toast(x.message, true)); }
  if ("adminImg" in el.dataset) { const file = el.files[0]; if (!file) return; return shrinkImage(file, el.dataset.k === "logoImg" ? 300 : 900, true).then((d) => { SC.blocks.find((x) => x.id === el.dataset.b)[el.dataset.k] = d; C.render(); }).catch((x) => C.toast(x.message, true)); }
  if (SC && el.closest("#content-form") && (el.dataset.b || el.dataset.g) && (el.tagName === "SELECT" || el.type === "checkbox")) return editField(el);
  if (el.dataset.admin === "marks-policy" && pendingPlan) {
    const p = pendingPlan; planImport(getClient(), p.ds, { marksPolicy: el.value }).then((np) => { pendingPlan = Object.assign(np, { fileName: p.fileName, kind: p.kind }); C.render(); });
  }
  if (el.dataset.adminPref) { C.S.prefs[el.dataset.adminPref] = el.dataset.adminPref === "admTW" ? monday(el.value) : el.value; C.render(); }
  if (el.dataset.admin === "group-code" ) { const no = el.form?.querySelector("input[name=no]"); if (no) no.value = nextNo(el.value); }
}

export function bindAdmin(app) {
  app.addEventListener("click", onClick);
  app.addEventListener("submit", onSubmit);
  app.addEventListener("change", onChange);
  let pan = null;
  app.addEventListener("pointerdown", (e) => {
    const h = SC && e.target.closest("#content-preview .login-hero.has-bg"); if (!h || e.button) return;
    pan = { x: e.clientX, y: e.clientY, bx: Number(SC.bgDx), by: Number(SC.bgDy), r: h.getBoundingClientRect(), h }; h.classList.add("dragging"); h.setPointerCapture?.(e.pointerId); e.preventDefault();
  });
  app.addEventListener("pointermove", (e) => {
    if (!pan) return;
    SC.bgDx = Math.round(Math.min(100, Math.max(-100, pan.bx + (e.clientX - pan.x) / pan.r.width * 100))); SC.bgDy = Math.round(Math.min(100, Math.max(-100, pan.by + (e.clientY - pan.y) / pan.r.height * 100)));
    for (const [k2, v] of [["bgDx", SC.bgDx], ["bgDy", SC.bgDy]]) { const inp = document.querySelector(`[data-g=${k2}]`); if (inp) inp.value = v; }
    const im = document.querySelector("#content-preview .hero-bg"); if (im) im.style.transform = `translate(${SC.bgDx}%,${SC.bgDy}%) scale(${Number(SC.bgZoom) / 100})`;
    for (const [id, v] of [["bgx-out", SC.bgDx], ["bgy-out", SC.bgDy]]) { const o = document.getElementById(id); if (o) o.textContent = v; }
  });
  const endPan = () => { if (pan) { pan.h.classList.remove("dragging"); pan = null; } };
  app.addEventListener("pointerup", endPan); app.addEventListener("pointercancel", endPan);
  let dragId = null;
  app.addEventListener("dragstart", (e) => { const g = e.target.closest("[data-drag]"); if (!g) return; dragId = g.dataset.drag; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragId); });
  app.addEventListener("dragover", (e) => { const c = dragId && e.target.closest("[data-card]"); if (!c) return; e.preventDefault(); document.querySelectorAll(".blk-card.drop").forEach((x) => x.classList.remove("drop")); c.classList.add("drop"); });
  app.addEventListener("drop", (e) => { const c = dragId && e.target.closest("[data-card]"); if (!c) return; e.preventDefault(); const to = SC.blocks.findIndex((x) => x.id === c.dataset.card); const id = dragId; dragId = null; moveBlock(id, to); });
  app.addEventListener("dragend", () => { dragId = null; document.querySelectorAll(".blk-card.drop").forEach((x) => x.classList.remove("drop")); });
  app.addEventListener("input", (e) => {
    const el = e.target;
    if (SC && el.closest("#content-form") && (el.dataset.b || el.dataset.g) && el.tagName !== "SELECT" && el.type !== "checkbox" && el.type !== "file") return editField(el);
    if (el.dataset.adminPref && el.type === "search") {
      clearTimeout(bindAdmin.t);
      bindAdmin.t = setTimeout(() => { C.S.prefs[el.dataset.adminPref] = el.value; const pos = el.selectionStart; C.render(); const n = document.querySelector(`[data-admin-pref="${el.dataset.adminPref}"]`); n?.focus(); n?.setSelectionRange(pos, pos); }, 250);
    }
  });
}
