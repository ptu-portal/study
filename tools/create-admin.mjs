// Creates (or resets) the administrator login from this PC. Needs SUPABASE_SERVICE_ROLE_KEY in .env.
//   node tools/create-admin.mjs            create "admin" if it does not exist
//   node tools/create-admin.mjs --reset    give "admin" a new password
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, loadEnv, rpc } from "./lib.mjs";

const env = loadEnv();
if (!env.SUPABASE_SERVICE_ROLE_KEY) { console.error("Put the Supabase secret key into .env as SUPABASE_SERVICE_ROLE_KEY=… (Supabase > Project Settings > API keys > secret). Or create the admin with the SQL in docs/INSTALL-2ND-PC.md."); process.exit(1); }
const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
const part = () => Array.from(crypto.randomBytes(4), (b) => alphabet[b % alphabet.length]).join("");
const password = `${part()}-${part()}-${part()}`;
const r = await rpc(env, "admin_upsert_login", { p_username: "admin", p_password: password, p_role: "admin", p_student: null, p_teacher: null, p_display: "Academic Administration", p_reset: process.argv.includes("--reset") }, env.SUPABASE_SERVICE_ROLE_KEY);
if (!r.ok) { console.error(`Could not create the admin login (${r.status}): ${r.data?.message || "unknown error"}`); process.exit(1); }
fs.mkdirSync(path.join(ROOT, "private"), { recursive: true });
const file = path.join(ROOT, "private", "ADMIN-LOGIN.txt");
fs.writeFileSync(file, `Username: admin\nPassword: ${password}\n`, { mode: 0o600 });
console.log(`Administrator login created.\n  Username: admin\n  Password: ${password}\nSaved in ${file}. Change the password after signing in (Me > Change password).`);
