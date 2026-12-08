#!/usr/bin/env node
// Two-way sync between the OneDrive/SharePoint Excel files and the PTU Portal database.
// Runs every 15 minutes from GitHub Actions (.github/workflows/onedrive-sync.yml), free.
//
//  1. Download the attendance tracker from OneDrive.
//  2. PUSH: write every mark / lesson status entered on the website into the Excel cells
//     (only those cells, through the Excel API, so formulas, charts and formatting stay intact).
//  3. PULL: import everything edited in Excel (marks, students, modules, settings) into the website.
//  4. If the timetable file (.xlsx export or builder .json) changed, replace the website timetable.
//
// Environment: SUPABASE_URL, SUPABASE_SERVICE_KEY, MS_CLIENT_ID, MS_TENANT (default "common"),
//              ATTENDANCE_FILE (OneDrive path or sharing link), TIMETABLE_FILE (optional, .xlsx or .json)
import ExcelJS from "exceljs";
import { createClient } from "@supabase/supabase-js";
import { parseAttendanceWorkbook, parseTimetableWorkbook, parseTimetableJson, buildDataset } from "../site/assets/importers.js";
import { planImport, applyPlan } from "../site/assets/sync.js";
import { Graph, refreshAccessToken, colLetter } from "./graph.mjs";

const env = (k, d) => process.env[k] || d;
const need = (k) => { const v = process.env[k]; if (!v) { console.error(`Missing ${k}`); process.exit(2); } return v; };
const DRY = process.argv.includes("--dry-run");

const sb = createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_KEY"), {
  db: { schema: "portal" }, auth: { persistSession: false, autoRefreshToken: false },
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` } },
});

async function all(table, select = "*", build = (q) => q) {
  const out = [];
  for (let f = 0; ; f += 1000) {
    const { data, error } = await build(sb.from(table).select(select)).range(f, f + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data); if (data.length < 1000) return out;
  }
}
const getSecret = async (key) => (await sb.from("secrets").select("value").eq("key", key).maybeSingle()).data?.value || null;
const setSecret = async (key, value) => { const { error } = await sb.from("secrets").upsert({ key, value, updated_at: new Date().toISOString() }); if (error) throw error; };

async function main() {
  const t0 = Date.now();
  const conn = await getSecret("onedrive");
  if (!conn?.refreshToken) throw new Error("OneDrive is not connected yet. Run the \"OneDrive login\" workflow once.");
  const tok = await refreshAccessToken({ clientId: need("MS_CLIENT_ID"), tenant: env("MS_TENANT", "common"), refreshToken: conn.refreshToken });
  await setSecret("onedrive", { ...conn, refreshToken: tok.refreshToken, lastUsed: new Date().toISOString() });
  const g = new Graph(tok.accessToken);
  const state = (await getSecret("onedrive_state")) || {};
  const { data: settings } = await sb.from("settings").select("mapping").eq("id", 1).single();
  let mapping = settings.mapping || {};
  if (!mapping.groups) mapping = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../build/config.json", import.meta.url), "utf8"));
  const summary = { pushed: 0, cleared: 0, statusPushed: 0 };

  // ---------------------------------------------------------------- timetable (only when the file changed)
  let timetable = null;
  const ttRef = process.env.TIMETABLE_FILE;
  if (ttRef) {
    const item = await g.resolve(ttRef);
    if (item.eTag !== state.timetableETag || process.argv.includes("--force-timetable")) {
      const bytes = await g.download(item);
      if (/\.json$/i.test(item.name)) timetable = parseTimetableJson(JSON.parse(new TextDecoder().decode(bytes)));
      else { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(bytes); timetable = parseTimetableWorkbook(wb); }
      state.timetableETag = item.eTag;
      summary.timetable = `${timetable.lessons.length} lessons from ${item.name}`;
    }
  }

  // ---------------------------------------------------------------- attendance: download + parse
  const item = await g.resolve(need("ATTENDANCE_FILE"));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await g.download(item));
  const at = parseAttendanceWorkbook(wb, mapping);

  // ---------------------------------------------------------------- PUSH website changes into Excel
  const modules = await all("modules", "id,layout");
  const layout = Object.fromEntries(modules.map((m) => [m.id, m.layout]));
  const sessions = (await all("sessions", "id,module_id,seq,status,web_only")).filter((s) => !s.web_only); // lessons added on the website have no Excel column
  const sessById = new Map(sessions.map((s) => [s.id, s]));
  const excelMark = new Map(); // "module|seq|student" -> code
  for (const [id, m] of Object.entries(at.modules)) for (const k of m.marks || []) excelMark.set(`${id}|${k.seq}|${k.student_id}`, k.code);
  const excelStatus = new Map();
  for (const [id, m] of Object.entries(at.modules)) for (const s of m.sessions || []) excelStatus.set(`${id}|${s.seq}`, s.status);

  const cells = [], pushedMarks = [];
  const webMarks = await all("marks", "session_id,student_id,code,source", (q) => q.eq("source", "web"));
  for (const m of webMarks) {
    const s = sessById.get(m.session_id); const L = s && layout[s.module_id];
    const row = L?.rows?.[m.student_id];
    if (!L || !row) continue;
    const key = `${s.module_id}|${s.seq}|${m.student_id}`;
    if (excelMark.get(key) !== m.code) cells.push({ sheet: L.tab, address: `${colLetter(s.seq)}${row}`, value: m.code });
    excelMark.set(key, m.code);
    pushedMarks.push(m);
  }
  // marks deleted on the website since the last sync
  const since = state.lastPush || "1970-01-01T00:00:00Z";
  const deletions = await all("marks_log", "session_id,student_id,new_code,changed_at,changed_by", (q) => q.is("new_code", null).gt("changed_at", since).not("changed_by", "is", null));
  const stillThere = new Set(webMarks.map((m) => `${m.session_id}|${m.student_id}`));
  for (const d of deletions) {
    if (stillThere.has(`${d.session_id}|${d.student_id}`)) continue;
    const { data: now } = await sb.from("marks").select("code").eq("session_id", d.session_id).eq("student_id", d.student_id).maybeSingle();
    if (now) continue;
    const s = sessById.get(d.session_id); const L = s && layout[s.module_id]; const row = L?.rows?.[d.student_id];
    if (!row) continue;
    const key = `${s.module_id}|${s.seq}|${d.student_id}`;
    if (excelMark.has(key)) { cells.push({ sheet: L.tab, address: `${colLetter(s.seq)}${row}`, value: null }); excelMark.delete(key); summary.cleared++; }
  }
  // lesson status (cancelled / holiday) set on the website
  for (const s of sessions) {
    const L = layout[s.module_id];
    if (!L?.statusRow || !s.status) continue;
    if (excelStatus.get(`${s.module_id}|${s.seq}`) !== s.status) { cells.push({ sheet: L.tab, address: `${colLetter(s.seq)}${L.statusRow}`, value: s.status }); summary.statusPushed++; }
  }
  summary.pushed = cells.length - summary.cleared - summary.statusPushed;
  const pushStart = new Date().toISOString();
  if (!DRY && cells.length) await g.writeCells(item, cells);
  if (!DRY && pushedMarks.length) {
    // they are in Excel now, so from here on Excel is their source
    for (let i = 0; i < pushedMarks.length; i += 200) {
      const part = pushedMarks.slice(i, i + 200).map((m) => ({ ...m, source: "excel" }));
      const { error } = await sb.from("marks").upsert(part, { onConflict: "session_id,student_id" });
      if (error) throw error;
    }
  }
  // make the parsed workbook reflect what we just wrote
  for (const [id, m] of Object.entries(at.modules)) {
    if (!m.marks) continue;
    m.marks = [...excelMark.entries()].filter(([k]) => k.startsWith(id + "|")).map(([k, code]) => { const [, seq, ...st] = k.split("|"); return { seq: Number(seq), student_id: st.join("|"), code }; });
  }

  // ---------------------------------------------------------------- PULL Excel edits into the website
  const existingTeachers = await all("teachers");
  const ds = buildDataset({ timetable, attendance: at, mapping, existingTeachers });
  if (!timetable) { delete ds.groups; delete ds.tt_modules; delete ds.lessons; }
  const plan = await planImport(sb, ds, { marksPolicy: "merge" });
  summary.pull = plan.counts;
  if (!DRY) {
    const res = await applyPlan(sb, plan, { kind: "onedrive" });
    if (res.newLogins.length) {
      const pending = (await getSecret("pending_logins")) || [];
      await setSecret("pending_logins", [...pending, ...res.newLogins]);
      summary.newLogins = res.newLogins.length;
    }
    state.lastPush = pushStart;
    state.attendanceETag = item.eTag;
    state.lastRun = new Date().toISOString();
    await setSecret("onedrive_state", state);
    await sb.from("sync_log").insert({ kind: "onedrive", summary: { ...summary, ms: Date.now() - t0 } });
  }
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(async (e) => {
  console.error("Sync failed:", e.message);
  try { await sb.from("sync_log").insert({ kind: "onedrive", summary: { error: e.message } }); } catch { /* ignore */ }
  process.exit(1);
});
