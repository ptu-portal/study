#!/usr/bin/env node
// One-time: connect the sync job to the Microsoft account that owns the Excel files.
// Run it from GitHub (Actions → "OneDrive login" → Run workflow), open the log, and follow the
// instruction (go to microsoft.com/devicelogin and enter the code). The resulting refresh token is
// stored in the database table portal.secrets, readable only by administrators and the sync job.
import { createClient } from "@supabase/supabase-js";
import { deviceCodeLogin, Graph } from "./graph.mjs";

const need = (k) => { const v = process.env[k]; if (!v) { console.error(`Missing ${k}`); process.exit(2); } return v; };
const sb = createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_KEY"), {
  db: { schema: "portal" }, auth: { persistSession: false },
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` } },
});
const tok = await deviceCodeLogin({ clientId: need("MS_CLIENT_ID"), tenant: process.env.MS_TENANT || "common" });
const me = await new Graph(tok.accessToken).json("GET", "/me");
const { error } = await sb.from("secrets").upsert({ key: "onedrive", value: { refreshToken: tok.refreshToken, account: me.userPrincipalName || me.mail || me.displayName, connectedAt: new Date().toISOString() } });
if (error) throw error;
console.log(`Connected OneDrive of ${me.displayName} (${me.userPrincipalName || me.mail}). The sync job can run now.`);
if (process.env.ATTENDANCE_FILE) {
  const item = await new Graph(tok.accessToken).resolve(process.env.ATTENDANCE_FILE);
  console.log(`Found the attendance file: ${item.name} (last changed ${item.lastModifiedDateTime})`);
}
