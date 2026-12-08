// Imports the real spreadsheets into the local test database through the same code the admin panel uses.
import ExcelJS from "exceljs";
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { parseAttendanceWorkbook, parseTimetableWorkbook, parseTimetableJson, buildDataset } from "../site/assets/importers.js";
import { planImport, applyPlan } from "../site/assets/sync.js";

const mapping = JSON.parse(readFileSync("build/config.json", "utf8"));
const load = async (p) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(p); return wb; };
let t = Date.now();
const json = JSON.parse(readFileSync("data-source/timetable.json", "utf8"));
const tt = process.argv.includes("--json") ? parseTimetableJson(json) : parseTimetableWorkbook(await load("data-source/timetable.xlsx"), json);
const at = parseAttendanceWorkbook(await load("data-source/attendance.xlsx"), mapping);
console.log("parsed in", Date.now() - t, "ms:", Object.keys(tt.groups).length, "groups", tt.lessons.length, "lessons;", Object.keys(at.students).length, "students", Object.keys(at.modules).length, "modules");
const sb = createClient("http://localhost:8766", "service-test", { db: { schema: "portal" }, auth: { persistSession: false },
  global: { headers: { Authorization: "Bearer service-test" } } });
const existing = (await sb.from("teachers").select("*")).data || [];
const ds = buildDataset({ timetable: tt, attendance: at, mapping, existingTeachers: existing });
console.log("dataset:", Object.fromEntries(Object.entries(ds).map(([k, v]) => [k, Array.isArray(v) ? v.length : typeof v])));
t = Date.now();
const plan = await planImport(sb, ds, { marksPolicy: process.argv.includes("--excel-wins") ? "excel" : "merge" });
console.log("plan", JSON.stringify(plan.counts), Date.now() - t, "ms");
if (!process.argv.includes("--dry")) {
  t = Date.now();
  const res = await applyPlan(sb, plan, { onProgress: (s) => process.stdout.write(s + "… "), kind: "test" });
  console.log("\napplied in", Date.now() - t, "ms; new logins:", res.newLogins.length);
  if (process.argv.includes("--save-logins")) {
    const fs = await import("node:fs");
    fs.writeFileSync("/tmp/pg/new_logins.json", JSON.stringify(res.newLogins));
  }
}
