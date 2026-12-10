// One-time setup on a new PC:  node tools/setup.mjs   (INSTALL.bat / install.sh start this for you)
//   --yes        do not ask questions, use .env / defaults
//   --no-start   do not start the website at the end
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { ROOT, ENV_FILE, loadEnv, saveEnv, validUrl, checkDatabase } from "./lib.mjs";

const yes = process.argv.includes("--yes"), noStart = process.argv.includes("--no-start");
const say = (m = "") => console.log(m);
const rl = yes ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q, d) => { if (yes) return d; const a = (await rl.question(`${q}${d ? ` [${d.length > 40 ? d.slice(0, 22) + "…" : d}]` : ""}: `)).trim(); return a || d; };

say("PTU Portal setup\n");
const major = Number(process.versions.node.split(".")[0]);
if (major < 20) { say(`Node.js ${process.versions.node} is too old. Install Node.js 20 or newer from https://nodejs.org (LTS) and run this again.`); process.exit(1); }
say(`1. Node.js ${process.versions.node}: OK`);

if (!fs.existsSync(path.join(ROOT, "node_modules", "@supabase"))) {
  say("2. Installing the helper libraries (needs the internet, about a minute)…");
  const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) { say("npm install failed. Check the internet connection and run INSTALL again."); process.exit(1); }
} else say("2. Helper libraries: already there");

say("3. Connecting to your database (Supabase)");
const env = loadEnv();
if (!yes) say("   Press Enter to keep the value shown in [brackets].");
for (;;) {
  env.SUPABASE_URL = (await ask("   Supabase project address", env.SUPABASE_URL)).replace(/\/$/, "");
  env.SUPABASE_PUBLISHABLE_KEY = await ask("   Supabase publishable key", env.SUPABASE_PUBLISHABLE_KEY);
  if (validUrl(env.SUPABASE_URL)) break;
  say("   That does not look like https://xxxx.supabase.co. Try again.");
  if (yes) process.exit(1);
}
env.LOGIN_EMAIL_DOMAIN = await ask("   Login e-mail domain (leave as is unless you changed it)", env.LOGIN_EMAIL_DOMAIN);
env.SUPABASE_SERVICE_ROLE_KEY = await ask("   Supabase secret key (optional: only to create the admin login from here; Enter to skip)", env.SUPABASE_SERVICE_ROLE_KEY || "");
saveEnv(env);
say(`   Saved to ${ENV_FILE}`);

const db = await checkDatabase(env);
say(`   ${db.ok ? "OK: " : "ATTENTION: "}${db.text}`);

say("\nNext steps");
if (!db.ok) say("  - Fix the line above (see docs/INSTALL-2ND-PC.md, step 2), then run INSTALL again to re-check.");
say("  - First administrator: " + (env.SUPABASE_SERVICE_ROLE_KEY ? "run  node tools/create-admin.mjs" : "see docs/INSTALL-2ND-PC.md, step 3 (one line of SQL)") + ". Skip this if the admin login already exists.");
say("  - Start the portal any time with START-PORTAL.bat (Windows) or ./start-portal.sh");
say("  - Load the timetable, attendance and student list: sign in as admin > Excel & data (files are in data-source/)");
rl?.close();
if (!noStart) {
  say("\nStarting the portal… (close this window to stop it)");
  const child = spawn(process.execPath, [path.join(ROOT, "tools", "serve.mjs")], { stdio: "inherit" });
  const open = process.platform === "win32" ? ["cmd", ["/c", "start", "", `http://localhost:${env.PORT}`]] : process.platform === "darwin" ? ["open", [`http://localhost:${env.PORT}`]] : ["xdg-open", [`http://localhost:${env.PORT}`]];
  setTimeout(() => { try { spawn(open[0], open[1], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* no browser */ } }, 1200);
  child.on("exit", (c) => process.exit(c ?? 0));
}
