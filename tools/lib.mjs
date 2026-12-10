// Small helpers shared by setup.mjs, serve.mjs and create-admin.mjs. No dependencies.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_FILE = path.join(ROOT, ".env");
// The Supabase address and the publishable key are public by design (row-level security protects the data).
export const DEFAULTS = {
  SUPABASE_URL: "https://tbgxiltekowfjnedcilo.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_-SVRijDCutItNzQuBqIqCA_-74p0V2c",
  LOGIN_EMAIL_DOMAIN: "ptu-portal.local",
  PORT: "8080",
};

export function loadEnv() {
  const out = { ...DEFAULTS };
  if (fs.existsSync(ENV_FILE)) {
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  for (const k of Object.keys({ ...DEFAULTS, SUPABASE_SERVICE_ROLE_KEY: 1 })) if (process.env[k]) out[k] = process.env[k];
  return out;
}

export function saveEnv(env) {
  const lines = [
    "# PTU Portal settings for this PC. Keep this file private: do not e-mail it or upload it to GitHub.",
    `SUPABASE_URL=${env.SUPABASE_URL}`,
    `SUPABASE_PUBLISHABLE_KEY=${env.SUPABASE_PUBLISHABLE_KEY}`,
    `LOGIN_EMAIL_DOMAIN=${env.LOGIN_EMAIL_DOMAIN}`,
    `PORT=${env.PORT}`,
    "# Only needed to create the first administrator from this PC or to run the OneDrive sync here (Supabase > Project Settings > API keys > secret key).",
    `SUPABASE_SERVICE_ROLE_KEY=${env.SUPABASE_SERVICE_ROLE_KEY || ""}`,
    "",
  ];
  fs.writeFileSync(ENV_FILE, lines.join("\n"), { mode: 0o600 });
}

export const validUrl = (u) => /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}\/?$/i.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(u);

/** Calls a function in the portal schema. Returns { ok, status, data }. */
export async function rpc(env, fn, args = {}, key = env.SUPABASE_PUBLISHABLE_KEY) {
  const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Content-Profile": "portal", "Accept-Profile": "portal" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(15000),
  });
  let data = null; try { data = await res.json(); } catch { /* empty body */ }
  return { ok: res.ok, status: res.status, data };
}

export const UPDATES = [
  ["base", "schema.sql (the first setup, once)"], ["update2", "update-2.sql"], ["update3", "update-3.sql"], ["update4", "update-4.sql"],
  ["update5", "update-5.sql"], ["update6", "update-6.sql"], ["update7", "update-7.sql"],
];

/** Says in plain words what is wrong (or fine) with the database. */
export async function checkDatabase(env) {
  let r;
  try { r = await rpc(env, "schema_status"); } catch (e) { return { ok: false, text: `Could not reach ${env.SUPABASE_URL}. Check the internet connection and the address. (${e.message})` }; }
  if (r.status === 401 || r.status === 403) return { ok: false, text: "Supabase refused the key. Copy the publishable key again (Project Settings > API keys)." };
  if (r.data?.code === "PGRST106" || /schema must be one of/i.test(r.data?.message || "")) return { ok: false, text: 'The "portal" schema is not exposed. In Supabase open Project Settings > Data API > Exposed schemas, add "portal" and save.' };
  if (r.data?.code === "PGRST202" || r.status === 404) {
    const ping = await rpc(env, "ping").catch(() => ({ ok: false }));
    return { ok: false, text: ping.ok ? "The database is set up but older than update-7. Run update-7.sql (SQL Editor > New query > paste > Run)." : "The database is empty. Run supabase/schema.sql once (SQL Editor > New query > paste > Run)." };
  }
  if (!r.ok) return { ok: false, text: `The database answered with an error (${r.status}): ${r.data?.message || "unknown"}` };
  const missing = UPDATES.filter(([k]) => !r.data[k]).map(([, n]) => n);
  return missing.length ? { ok: false, text: `Run these in the Supabase SQL Editor, in this order: ${missing.join(", ")}.`, missing } : { ok: true, text: "The database is fully up to date (schema and updates 2 to 7)." };
}
