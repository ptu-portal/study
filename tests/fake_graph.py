#!/usr/bin/env python3
"""
Local stand-in for Microsoft sign-in + Graph (OneDrive / Excel API), for testing sync/onedrive-sync.mjs.

Serves one workbook at /PTU/Attendance.xlsx. Cell writes made through the Excel API ($batch PATCH /
range clear) are applied to the file, so the next download shows them, like real OneDrive.
The workbook is first converted to values-only (formula results kept) because this test double
cannot recalculate formulas the way Excel does.

    python tests/fake_graph.py --file data-source/attendance.xlsx --port 8767
Extra test endpoint: POST /test/set {"sheet": "...", "cell": "Q17", "value": "UA"} simulates an edit in Excel.
"""
import argparse
import hashlib
import io
import json
import re
import threading
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

import openpyxl

warnings.filterwarnings("ignore")
LOCK = threading.Lock()
STATE = {"bytes": b"", "writes": []}


def etag():
    return '"' + hashlib.md5(STATE["bytes"]).hexdigest() + '"'


def apply(sheet, cell, value):
    wb = openpyxl.load_workbook(io.BytesIO(STATE["bytes"]))
    wb[sheet][cell] = value
    out = io.BytesIO(); wb.save(out); STATE["bytes"] = out.getvalue()


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def js(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n)
        ct = self.headers.get("Content-Type", "")
        if "json" in ct:
            return json.loads(raw or b"null")
        return dict(x.split("=", 1) for x in raw.decode().split("&") if "=" in x)

    def item(self):
        return {"id": "att", "name": "Attendance.xlsx", "eTag": etag(), "lastModifiedDateTime": "2026-12-08T00:00:00Z", "parentReference": {"driveId": "d1"}}

    def do_GET(self):
        p = unquote(urlsplit(self.path).path)
        if p == "/v1.0/me":
            return self.js(200, {"displayName": "Test User", "userPrincipalName": "test@example.org"})
        if p == "/v1.0/me/drive/root:/PTU/Attendance.xlsx":
            return self.js(200, self.item())
        if p == "/v1.0/drives/d1/items/att/content":
            with LOCK:
                b = STATE["bytes"]
            self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b); return
        if p == "/test/writes":
            return self.js(200, STATE["writes"])
        self.js(404, {"error": {"code": "itemNotFound", "message": p}})

    def do_POST(self):
        p = unquote(urlsplit(self.path).path)
        if p.endswith("/oauth2/v2.0/token"):
            b = self.body()
            if b.get("refresh_token", "").startswith("good"):
                return self.js(200, {"access_token": "graph-token", "refresh_token": "good-rotated", "token_type": "Bearer"})
            return self.js(400, {"error": "invalid_grant", "error_description": "bad refresh token"})
        if self.headers.get("Authorization") != "Bearer graph-token" and not p.startswith("/test/"):
            return self.js(401, {"error": {"code": "InvalidAuthenticationToken"}})
        if p.endswith("/workbook/createSession"):
            return self.js(201, {"id": "sess-1", "persistChanges": True})
        if p.endswith("/workbook/closeSession"):
            self.send_response(204); self.end_headers(); return
        if p == "/v1.0/$batch":
            reqs = self.body()["requests"]
            res = []
            with LOCK:
                for r in reqs:
                    m = re.search(r"worksheets\('((?:[^']|'')+)'\)/range\(address='([A-Z]+\d+)'\)(/clear)?$", unquote(r["url"]))
                    if not m or r.get("headers", {}).get("workbook-session-id") != "sess-1":
                        res.append({"id": r["id"], "status": 400, "body": {"error": "bad request " + r["url"]}}); continue
                    sheet, cell = m.group(1).replace("''", "'"), m.group(2)
                    value = None if m.group(3) else r["body"]["values"][0][0]
                    apply(sheet, cell, value)
                    STATE["writes"].append({"sheet": sheet, "cell": cell, "value": value})
                    res.append({"id": r["id"], "status": 200, "body": {}})
            return self.js(200, {"responses": res})
        if p == "/test/set":
            b = self.body()
            with LOCK:
                apply(b["sheet"], b["cell"], b["value"])
            return self.js(200, {"ok": True})
        self.js(404, {"error": p})


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--file", required=True); ap.add_argument("--port", type=int, default=8767)
    a = ap.parse_args()
    wb = openpyxl.load_workbook(a.file, data_only=True)
    for ws in wb.worksheets:  # charts/images are irrelevant here and trip up re-saving
        ws._images = []; ws._charts = []
        for t in list(ws.tables): del ws.tables[t]
    out = io.BytesIO(); wb.save(out); STATE["bytes"] = out.getvalue()
    print("fake graph ready"); ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()
