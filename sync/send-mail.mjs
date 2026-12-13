#!/usr/bin/env node
// Sends the queued alert e-mails (portal.mail_outbox) from the signed-in Microsoft 365 mailbox.
// Runs every 5 minutes from GitHub Actions (.github/workflows/send-mail.yml). Needs the Mail.Send permission.
import { createClient } from "@supabase/supabase-js";
import { Graph, refreshAccessToken } from "./graph.mjs";

const need = (k) => { const v = process.env[k]; if (!v) { console.error(`Missing ${k}`); process.exit(2); } return v; };
const sb = createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_KEY"), {
  db: { schema: "portal" }, auth: { persistSession: false, autoRefreshToken: false },
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` } },
});
const { data: rows, error } = await sb.from("mail_outbox").select("*").eq("status", "pending").lt("attempts", 3).order("id").limit(100);
if (error) throw error;
if (!rows.length) { console.log("Nothing to send."); process.exit(0); }

const sec = (await sb.from("secrets").select("value").eq("key", "onedrive").maybeSingle()).data?.value;
if (!sec?.refreshToken) throw new Error('Microsoft is not connected. Run the "OneDrive login" workflow first.');
const tok = await refreshAccessToken({ clientId: need("MS_CLIENT_ID"), tenant: process.env.MS_TENANT || "common", refreshToken: sec.refreshToken });
if (tok.refreshToken !== sec.refreshToken) await sb.from("secrets").upsert({ key: "onedrive", value: { ...sec, refreshToken: tok.refreshToken }, updated_at: new Date().toISOString() });
const g = new Graph(tok.accessToken);

const now = () => new Date().toISOString();
for (const r of rows) {
  let upd;
  try {
    await g.req("POST", "/me/sendMail", {
      message: { subject: r.subject, body: { contentType: "HTML", content: r.html }, toRecipients: [{ emailAddress: { address: r.to_email, name: r.to_name || undefined } }] },
      saveToSentItems: false,
    });
    upd = { status: "sent", sent_at: now(), attempts: r.attempts + 1, detail: null };
  } catch (e) { upd = { attempts: r.attempts + 1, status: r.attempts + 1 >= 3 ? "failed" : "pending", detail: String(e.message).slice(0, 300) }; }
  await sb.from("mail_outbox").update(upd).eq("id", r.id);
  console.log(`${r.to_email}: ${upd.status}${upd.detail ? " " + upd.detail : ""}`);
}
// Roll the results up into the e-mail log shown in the admin page.
for (const id of new Set(rows.map((r) => r.log_id).filter(Boolean))) {
  const { data } = await sb.from("mail_outbox").select("status,detail").eq("log_id", id);
  const open = data.some((x) => x.status === "pending"), bad = data.filter((x) => x.status === "failed");
  if (open) continue;
  await sb.from("mail_log").update({ status: bad.length ? "failed" : "sent", detail: bad.length ? `${bad.length} not sent: ${bad[0].detail || ""}`.slice(0, 300) : null }).eq("id", id);
}
