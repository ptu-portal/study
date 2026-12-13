// Minimal Microsoft Graph client for OneDrive / SharePoint Excel files (no extra dependencies).
const GRAPH = process.env.GRAPH_BASE || "https://graph.microsoft.com/v1.0";
const LOGIN = process.env.MS_LOGIN_BASE || "https://login.microsoftonline.com";
// Add Mail.Send (repo variable MS_SCOPES) to also send the alert e-mails from the signed-in mailbox.
export const SCOPE = process.env.MS_SCOPES || "offline_access Files.ReadWrite.All";

export async function refreshAccessToken({ clientId, tenant = "common", refreshToken }) {
  const res = await fetch(`${LOGIN}/${tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken, scope: SCOPE }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Microsoft sign-in failed (${j.error}): ${j.error_description?.split("\n")[0]}. Run the "OneDrive login" workflow again.`);
  return { accessToken: j.access_token, refreshToken: j.refresh_token || refreshToken };
}

export async function deviceCodeLogin({ clientId, tenant = "common", log = console.log }) {
  const r = await fetch(`${LOGIN}/${tenant}/oauth2/v2.0/devicecode`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, scope: SCOPE }),
  });
  const dc = await r.json();
  if (!r.ok) throw new Error(`${dc.error}: ${dc.error_description}`);
  log(`\n==> ${dc.message}\n`);
  const until = Date.now() + dc.expires_in * 1000;
  while (Date.now() < until) {
    await new Promise((ok) => setTimeout(ok, (dc.interval || 5) * 1000));
    const t = await fetch(`${LOGIN}/${tenant}/oauth2/v2.0/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: dc.device_code }),
    });
    const j = await t.json();
    if (t.ok) return { accessToken: j.access_token, refreshToken: j.refresh_token };
    if (j.error !== "authorization_pending" && j.error !== "slow_down") throw new Error(`${j.error}: ${j.error_description}`);
  }
  throw new Error("The sign-in code expired. Run the workflow again.");
}

export class Graph {
  constructor(token) { this.token = token; }

  async req(method, path, body, headers = {}) {
    const url = path.startsWith("http") ? path : GRAPH + path;
    const res = await fetch(url, {
      method, headers: { Authorization: `Bearer ${this.token}`, ...(body && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body == null ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Graph ${method} ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }
  async json(method, path, body, headers) { const r = await this.req(method, path, body, headers); return r.status === 204 ? null : r.json(); }

  /** A OneDrive path like "/PTU/Attendance.xlsx" or a sharing link. */
  async resolve(ref) {
    if (/^https?:\/\//i.test(ref)) {
      const enc = "u!" + Buffer.from(ref).toString("base64").replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
      return this.json("GET", `/shares/${enc}/driveItem`);
    }
    const p = ref.startsWith("/") ? ref : "/" + ref;
    return this.json("GET", `/me/drive/root:${encodeURI(p)}`);
  }
  itemPath(item) { return `/drives/${item.parentReference.driveId}/items/${item.id}`; }

  async download(item) {
    const r = await this.req("GET", `${this.itemPath(item)}/content`);
    return new Uint8Array(await r.arrayBuffer());
  }

  /** Write cells: [{sheet, address, value}] where value null clears the cell. Uses one workbook session + $batch. */
  async writeCells(item, cells) {
    if (!cells.length) return 0;
    const base = `${this.itemPath(item)}/workbook`;
    const sess = await this.json("POST", `${base}/createSession`, { persistChanges: true });
    const H = { "Content-Type": "application/json", "workbook-session-id": sess.id };
    try {
      for (let i = 0; i < cells.length; i += 20) {
        const part = cells.slice(i, i + 20);
        const requests = part.map((c, k) => {
          const ws = `worksheets('${c.sheet.replace(/'/g, "''")}')`;
          const url = `${base}/${ws}/range(address='${c.address}')`;
          const r = c.value == null
            ? { id: String(k + 1), method: "POST", url: `${url}/clear`, headers: H, body: { applyTo: "Contents" } }
            : { id: String(k + 1), method: "PATCH", url, headers: H, body: { values: [[c.value]] } };
          if (k > 0) r.dependsOn = [String(k)];
          return r;
        });
        const out = await this.json("POST", "/$batch", { requests: requests.map((r) => ({ ...r, url: r.url.replace(/^\/v1\.0/, "") })) });
        const bad = (out.responses || []).filter((x) => x.status >= 300);
        if (bad.length) throw new Error(`Excel rejected ${bad.length} cell updates: ${JSON.stringify(bad[0].body).slice(0, 200)}`);
      }
    } finally {
      await this.req("POST", `${base}/closeSession`, {}, { "workbook-session-id": sess.id }).catch(() => {});
    }
    return cells.length;
  }
}

export function colLetter(n) { // 1-based column number -> "A", "Q", "AA"
  let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s;
}
