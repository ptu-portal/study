// Spreadsheet / JSON importers shared by the admin panel (browser) and the OneDrive sync job (Node).
// Input: ExcelJS workbooks or the timetable-builder JSON. Output: plain rows for the portal tables.
// No DOM and no network here, so the same code runs in both places.

export const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const EXCLUDED = ["Cancelled", "Public holiday", "Rescheduled"];

// ------------------------------------------------------------------ cell helpers
export function cellValue(v) {
  if (v == null) return null;
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    if ("result" in v) return cellValue(v.result);
    if ("formula" in v || "sharedFormula" in v) return null;
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join("");
    if ("text" in v) return v.text;
    if ("error" in v) return null;
    return null;
  }
  return v;
}

export function clean(v) {
  v = cellValue(v);
  if (v == null) return null;
  if (typeof v === "string") { const s = v.replace(/\s+/g, " ").trim(); return s || null; }
  return v;
}

const pad = (n) => String(n).padStart(2, "0");
export function iso(v) {
  v = cellValue(v);
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === "number" && v > 30000 && v < 80000) { // Excel serial date
    const d = new Date(Date.UTC(1899, 11, 30) + v * 86400000);
    return iso(d);
  }
  if (typeof v === "string") {
    const s = v.trim();
    let m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})$/);
    if (m) { const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); return `${y}-${pad(m[2])}-${pad(m[1])}`; }
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  return null;
}

const addDaysISO = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const weekdayISO = (s) => (new Date(s + "T00:00:00Z").getUTCDay() + 6) % 7;

/** All rows of a worksheet as 0-based arrays of raw ExcelJS values (index 0 = column A). */
export function sheetRows(ws) {
  const out = [];
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    const vals = row.values; // 1-based
    out[n - 1] = Array.isArray(vals) ? vals.slice(1).map((x) => (x === undefined ? null : x)) : [];
  });
  for (let i = 0; i < out.length; i++) if (!out[i]) out[i] = [];
  return out;
}

export function asciiSlug(text) {
  return String(text).replace(/['’`]/g, "").normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");
}

export function normTeacher(name, mapping) {
  name = clean(name);
  if (!name || typeof name !== "string") return null;
  name = name.replace(/^(dr\.?|prof\.?)\s*/i, "").trim();
  name = (mapping.teacherAliases || {})[name] || name;
  if ((mapping.notATeacher || []).includes(name)) return null;
  return name;
}
const splitPeople = (t, mapping) => String(clean(t) || "").split(/[;&,]/).map((x) => normTeacher(x, mapping)).filter(Boolean);

function hueColors(key) {
  let h = 0; for (const c of key) h = (h * 31 + c.charCodeAt(0)) % 360;
  return { tint: `hsl(${h} 60% 93%)`, ink: `hsl(${h} 55% 28%)`, edge: `hsl(${h} 50% 50%)` };
}
function shortName(name) {
  if (!name) return name;
  if (name.toLowerCase() === "tutoring hour") return "Tutoring";
  return name.length <= 22 ? name : name.replace(/\s+(and|&|of|for|in|to)\s+/g, " ").slice(0, 22).trim() + "…";
}

// ------------------------------------------------------------------ timetable: workbook export (__SOURCE_SCHEDULE)
export function parseTimetableWorkbook(wb, json = null) {
  const ws = wb.getWorksheet("__SOURCE_SCHEDULE");
  if (!ws) throw new Error("This workbook has no __SOURCE_SCHEDULE sheet. Upload the timetable export (.xlsx) or the timetable JSON.");
  const rows = sheetRows(ws);
  const header = rows[0].map(clean);
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  for (const need of ["Block ID", "Group ID", "Date", "Start Min", "End Min", "Module ID", "Module Name"]) if (!(need in col)) throw new Error(`Timetable sheet is missing the "${need}" column`);
  const jMods = Object.fromEntries((json?.modules || []).map((m) => [m.id, m]));
  const jProgs = Object.fromEntries((json?.programmes || []).map((p) => [p.id, p]));

  const shorts = {};
  const fac = wb.getWorksheet("FACULTIES");
  if (fac) for (const r of sheetRows(fac).slice(4)) if (clean(r[0]) && clean(r[1])) shorts[clean(r[0])] = clean(r[1]);
  const lecturers = {};
  const lec = wb.getWorksheet("LECTURERS");
  if (lec) for (const r of sheetRows(lec).slice(4)) if (clean(r[1]) && clean(r[2])) lecturers[String(clean(r[2]))] = clean(r[1]);
  for (const l of json?.lecturers || []) if (!(l.id in lecturers)) lecturers[l.id] = l.name;

  const groups = {}, modules = {}, lessons = [];
  for (const r of rows.slice(1)) {
    const bid = clean(r[col["Block ID"]]);
    if (!bid) continue;
    const g = clean(r[col["Group ID"]]), progId = clean(r[col["Programme ID"]]), progName = clean(r[col["Programme"]]);
    if (!groups[g]) {
      const jp = jProgs[progId] || {};
      groups[g] = { id: g, name: clean(r[col["Group"]]), programmeId: progId, programme: progName, short: shorts[progName] || jp.short || progName, color: jp.color || hueColors(String(progId)).edge };
    }
    const mid = clean(r[col["Module ID"]]), mname = clean(r[col["Module Name"]]);
    if (!modules[mid]) {
      const jm = jMods[mid];
      modules[mid] = { id: mid, name: mname, short: (jm && clean(jm.name) === mname ? jm.short : null) || shortName(mname), code: jm?.code || null,
        ...(jm?.tint ? { tint: jm.tint, ink: jm.ink, edge: jm.edge } : hueColors(String(mid))) };
    }
    const date = iso(r[col["Date"]]), s = Number(clean(r[col["Start Min"]]));
    lessons.push({ id: `${bid}:${date}:${s}`, group_id: g, date, start_min: s, end_min: Number(clean(r[col["End Min"]])), module_id: mid,
      type: clean(r[col["Type"]]), lecturer_ids: String(clean(r[col["Lecturer IDs"]]) || "").split("|").map((x) => x.trim()).filter(Boolean),
      room: clean(r[col["Room"]]) != null ? String(clean(r[col["Room"]])) : null, week_type: clean(r[col["Week Type"]]) || "Teaching", week_label: clean(r[col["Week Label"]]) });
  }
  return { source: "timetable-xlsx", groups, modules, lecturers, lessons };
}

// ------------------------------------------------------------------ timetable: builder JSON
// Expands each weekly block into dated lessons. Week list = the programme's own weeks
// (progWeeks) or the global weeks; programme start date or semStart is week 0's Monday.
// "all" = every non-holiday week except a final exam week; "custom" = the listed weeks;
// "everyN" = every n-th non-holiday week.
export function parseTimetableJson(d) {
  if (!d || !Array.isArray(d.blocks) || !Array.isArray(d.programmes)) throw new Error("This doesn't look like a timetable JSON (no programmes/blocks).");
  const progOf = {}, groups = {}, modules = {}, lecturers = {}, rooms = {};
  for (const p of d.programmes) for (const g of p.groups || []) {
    progOf[g.id] = p;
    groups[g.id] = { id: g.id, name: g.name, programmeId: p.id, programme: p.name, short: p.short || p.name, color: p.color || hueColors(p.id).edge };
  }
  for (const m of d.modules || []) modules[m.id] = { id: m.id, name: m.name, short: m.short || shortName(m.name), code: m.code || null, ...(m.tint ? { tint: m.tint, ink: m.ink, edge: m.edge } : hueColors(m.id)) };
  for (const l of d.lecturers || []) lecturers[l.id] = l.name;
  for (const r of d.rooms || []) rooms[r.id] = r.name;
  const holidays = new Set((d.holidays || []).map((h) => (typeof h === "string" ? h : h.date)).filter(Boolean));
  const lessons = [];
  for (const b of d.blocks) {
    const p = progOf[b.groupId];
    if (!p) continue;
    const start = p.start || d.semStart;
    const weeks = (d.progWeeks || {})[p.id]?.length ? d.progWeeks[p.id] : d.weeks || [];
    const nonHol = weeks.map((w, i) => i).filter((i) => weeks[i].type !== "Holiday");
    let idx;
    const pat = b.pat || { mode: "all" };
    if (pat.mode === "custom") idx = pat.weeks || [];
    else if (pat.mode === "everyN") idx = nonHol.filter((_, k) => k % (pat.n || 1) === 0);
    else idx = nonHol.filter((i) => !(weeks[i].type === "Exam" && i === weeks.length - 1));
    for (const w of idx) {
      const date = addDaysISO(start, 7 * w + (b.day || 0));
      if (holidays.has(date)) continue;
      const ov = (d.blockOverrides || {})[`${b.id}:${w}`] || (d.blockOverrides || {})[`${b.id}|${w}`];
      if (ov && ov.deleted) continue;
      const s = ov?.start ?? b.start, len = ov?.len ?? b.len;
      lessons.push({ id: `${b.id}:${date}:${s}`, group_id: b.groupId, date, start_min: s, end_min: s + len, module_id: b.moduleId, type: b.t,
        lecturer_ids: b.lecturerIds?.length ? b.lecturerIds : (d.modules || []).find((m) => m.id === b.moduleId)?.lecturerIds || [],
        room: rooms[ov?.roomId ?? b.roomId] || null, week_type: weeks[w]?.type || "Teaching", week_label: weeks[w]?.label || null });
    }
  }
  lessons.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.start_min - b.start_min));
  return { source: "timetable-json", groups, modules, lecturers, lessons };
}

// ------------------------------------------------------------------ attendance tracker workbook
function findRow(rows, col, label) {
  for (let i = 0; i < Math.min(rows.length, 30); i++) if (clean(rows[i][col]) === label) return i;
  return null;
}

export function parseAttendanceWorkbook(wb, mapping = {}) {
  const need = ["Settings", "Calendar", "Students", "Modules"];
  for (const n of need) if (!wb.getWorksheet(n)) throw new Error(`This workbook has no "${n}" sheet. Is it the attendance tracker?`);

  const settings = { warn_ua: 0.1, at_risk: 0.2, meeting: 0.5, include_aa: true, actions: {} };
  for (const r of sheetRows(wb.getWorksheet("Settings"))) {
    const k = clean(r[0]); if (typeof k !== "string") continue;
    if (k.startsWith("Warning: unauthorised absence above")) settings.warn_ua = Number(clean(r[1]));
    else if (k.startsWith("At risk: total absence above")) settings.at_risk = Number(clean(r[1]));
    else if (k.startsWith("Meeting: absence at or above")) settings.meeting = Number(clean(r[1]));
    else if (k.startsWith("Include authorised absence")) settings.include_aa = String(clean(r[1])).toLowerCase().startsWith("y");
    else if (["OK", "WARNING", "AT RISK", "MEETING", "No data", "Inactive"].includes(k) && clean(r[1])) settings.actions[k] = clean(r[1]);
  }

  const cal = sheetRows(wb.getWorksheet("Calendar"));
  const hdr = cal.findIndex((r) => clean(r[0]) === "Week No.");
  const calendar = [], notes = [];
  for (const r of cal.slice(hdr + 1)) {
    const wc = iso(r[1]);
    if (clean(r[0]) != null && wc) {
      calendar.push({ calendar: "Semester", wc, label: clean(r[2]) }, { calendar: "Block", wc, label: clean(r[3]) }, { calendar: "Yonsei", wc, label: clean(r[4]) });
      if (clean(r[5])) notes.push({ wc, text: String(clean(r[5])).replace(/^\*\s*/, "") });
    }
    const wc2 = iso(r[8]);
    if (wc2) calendar.push({ calendar: "Ibn Sino", wc: wc2, label: clean(r[9]) });
  }

  const students = {};
  for (const r of sheetRows(wb.getWorksheet("Students")).slice(4)) {
    const grp = clean(r[1]), no = clean(r[2]);
    if (grp == null || no == null || isNaN(Number(no))) continue;
    const key = `${grp}|${Number(no)}`;
    students[key] = { id: key, group_code: String(grp), no: Number(no), first_name: clean(r[3]), last_name: clean(r[4]), middle_name: clean(r[5]),
      status: clean(r[6]) || "Active", programme: clean(r[7]), level: clean(r[8]) != null ? String(clean(r[8])) : null };
  }

  const modules = {}, groupCalendar = {};
  for (const r of sheetRows(wb.getWorksheet("Modules")).slice(4)) {
    const sheet = clean(r[0]); if (!sheet) continue;
    const grp = String(clean(r[1]));
    groupCalendar[grp] = clean(r[4]) || "Semester";
    modules[sheet] = { id: sheet, group_code: grp, programme: clean(r[2]), calendar: clean(r[4]), code: clean(r[5]) != null ? String(clean(r[5])) : null,
      name: clean(r[6]), leader: normTeacher(r[7], mapping), staff: splitPeople(r[8], mapping) };
  }

  const names = wb.worksheets.map((w) => w.name);
  for (const [sheet, mod] of Object.entries(modules)) {
    let tab = names.includes(sheet) ? sheet : null;
    if (!tab) { const [a, b] = sheet.split("_"); if (b && names.includes(`${b}_${a}`)) tab = `${b}_${a}`; }
    if (!tab) { mod.missing = true; continue; }
    const rows = sheetRows(wb.getWorksheet(tab));
    const L = 4;
    const idx = Object.fromEntries(["Week no.", "Teaching week", "Week commencing", "Day", "Class type", "Time", "Date (enter)", "Session status"].map((n) => [n, findRow(rows, L, n)]));
    const head = rows.findIndex((r) => clean(r[0]) === "No.");
    if (head < 0) { mod.missing = true; continue; }
    const studentRows = [];
    for (let i = head + 1; i < rows.length; i++) {
      const r = rows[i]; const no = clean(r[0]);
      if (typeof no === "number" && clean(r[2])) studentRows.push({ i, no, grp: String(clean(r[1]) || mod.group_code) });
    }
    const sessions = [];
    const width = Math.max(rows[head].length, ...studentRows.map((s) => rows[s.i].length));
    for (let c = 16; c < width; c++) {
      const get = (n) => (idx[n] != null ? rows[idx[n]][c] ?? null : null);
      const wk = clean(get("Week no."));
      const hasMarks = studentRows.some((s) => typeof clean(rows[s.i][c]) === "string");
      if ((wk == null || wk === "") && !hasMarks) continue;
      const wc = iso(get("Week commencing")), day = clean(get("Day"));
      let sched = null;
      if (wc && DAY_NAMES.includes(day)) sched = addDaysISO(addDaysISO(wc, -weekdayISO(wc)), DAY_NAMES.indexOf(day));
      let entered = iso(get("Date (enter)"));
      if (entered && sched && Math.abs((new Date(entered) - new Date(sched)) / 86400000) > 6) entered = null;
      const st = clean(get("Session status"));
      sessions.push({ col: c, seq: c + 1, wk: typeof wk === "number" ? wk : null, tw: clean(get("Teaching week")), date: sched || entered, day,
        type: clean(get("Class type")), time: clean(get("Time")), status: EXCLUDED.includes(st) ? st : null });
    }
    let planned = null;
    if (idx["Week no."] != null) {
      const r = rows[idx["Week no."]];
      if (String(clean(r[6]) || "").startsWith("Planned") && typeof clean(r[11]) === "number") planned = clean(r[11]);
    }
    const marks = [];
    for (const s of studentRows) {
      for (const se of sessions) {
        const v = clean(rows[s.i][se.col]);
        const code = typeof v === "string" ? v.toUpperCase() : "";
        if (code === "P" || code === "AA" || code === "UA") marks.push({ seq: se.seq, student_id: `${s.grp}|${s.no}`, code });
      }
    }
    Object.assign(mod, { tab, sessions, marks, planned: planned ?? sessions.filter((x) => !x.status).length,
      layout: { tab, statusRow: idx["Session status"] != null ? idx["Session status"] + 1 : null, rows: Object.fromEntries(studentRows.map((s) => [`${s.grp}|${s.no}`, s.i + 1])) } });
  }
  return { source: "attendance-excel", settings, calendar, notes, students, modules, groupCalendar };
}

// ------------------------------------------------------------------ combine into table rows
export function buildDataset({ timetable, attendance, mapping, existingTeachers = [] }) {
  const gmap = Object.fromEntries(Object.entries(mapping.groups || {}).map(([k, v]) => [k, typeof v === "string" ? v : v.timetableGroup]));
  const codeOf = Object.fromEntries(Object.entries(gmap).map(([k, v]) => [v, k]));
  const sheetMap = mapping.moduleSheets || {};
  const out = {};

  if (timetable) {
    out.groups = Object.values(timetable.groups).map((g) => ({ id: g.id, code: codeOf[g.id] || null, name: g.name, programme: g.programme, short: g.short,
      calendar: (attendance?.groupCalendar || {})[codeOf[g.id]] || g.calendar || "Semester", color: g.color }));
    out.tt_modules = Object.values(timetable.modules).map((m) => ({ id: m.id, name: m.name, short: m.short, code: m.code, tint: m.tint, ink: m.ink, edge: m.edge }));
    out.lessons = timetable.lessons;
  }

  // teachers: from timetable lecturers, attendance staff/leaders, and timetable lessons of mapped modules
  const teachers = new Map();
  const T = (name) => { if (!teachers.has(name)) teachers.set(name, { name, ids: new Set(), groups: new Set(), sheets: new Set() }); return teachers.get(name); };
  for (const t of existingTeachers) { const x = T(t.name); (t.lecturer_ids || []).forEach((i) => x.ids.add(i)); x.existingId = t.id; }
  const lect = timetable?.lecturers || {};
  for (const [lid, name] of Object.entries(lect)) if (!(mapping.notATeacher || []).includes(name)) T(name).ids.add(lid);
  if (timetable) for (const l of timetable.lessons) for (const lid of l.lecturer_ids) if (lect[lid] && teachers.has(lect[lid])) T(lect[lid]).groups.add(l.group_id);
  const lessonsByGroup = {};
  if (timetable) for (const l of timetable.lessons) (lessonsByGroup[l.group_id] ||= []).push(l);

  if (attendance) {
    out.settings = attendance.settings;
    out.calendar_weeks = dedupe(attendance.calendar, (r) => `${r.calendar}|${r.wc}`);
    out.calendar_notes = dedupe(attendance.notes, (r) => r.wc);
    out.students = Object.values(attendance.students).map((s) => ({ ...s, group_id: gmap[s.group_code] || null }));
    out.modules = []; out.module_teachers = []; out.sessions = []; out.marks = [];
    for (const [sheet, m] of Object.entries(attendance.modules)) {
      if (m.missing) continue;
      const tg = gmap[m.group_code];
      if (!tg) continue;
      const names = new Set([...m.staff, ...(m.leader ? [m.leader] : [])]);
      for (const l of lessonsByGroup[tg] || []) if ((sheetMap[sheet] || []).includes(l.module_id)) l.lecturer_ids.forEach((lid) => lect[lid] && names.add(lect[lid]));
      for (const n of names) { T(n).sheets.add(sheet); T(n).groups.add(tg); }
      out.modules.push({ id: sheet, group_id: tg, group_code: m.group_code, code: m.code, name: m.name, leader: m.leader, planned: m.planned,
        timetable_modules: sheetMap[sheet] || [], layout: m.layout, _teacherNames: [...names] });
      for (const s of m.sessions) out.sessions.push({ module_id: sheet, seq: s.seq, wk: s.wk, tw: s.tw, date: s.date, day: s.day, time: s.time, type: s.type, status: s.status });
      for (const k of m.marks) if (attendance.students[k.student_id]) out.marks.push({ module_id: sheet, ...k });
    }
  }

  // stable teacher usernames
  const used = new Set(existingTeachers.map((t) => t.id));
  const uname = (base) => { let u = base, i = 2; while (used.has(u)) u = `${base}${i++}`; used.add(u); return u; };
  out.teachers = []; out.group_teachers = [];
  const idByName = {};
  for (const t of [...teachers.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!t.existingId && !t.groups.size && !t.sheets.size) continue;
    const parts = t.name.split(/\s+/);
    const id = t.existingId || uname(parts.length > 1 ? asciiSlug(`${parts[0][0]}.${parts[parts.length - 1]}`) : asciiSlug(t.name));
    idByName[t.name] = id;
    out.teachers.push({ id, name: t.name, lecturer_ids: [...t.ids].sort() });
    for (const g of t.groups) out.group_teachers.push({ group_id: g, teacher_id: id });
  }
  if (out.modules) {
    for (const m of out.modules) { for (const n of m._teacherNames) if (idByName[n]) out.module_teachers.push({ module_id: m.id, teacher_id: idByName[n] }); delete m._teacherNames; }
    out.module_teachers = dedupe(out.module_teachers, (r) => `${r.module_id}|${r.teacher_id}`);
  }
  out.group_teachers = dedupe(out.group_teachers, (r) => `${r.group_id}|${r.teacher_id}`);
  return out;
}

function dedupe(rows, key) { const m = new Map(); for (const r of rows) m.set(key(r), r); return [...m.values()]; }

export function newPassword() {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  const pick = () => { const b = new Uint32Array(4); crypto.getRandomValues(b); return [...b].map((x) => a[x % a.length]).join(""); };
  return `${pick()}-${pick()}-${pick()}`;
}
