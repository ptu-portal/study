// Live mode: data comes from Supabase (Postgres + row-level security).
// The database decides what each signed-in person may read or change; this file only
// asks for data and shapes it like the static bundles so every screen works the same.

const CODE_TO_CHAR = { P: "P", AA: "A", UA: "U" };
export const CHAR_TO_CODE = { P: "P", A: "AA", U: "UA" };
let sb = null, cfg = null;

export const getClient = () => sb;

export async function teacherAllModules() {
  const { data, error } = await sb.rpc("teacher_all_modules"); if (error) throw error; return data;
}
export async function teacherAddModule(id) { const { error } = await sb.rpc("teacher_add_module", { p_module: id }); if (error) throw error; }
export async function moveOptions(id, date) { const { data, error } = await sb.rpc("lesson_move_options", { p_lesson: id, p_date: date }); if (error) throw error; return data; }
export async function moveLesson(id, date, start, room, note) { const { error } = await sb.rpc("move_lesson", { p_lesson: id, p_date: date, p_start: start, p_room: room, p_note: note || null }); if (error) throw error; }
export async function undoMove(id) { const { error } = await sb.rpc("undo_move_lesson", { p_lesson: id }); if (error) throw error; }
export async function addSession(module, date, time, type) { const { data, error } = await sb.rpc("teacher_add_session", { p_module: module, p_date: date, p_time: time, p_type: type || null }); if (error) throw error; return data; }
export async function staffChanges() { const { data, error } = await sb.rpc("staff_lesson_changes"); if (error) throw error; return data || []; }
export async function teacherRemoveModule(id) { const { error } = await sb.rpc("teacher_remove_module", { p_module: id }); if (error) throw error; }

// Wording and look of the sign-in page. The admin can change all of it (Admin > Settings > Sign-in page).
export const SITE_ICONS = ["calendar", "check", "lock", "clock", "pin", "user", "users", "home", "briefcase", "alert", "list", "search", "bell", "book", "mail", "phone"];
export const BLOCK_TYPES = { brand: "Logo and names", headline: "Headline", lines: "Lines with icons", text: "Text", image: "Image", link: "Button or link", spacer: "Space" };
export const SITE_DEFAULTS = {
  blocks: [
    { id: "brand", type: "brand", show: true, name: "PTU Portal", institution: "Pharmaceutical Technical University", logo: true, logoImg: "" },
    { id: "headline", type: "headline", show: true, text: "Where your next class is, and how your attendance is going.", size: "m" },
    { id: "lines", type: "lines", show: true, items: [
      { icon: "calendar", text: "Your week: times, rooms and teachers", show: true },
      { icon: "check", text: "Every lesson's mark, with an early warning before it becomes a problem", show: true },
      { icon: "lock", text: "Only you, your teachers and the Academic Office can see your attendance", show: true }] },
  ],
  color: "#145a47", accent: "#c98a12", bg: "", tint: 70, bgDx: 0, bgDy: 0, bgZoom: 100, valign: "middle",
  formTitle: "Sign in", hint: "Students sign in with their group and number (for example 308-01). Your login details come from the Academic Office.",
};
const HEX = /^#[0-9a-f]{6}$/i, IMG = /^data:image\/(jpeg|png|webp);base64,/;
const num = (v, lo, hi, d) => (v !== "" && v != null && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
const pick = (v, list, d) => (list.includes(v) ? v : d);
const txt = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const safeUrl = (u) => { u = txt(u, 300); return /^(https:\/\/|http:\/\/|mailto:|tel:|#)/i.test(u) ? u : ""; };
function cleanBlock(b, i) {
  if (!b || typeof b !== "object" || !(b.type in BLOCK_TYPES)) return null;
  const o = { id: /^[a-z0-9]{1,12}$/i.test(b.id) ? b.id : "x" + i, type: b.type, show: b.show !== false, align: pick(b.align, ["left", "center", "right"], "left"), dx: num(b.dx, -400, 400, 0), dy: num(b.dy, -400, 400, 0) };
  if (b.type === "brand") Object.assign(o, { name: txt(b.name, 40), institution: txt(b.institution, 80), logo: b.logo !== false, logoImg: IMG.test(b.logoImg) ? b.logoImg : "" });
  if (b.type === "headline") Object.assign(o, { text: txt(b.text, 140), size: pick(b.size, ["s", "m", "l"], "m") });
  if (b.type === "lines") o.items = (Array.isArray(b.items) ? b.items : []).slice(0, 8).map((x) => ({ icon: pick(x?.icon, SITE_ICONS, "check"), text: txt(x?.text, 140), show: x?.show !== false }));
  if (b.type === "text") o.text = txt(b.text, 600);
  if (b.type === "image") Object.assign(o, { src: IMG.test(b.src) ? b.src : "", alt: txt(b.alt, 100), size: pick(b.size, ["s", "m", "l"], "m") });
  if (b.type === "link") Object.assign(o, { label: txt(b.label, 60), url: safeUrl(b.url), style: pick(b.style, ["solid", "outline"], "solid") });
  if (b.type === "spacer") o.size = pick(b.size, ["s", "m", "l"], "m");
  return o;
}
export function siteContent(raw) {
  const r = raw && typeof raw === "object" ? raw : {}, d = SITE_DEFAULTS;
  let blocks;
  if (Array.isArray(r.blocks)) blocks = r.blocks.slice(0, 20).map(cleanBlock).filter(Boolean);
  else { // first version of the page stored name / institution / headline / lines directly
    blocks = JSON.parse(JSON.stringify(d.blocks));
    if (txt(r.name, 40)) blocks[0].name = txt(r.name, 40);
    if (txt(r.institution, 80)) blocks[0].institution = txt(r.institution, 80);
    if (txt(r.headline, 140)) blocks[1].text = txt(r.headline, 140);
    if (Array.isArray(r.lines)) blocks[2].items.forEach((it, i) => { if (txt(r.lines[i], 140)) it.text = txt(r.lines[i], 140); });
    blocks = blocks.map(cleanBlock);
  }
  const seen = new Set(); blocks.forEach((b, i) => { while (seen.has(b.id)) b.id = "x" + i + Math.floor(Math.random() * 1000); seen.add(b.id); });
  return {
    blocks, color: HEX.test(r.color) ? r.color : d.color, accent: HEX.test(r.accent) ? r.accent : d.accent,
    bg: IMG.test(r.bg) ? r.bg : "", tint: Number.isFinite(Number(r.tint)) ? Math.min(100, Math.max(0, Number(r.tint))) : d.tint,
    bgDx: num(r.bgDx, -100, 100, 0), bgDy: num(r.bgDy, -100, 100, 0), bgZoom: num(r.bgZoom, 30, 300, 100),
    valign: pick(r.valign, ["top", "middle", "bottom"], d.valign),
    formTitle: typeof r.formTitle === "string" ? txt(r.formTitle, 40) : d.formTitle, hint: typeof r.hint === "string" ? txt(r.hint, 300) : d.hint,
  };
}
export async function getSiteContent() {
  try { const { data, error } = await sb.rpc("site_content"); if (error) throw error; return siteContent(data); } catch { return siteContent(null); }
}
export async function setSiteContent(c) { const { error } = await sb.rpc("set_site_content", { p_content: c }); if (error) throw error; }

export function initLive(meta) {
  cfg = meta.supabase;
  // eslint-disable-next-line no-undef
  sb = window.supabase.createClient(cfg.url, cfg.anonKey, {
    db: { schema: "portal" },
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "ptu.live.auth" },
  });
  return sb;
}

const emailFor = (username) => `${username.trim().toLowerCase()}@${cfg.emailDomain || "ptu-portal.local"}`;

export async function liveLogin(username, password, remember) {
  const { error } = await sb.auth.signInWithPassword({ email: emailFor(username), password });
  if (error) throw new Error("bad");
  localStorage.setItem("ptu.remember", remember ? "1" : "0");
  sessionStorage.setItem("ptu.alive", "1");
}

export async function liveHasSession() {
  const { data } = await sb.auth.getSession();
  if (!data.session) return false;
  if (localStorage.getItem("ptu.remember") === "0" && !sessionStorage.getItem("ptu.alive")) {
    await sb.auth.signOut(); // "keep me signed in" was off and the browser was closed
    return false;
  }
  return true;
}

export async function liveLogout() { try { await sb.auth.signOut(); } catch { /* offline */ } }

export async function changePassword(pw) {
  const { error } = await sb.auth.updateUser({ password: pw });
  if (error) throw error;
}

async function all(table, select = "*", build = (q) => q) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(sb.from(table).select(select)).range(from, from + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

export function computeStats(marks, sessions, planned, settings, status) {
  let P = 0, AA = 0, UA = 0, rec = 0;
  sessions.forEach((s, i) => {
    if (s.status) return;
    const m = marks[i];
    if (m === "P") P++; else if (m === "A") AA++; else if (m === "U") UA++;
    if (m && m !== ".") rec++;
  });
  const den = planned || sessions.filter((s) => !s.status).length || 1;
  const absence = settings.includeAA ? UA + AA : UA;
  const st = { P, AA, UA, rec, planned: planned || den, presentPct: P / den, uaPct: UA / den, absPct: (UA + AA) / den, flagPct: absence / den };
  st.flag = status !== "Active" ? "Inactive" : rec === 0 ? "No data" : st.flagPct >= settings.meeting ? "MEETING"
    : st.flagPct > settings.atRisk ? "AT RISK" : st.uaPct > settings.warnUA ? "WARNING" : "OK";
  st.recPct = rec ? P / rec : null;
  return st;
}

export async function loadLive() {
  const { data: { user } } = await sb.auth.getUser();
  if (!user) throw new Error("signed out");
  const { data: prof, error } = await sb.from("profiles").select("*").eq("user_id", user.id).single();
  if (error || !prof) throw new Error("This login has no portal profile. Contact the Academic Office.");

  const [settingsRows, weeks, notes, groups, teachers, ttMods, lessons, modules, modTeachers, sessions, students, groupTeachers] = await Promise.all([
    all("settings"), all("calendar_weeks"), all("calendar_notes"), all("groups"), all("teachers"), all("tt_modules"),
    all("lessons", "*", (q) => q.eq("hidden", false).order("date").order("start_min")), all("modules"), all("module_teachers"),
    all("sessions", "*", (q) => q.order("module_id").order("seq")), all("students"), all("group_teachers"),
  ]);
  const st = settingsRows[0] || {};
  const settings = { warnUA: Number(st.warn_ua ?? 0.1), atRisk: Number(st.at_risk ?? 0.2), meeting: Number(st.meeting ?? 0.5), includeAA: st.include_aa ?? true, actions: st.actions || {} };

  const calendar = { notes: notes.map((n) => ({ wc: n.wc, text: n.text })) };
  for (const w of weeks) (calendar[w.calendar] ||= []).push({ wc: w.wc, label: w.label });

  const lecturers = {};
  for (const t of teachers) for (const lid of t.lecturer_ids || []) lecturers[lid] = t.name;
  const teacherName = Object.fromEntries(teachers.map((t) => [t.id, t.name]));

  const ttGroups = {};
  for (const g of groups) ttGroups[g.id] = { id: g.id, name: g.name, programme: g.programme, short: g.short, color: g.color, calendar: g.calendar, attGroup: g.code, sessions: [] };
  for (const l of lessons) ttGroups[l.group_id]?.sessions.push([l.date, l.start_min, l.end_min, l.module_id, l.type, l.lecturer_ids || [], l.room, l.week_type, l.week_label, l.id,
    l.moved_from ? { from: l.moved_from, at: l.moved_at, by: l.moved_by, note: l.move_note } : null]);
  const ttModules = Object.fromEntries(ttMods.map((m) => [m.id, m]));

  // marks: students & teachers load everything they can see; admin loads per module on demand
  const marksBySession = new Map();
  const loadAllMarks = prof.role !== "admin";
  if (loadAllMarks) {
    const marks = await all("marks", "session_id,student_id,code");
    for (const m of marks) {
      if (!marksBySession.has(m.session_id)) marksBySession.set(m.session_id, new Map());
      marksBySession.get(m.session_id).set(m.student_id, m.code);
    }
  }
  let statsRows = [];
  if (!loadAllMarks) statsRows = await all("student_module_stats");
  const statsMap = new Map(statsRows.map((r) => [`${r.module_id}|${r.student_id}`, r]));

  const studentById = Object.fromEntries(students.map((s) => [s.id, s]));
  const sessByModule = {};
  for (const s of sessions) (sessByModule[s.module_id] ||= []).push({ id: s.id, seq: s.seq, wk: s.wk, tw: s.tw, date: s.date, day: s.day, time: s.time, type: s.type, status: s.status, webOnly: s.web_only });
  // lessons added on the website go in date order among the register's lessons
  for (const list of Object.values(sessByModule)) {
    const extra = list.filter((x) => x.webOnly); if (!extra.length) continue;
    const base = list.filter((x) => !x.webOnly);
    for (const e of extra.sort((a, b) => (a.date || "").localeCompare(b.date || ""))) {
      const at = base.findIndex((x) => x.date && e.date && x.date > e.date);
      base.splice(at < 0 ? base.length : at, 0, e);
    }
    list.splice(0, list.length, ...base);
  }
  const modTeacherNames = {};
  for (const mt of modTeachers) (modTeacherNames[mt.module_id] ||= []).push(teacherName[mt.teacher_id] || mt.teacher_id);

  const attendance = modules.map((m) => {
    const sess = sessByModule[m.id] || [];
    const studs = students.filter((s) => s.group_id === m.group_id).sort((a, b) => a.no - b.no);
    const mod = {
      sheet: m.id, group: m.group_code, programme: ttGroups[m.group_id]?.programme, code: m.code, name: m.name, leader: m.leader,
      teachers: (modTeacherNames[m.id] || []).sort(), planned: m.planned || sess.filter((s) => !s.status).length, sessions: sess,
      selfAdded: prof.role === "teacher" && modTeachers.some((x) => x.module_id === m.id && x.teacher_id === prof.teacher_id && x.self_added),
      timetableGroup: m.group_id, ttModules: m.timetable_modules || [], marksLoaded: loadAllMarks, editable: prof.role === "admin" || (prof.role === "teacher" && (modTeacherNames[m.id] || []).includes(teacherName[prof.teacher_id])),
    };
    const rows = studs.map((s) => {
      const marks = sess.map((se) => CODE_TO_CHAR[marksBySession.get(se.id)?.get(s.id)] || ".").join("");
      let stats = computeStats(marks, sess, mod.planned, settings, s.status);
      if (!loadAllMarks) {
        const r = statsMap.get(`${m.id}|${s.id}`);
        if (r) stats = statsFromCounts(r, mod, settings, s.status);
      }
      return { key: s.id, no: s.no, first: s.first_name, last: s.last_name, middle: s.middle_name, status: s.status, marks, stats };
    });
    if (prof.role === "student") mod.me = rows.find((r) => r.key === prof.student_id) || { marks: "", stats: computeStats("", [], 0, settings, "Active") };
    else mod.students = rows;
    return mod;
  });

  const base = { v: 1, live: true, generated: new Date().toLocaleString(), settings, username: prof.username, role: prof.role, calendar,
    timetable: { groups: ttGroups, modules: ttModules, lecturers } };
  if (prof.role === "student") {
    const s = studentById[prof.student_id] || {};
    return { ...base, attendance: attendance.filter((m) => m.me && m.timetableGroup === s.group_id),
      user: { name: `${s.last_name || ""} ${s.first_name || ""}`.trim() || prof.display_name, first: s.first_name, last: s.last_name, middle: s.middle_name,
        group: s.group_code, no: s.no, programme: s.programme, level: s.level, status: s.status, timetableGroup: s.group_id } };
  }
  if (prof.role === "teacher") {
    const t = teachers.find((x) => x.id === prof.teacher_id) || {};
    return { ...base, attendance, user: { name: t.name || prof.display_name, lecturerIds: t.lecturer_ids || [] } };
  }
  const tGroups = {}, tSheets = {};
  for (const gt of groupTeachers) (tGroups[gt.teacher_id] ||= []).push(gt.group_id);
  for (const mt of modTeachers) (tSheets[mt.teacher_id] ||= []).push(mt.module_id);
  return { ...base, attendance, user: { name: prof.display_name || "Academic Administration" },
    teachers: teachers.map((t) => ({ name: t.name, ids: t.lecturer_ids || [], groups: tGroups[t.id] || [], sheets: tSheets[t.id] || [] })).sort((a, b) => a.name.localeCompare(b.name)) };
}

function statsFromCounts(r, mod, settings, status) {
  const P = Number(r.p), AA = Number(r.aa), UA = Number(r.ua), rec = P + AA + UA;
  const den = mod.planned || 1, absence = settings.includeAA ? UA + AA : UA;
  const st = { P, AA, UA, rec, planned: den, presentPct: P / den, uaPct: UA / den, absPct: (UA + AA) / den, flagPct: absence / den };
  st.flag = status !== "Active" ? "Inactive" : rec === 0 ? "No data" : st.flagPct >= settings.meeting ? "MEETING"
    : st.flagPct > settings.atRisk ? "AT RISK" : st.uaPct > settings.warnUA ? "WARNING" : "OK";
  st.recPct = rec ? P / rec : null;
  return st;
}

export async function loadModuleMarks(mod, settings) {
  if (mod.marksLoaded) return;
  const ids = mod.sessions.map((s) => s.id);
  const map = new Map();
  for (let i = 0; i < ids.length; i += 150) {
    const rows = await all("marks", "session_id,student_id,code", (q) => q.in("session_id", ids.slice(i, i + 150)));
    for (const r of rows) map.set(`${r.session_id}|${r.student_id}`, r.code);
  }
  for (const row of mod.students || []) {
    row.marks = mod.sessions.map((s) => CODE_TO_CHAR[map.get(`${s.id}|${row.key}`)] || ".").join("");
    row.stats = computeStats(row.marks, mod.sessions, mod.planned, settings, row.status);
  }
  mod.marksLoaded = true;
}

// changes: [{studentId, code: "P"|"AA"|"UA"|null}]
export async function saveSession(mod, idx, changes, status, settings) {
  const sess = mod.sessions[idx];
  if ((status || null) !== (sess.status || null)) {
    const { error } = await sb.from("sessions").update({ status: status || null }).eq("id", sess.id);
    if (error) throw error;
    sess.status = status || null;
  }
  const ups = changes.filter((c) => c.code).map((c) => ({ session_id: sess.id, student_id: c.studentId, code: c.code, source: "web" }));
  const dels = changes.filter((c) => !c.code).map((c) => c.studentId);
  if (ups.length) {
    const { error } = await sb.from("marks").upsert(ups, { onConflict: "session_id,student_id" });
    if (error) throw error;
  }
  if (dels.length) {
    const { error } = await sb.from("marks").delete().eq("session_id", sess.id).in("student_id", dels);
    if (error) throw error;
  }
  for (const c of changes) {
    const row = mod.students.find((r) => r.key === c.studentId);
    if (!row) continue;
    const arr = row.marks.split("");
    arr[idx] = c.code ? CODE_TO_CHAR[c.code] : ".";
    row.marks = arr.join("");
  }
  for (const row of mod.students) row.stats = computeStats(row.marks, mod.sessions, mod.planned, settings, row.status);
}
