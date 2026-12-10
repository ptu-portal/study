// Runs the portal website on this PC: http://localhost:8080 . It uses the same Supabase database as the real site.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ROOT, loadEnv } from "./lib.mjs";

const env = loadEnv();
const SITE = path.join(ROOT, "site");
const port = Number(process.argv[2] || env.PORT || 8080);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".ico": "image/x-icon" };

function meta() {
  return { v: 1, institution: "Pharmaceutical Technical University", semester: "Semester 1, 2026-27",
    supabase: { url: env.SUPABASE_URL, anonKey: env.SUPABASE_PUBLISHABLE_KEY, emailDomain: env.LOGIN_EMAIL_DOMAIN } };
}
const origin = (() => { try { return new URL(env.SUPABASE_URL).origin; } catch { return ""; } })();

http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  const send = (code, body, type = "text/plain") => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" }); res.end(body); };
  if (url === "/data/meta.json") return send(200, JSON.stringify(meta()), "application/json");
  const file = path.join(SITE, url === "/" ? "index.html" : url);
  if (!file.startsWith(SITE + path.sep) && file !== SITE) return send(403, "Forbidden");
  fs.readFile(file, (err, buf) => {
    if (err) return send(404, "Not found");
    if (file.endsWith("index.html") && origin && !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(origin)) // a self-hosted or local database needs permission in the page's security policy
      buf = Buffer.from(buf.toString("utf8").replace("connect-src 'self'", `connect-src 'self' ${origin}`));
    send(200, buf, TYPES[path.extname(file).toLowerCase()] || "application/octet-stream");
  });
}).listen(port, env.HOST || "127.0.0.1", () => {
  console.log(`PTU Portal is running: http://localhost:${port}   (close this window to stop it)`);
  console.log(`Database: ${env.SUPABASE_URL}`);
});
