// Applies an imported dataset (see importers.js) to the database, for the admin panel and the
// OneDrive sync job. Always run as an administrator (or the service key).
//
// Attendance merge rules (two-way sync with the Excel tracker):
//   * Excel has a mark, website has none            -> take Excel's mark
//   * both have a mark and the website's came from Excel -> Excel wins (it was edited in Excel)
//   * website mark entered on the site (source=web) -> website wins; the OneDrive job writes it into Excel
//   * Excel cell blank, website mark came from Excel -> cleared (it was deleted in Excel)
// With policy "excel" Excel always wins; with "keep" existing website marks are never touched.

import { newPassword } from "./importers.js";

async function all(sb, table, select = "*", build = (q) => q) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(sb.from(table).select(select)).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function chunked(rows, size, fn) { for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size)); }

async function upsert(sb, table, rows, onConflict, opts = {}) {
  await chunked(rows, 500, async (part) => {
    const { error } = await sb.from(table).upsert(part, { onConflict, ignoreDuplicates: !!opts.ignore });
    if (error) throw new Error(`${table}: ${error.message}`);
  });
}

const same = (a, b, keys) => keys.every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));

/** Work out what an import would change. Returns a plan you can show and then pass to applyPlan(). */
export async function planImport(sb, ds, { marksPolicy = "merge" } = {}) {
  const plan = { ds, marksPolicy, counts: {}, notes: [], marks: { insert: [], update: [], remove: [] } };
  const C = (k, v) => (plan.counts[k] = v);

  if (ds.groups) {
    const cur = new Map((await all(sb, "groups")).map((r) => [r.id, r]));
    C("groups", { new: ds.groups.filter((g) => !cur.has(g.id)).length, changed: ds.groups.filter((g) => cur.has(g.id) && !same(g, cur.get(g.id), ["name", "programme", "short", "code"])).length });
  }
  if (ds.lessons) {
    const cur = await all(sb, "lessons", "id,manual,group_id");
    const curAuto = new Set(cur.filter((r) => !r.manual).map((r) => r.id));
    const next = new Set(ds.lessons.map((l) => l.id));
    plan.lessonsToRemove = [...curAuto].filter((id) => !next.has(id));
    plan.manualLessonIds = cur.filter((r) => r.manual).map((r) => r.id);
    C("lessons", { total: ds.lessons.length, new: ds.lessons.filter((l) => !curAuto.has(l.id)).length, removed: plan.lessonsToRemove.length, keptManual: cur.filter((r) => r.manual).length });
  }
  if (ds.students) {
    const cur = new Map((await all(sb, "students")).map((r) => [r.id, r]));
    const next = new Set(ds.students.map((s) => s.id));
    C("students", { new: ds.students.filter((s) => !cur.has(s.id)).length,
      changed: ds.students.filter((s) => cur.has(s.id) && !same(s, cur.get(s.id), ["first_name", "last_name", "middle_name", "status", "group_code"])).length,
      notInExcel: [...cur.keys()].filter((k) => !next.has(k)).length });
  }
  if (ds.teachers) {
    const cur = new Set((await all(sb, "teachers", "id")).map((r) => r.id));
    C("teachers", { new: ds.teachers.filter((t) => !cur.has(t.id)).length, total: ds.teachers.length });
  }
  if (ds.modules) {
    const curMods = new Set((await all(sb, "modules", "id")).map((r) => r.id));
    C("modules", { new: ds.modules.filter((m) => !curMods.has(m.id)).length, total: ds.modules.length });
    const curSess = await all(sb, "sessions", "id,module_id,seq,status,web_only");
    const sessKey = new Map(curSess.map((s) => [`${s.module_id}|${s.seq}`, s]));
    C("sessions", { new: ds.sessions.filter((s) => !sessKey.has(`${s.module_id}|${s.seq}`)).length, total: ds.sessions.length });

    // marks merge
    const curMarks = new Map();
    for (const m of await all(sb, "marks", "session_id,student_id,code,source")) curMarks.set(`${m.session_id}|${m.student_id}`, m);
    const excelKeys = new Set();
    let conflicts = 0;
    for (const m of ds.marks) {
      const s = sessKey.get(`${m.module_id}|${m.seq}`);
      const key = s ? `${s.id}|${m.student_id}` : null;
      if (key) excelKeys.add(key);
      const cur = key ? curMarks.get(key) : null;
      if (!cur) { plan.marks.insert.push(m); continue; }
      if (cur.code === m.code) { if (cur.source === "web" && marksPolicy !== "keep") plan.marks.update.push({ ...m, session_id: s.id, sameCode: true }); continue; }
      if (marksPolicy === "keep") continue;
      if (cur.source === "excel" || marksPolicy === "excel") plan.marks.update.push({ ...m, session_id: s.id, old: cur.code });
      else conflicts++;
    }
    if (marksPolicy !== "keep") {
      const importedModules = new Set(ds.modules.map((m) => m.id));
      for (const [key, cur] of curMarks) {
        if (excelKeys.has(key)) continue;
        const sid = Number(key.split("|")[0]);
        const sess = curSess.find((x) => x.id === sid);
        if (!sess || sess.web_only || !importedModules.has(sess.module_id)) continue;
        if (cur.source === "excel" || marksPolicy === "excel") plan.marks.remove.push({ session_id: sid, student_id: cur.student_id });
      }
    }
    C("marks", { add: plan.marks.insert.length, change: plan.marks.update.filter((x) => !x.sameCode).length, clear: plan.marks.remove.length,
      websiteWins: conflicts, total: ds.marks.length });
  }
  return plan;
}

/** Apply a plan from planImport(). Returns { newLogins: [{username,password,role,name}] }. */
export async function applyPlan(sb, plan, { createLogins = true, onProgress = () => {}, kind = "import" } = {}) {
  const ds = plan.ds;
  const step = (t) => onProgress(t);
  if (ds.settings) { step("Settings"); const { error } = await sb.from("settings").update(ds.settings).eq("id", 1); if (error) throw error; }
  if (ds.calendar_weeks) { step("Calendar"); await upsert(sb, "calendar_weeks", ds.calendar_weeks, "calendar,wc"); await upsert(sb, "calendar_notes", ds.calendar_notes, "wc"); }
  if (ds.groups) { step("Groups"); await upsert(sb, "groups", ds.groups, "id"); }
  if (ds.tt_modules) { step("Subjects"); await upsert(sb, "tt_modules", ds.tt_modules, "id"); }
  if (ds.lessons) {
    step("Timetable");
    await chunked(plan.lessonsToRemove || [], 200, async (ids) => { const { error } = await sb.from("lessons").delete().in("id", ids); if (error) throw error; });
    const groupIds = new Set((await all(sb, "groups", "id")).map((g) => g.id));
    const manual = new Set(plan.manualLessonIds || []); // edited or deleted by hand in the admin panel: keep the admin's version
    await upsert(sb, "lessons", ds.lessons.filter((l) => groupIds.has(l.group_id) && !manual.has(l.id)).map((l) => ({ ...l, manual: false })), "id");
  }
  if (ds.teachers) { step("Teachers"); await upsert(sb, "teachers", ds.teachers, "id"); }
  if (ds.group_teachers) {
    const groupIds = new Set((await all(sb, "groups", "id")).map((g) => g.id));
    await upsert(sb, "group_teachers", ds.group_teachers.filter((x) => groupIds.has(x.group_id)), "group_id,teacher_id", { ignore: true });
  }
  if (ds.students) { step("Students"); await upsert(sb, "students", ds.students.filter((s) => s.group_id), "id"); }
  if (ds.modules) {
    step("Modules");
    await upsert(sb, "modules", ds.modules, "id");
    await upsert(sb, "module_teachers", ds.module_teachers, "module_id,teacher_id", { ignore: true });
    step("Lessons in the attendance register");
    // keep website-set lesson status when Excel has none
    const cur = new Map((await all(sb, "sessions", "id,module_id,seq,status")).map((s) => [`${s.module_id}|${s.seq}`, s]));
    await upsert(sb, "sessions", ds.sessions.map((s) => ({ ...s, status: s.status ?? cur.get(`${s.module_id}|${s.seq}`)?.status ?? null })), "module_id,seq");
    const ids = new Map((await all(sb, "sessions", "id,module_id,seq")).map((s) => [`${s.module_id}|${s.seq}`, s.id]));
    step("Attendance marks");
    const studentIds = new Set((await all(sb, "students", "id")).map((s) => s.id));
    const rows = [...plan.marks.insert, ...plan.marks.update]
      .map((m) => ({ session_id: m.session_id ?? ids.get(`${m.module_id}|${m.seq}`), student_id: m.student_id, code: m.code, source: "excel" }))
      .filter((m) => m.session_id && studentIds.has(m.student_id));
    await upsert(sb, "marks", rows, "session_id,student_id");
    const bySession = {};
    for (const r of plan.marks.remove) (bySession[r.session_id] ||= []).push(r.student_id);
    for (const [sid, studs] of Object.entries(bySession)) {
      const { error } = await sb.from("marks").delete().eq("session_id", Number(sid)).in("student_id", studs);
      if (error) throw error;
    }
  }

  const newLogins = [];
  if (createLogins && (ds.students || ds.teachers)) {
    step("Logins");
    const { data: dom } = await sb.from("settings").select("email_domain").eq("id", 1).single();
    void dom;
    const have = new Set((await all(sb, "profiles", "username")).map((p) => p.username));
    const haveFor = new Set((await all(sb, "profiles", "student_id,teacher_id")).flatMap((p) => [p.student_id, p.teacher_id]).filter(Boolean));
    const ids = new Map((await all(sb, "students", "id,ptu_id")).filter((x) => x.ptu_id).map((x) => [x.id, x.ptu_id]));
    const todo = [];
    for (const t of ds.teachers || []) if (!haveFor.has(t.id)) todo.push({ username: t.id, role: "teacher", teacher: t.id, name: t.name });
    for (const s of ds.students || []) {
      if (s.status !== "Active" || !s.group_id || haveFor.has(s.id)) continue;
      let u = (ids.get(s.id) || `${String(s.group_code).toLowerCase()}-${String(s.no).padStart(2, "0")}`).toLowerCase(); // Student ID when known
      if (have.has(u)) u = `${u}x`;
      todo.push({ username: u, role: "student", student: s.id, name: `${s.last_name || ""} ${s.first_name || ""}`.trim() });
    }
    for (const t of todo) {
      const password = newPassword();
      const { error } = await sb.rpc("admin_upsert_login", { p_username: t.username, p_password: password, p_role: t.role,
        p_student: t.student || null, p_teacher: t.teacher || null, p_display: t.name, p_reset: false });
      if (error) throw new Error(`login ${t.username}: ${error.message}`);
      newLogins.push({ username: t.username, password, role: t.role, name: t.name });
      have.add(t.username);
    }
  }
  await sb.from("sync_log").insert({ kind, summary: { counts: plan.counts, newLogins: newLogins.length } });
  return { newLogins };
}
