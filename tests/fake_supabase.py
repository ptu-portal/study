#!/usr/bin/env python3
"""
Local test double for Supabase, used only for end-to-end testing of the website.

It serves site/ and implements the small part of the Supabase Auth + PostgREST API the
website uses, executing every query in a real local Postgres AS THE SIGNED-IN USER
(role `authenticated` + JWT subject), so the production row-level security policies in
supabase/schema.sql are what decide access.

    python tests/fake_supabase.py --dsn "host=/tmp/pg port=5499 dbname=ptu user=postgres" --port 8766
"""
import argparse
import json
import re
import time
import uuid
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import jwt
import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

SECRET = "local-test-secret"
SITE = Path(__file__).resolve().parent.parent / "site"
IDENT = re.compile(r"^[a-z_][a-z0-9_]*$")
OPS = {"eq": "=", "neq": "<>", "lt": "<", "lte": "<=", "gt": ">", "gte": ">="}
RESERVED = {"select", "order", "limit", "offset", "on_conflict", "columns"}


def ident(x):
    if not IDENT.match(x):
        raise ValueError(f"bad identifier {x!r}")
    return sql.Identifier(x)


def split_list(v):
    inner = v[1:-1] if v.startswith("(") else v
    out, cur, q = [], "", False
    for ch in inner:
        if ch == '"':
            q = not q
        elif ch == "," and not q:
            out.append(cur); cur = ""
        else:
            cur += ch
    out.append(cur)
    return out


class H(SimpleHTTPRequestHandler):
    dsn = None

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(SITE), **kw)

    def log_message(self, *a):
        pass

    # -------------------------------------------------- helpers
    def end_headers(self):  # real Supabase answers cross-origin requests (the site is served from another origin)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Expose-Headers", "Content-Range")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204); self.end_headers()

    def send_json(self, code, obj, headers=None):
        body = json.dumps(obj, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"null")

    def is_service(self):
        return self.headers.get("Authorization", "") == "Bearer service-test"

    def uid(self):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return None
        try:
            return jwt.decode(auth[7:], SECRET, algorithms=["HS256"], audience="authenticated")["sub"]
        except Exception:
            return None

    def user_obj(self, uid, email):
        return {"id": uid, "aud": "authenticated", "role": "authenticated", "email": email, "app_metadata": {}, "user_metadata": {},
                "created_at": "2026-01-01T00:00:00Z"}

    # -------------------------------------------------- routing
    def do_GET(self):
        p = urlsplit(self.path)
        if p.path == "/data/meta.json":
            return self.send_json(200, {"v": 1, "institution": "Pharmaceutical Technical University", "semester": "Semester 1, 2026-27",
                                        "supabase": {"url": f"http://localhost:{self.server.server_port}", "anonKey": "anon-test", "emailDomain": "ptu-portal.local"}})
        if p.path.startswith("/auth/v1/user"):
            return self.auth_user()
        if p.path.startswith("/rest/v1/"):
            return self.rest("GET")
        return super().do_GET()

    def do_POST(self):
        p = urlsplit(self.path)
        if p.path == "/auth/v1/token":
            return self.token()
        if p.path == "/auth/v1/logout":
            self.send_response(204); self.end_headers(); return
        if p.path.startswith("/rest/v1/"):
            return self.rest("POST")
        self.send_json(404, {})

    def do_PATCH(self):
        return self.rest("PATCH")

    def do_DELETE(self):
        return self.rest("DELETE")

    def do_PUT(self):
        if urlsplit(self.path).path == "/auth/v1/user":
            uid, b = self.uid(), self.body()
            if not uid:
                return self.send_json(401, {"msg": "no"})
            with psycopg.connect(self.dsn, autocommit=True) as c:
                email = c.execute("update auth.users set encrypted_password=extensions.crypt(%s, extensions.gen_salt('bf')) where id=%s returning email", (b["password"], uid)).fetchone()[0]
            return self.send_json(200, self.user_obj(uid, email))
        self.send_json(404, {})

    # -------------------------------------------------- auth
    def token(self):
        b = self.body()
        with psycopg.connect(self.dsn, autocommit=True) as c:
            row = c.execute("select id::text, email from auth.users where email=%s and encrypted_password = extensions.crypt(%s, encrypted_password)", (b.get("email"), b.get("password"))).fetchone()
        if not row:
            return self.send_json(400, {"error": "invalid_grant", "error_description": "Invalid login credentials", "code": "invalid_credentials"})
        uid, email = row
        now = int(time.time())
        tok = jwt.encode({"sub": uid, "aud": "authenticated", "role": "authenticated", "email": email, "iat": now, "exp": now + 3600}, SECRET, algorithm="HS256")
        self.send_json(200, {"access_token": tok, "token_type": "bearer", "expires_in": 3600, "expires_at": now + 3600,
                             "refresh_token": uuid.uuid4().hex, "user": self.user_obj(uid, email)})

    def auth_user(self):
        uid = self.uid()
        if not uid:
            return self.send_json(401, {"msg": "invalid JWT"})
        with psycopg.connect(self.dsn, autocommit=True) as c:
            email = c.execute("select email from auth.users where id=%s", (uid,)).fetchone()[0]
        self.send_json(200, self.user_obj(uid, email))

    # -------------------------------------------------- PostgREST subset
    def rest(self, method):
        p = urlsplit(self.path)
        table = p.path.split("/")[-1] if "/rpc/" not in p.path else "rpc"
        q = parse_qsl(p.query, keep_blank_values=True)
        uid = self.uid()
        try:
            where, params = [], []
            for k, v in q:
                if k in RESERVED:
                    continue
                op, _, val = v.partition(".")
                if op == "in":
                    vals = split_list(val)
                    where.append(sql.SQL("{} = any(%s)").format(ident(k))); params.append(vals)
                elif op == "is":
                    where.append(sql.SQL("{} is " + ("not null" if val == "null" and False else "null")).format(ident(k)))
                elif op == "not" and val == "is.null":
                    where.append(sql.SQL("{} is not null").format(ident(k)))
                elif op in OPS:
                    where.append(sql.SQL("{} " + OPS[op] + " %s").format(ident(k))); params.append(val.strip('"'))
                else:
                    raise ValueError(f"unsupported filter {k}={v}")
            wsql = sql.SQL(" where ") + sql.SQL(" and ").join(where) if where else sql.SQL("")
            tbl = sql.Identifier("portal", table)
            qd = dict(q)
            with psycopg.connect(self.dsn) as c:
                if table == "rpc" or p.path.startswith("/rest/v1/rpc/"):
                    pass
                c.execute("set local role service_role" if self.is_service() else ("set local role authenticated" if uid else "set local role anon"))
                c.execute("select set_config('request.jwt.claim.sub', %s, true)", (uid or "",))
                role = "service_role" if self.is_service() else ("authenticated" if uid else "anon")
                c.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps({"role": role, "sub": uid or ""}),))
                if method == "GET":
                    cols = qd.get("select", "*")
                    csql = sql.SQL("*") if cols == "*" else sql.SQL(",").join(ident(x) for x in cols.split(","))
                    order = sql.SQL("")
                    if qd.get("order"):
                        parts = []
                        for o in qd["order"].split(","):
                            col, *mods = o.split(".")
                            parts.append(sql.SQL("{} {}").format(ident(col), sql.SQL("desc" if "desc" in mods else "asc")))
                        order = sql.SQL(" order by ") + sql.SQL(",").join(parts)
                    lim = sql.SQL("")
                    if "limit" in qd:
                        lim = sql.SQL(" limit {} offset {}").format(sql.Literal(int(qd["limit"])), sql.Literal(int(qd.get("offset", 0))))
                    cur = c.execute(sql.SQL("select row_to_json(t) from (select {} from {}{}{}{}) t").format(csql, tbl, wsql, order, lim), params)
                    rows = [r[0] for r in cur.fetchall()]
                    if "vnd.pgrst.object" in self.headers.get("Accept", ""):
                        if len(rows) != 1:
                            return self.send_json(406, {"message": "JSON object requested, multiple (or no) rows returned", "code": "PGRST116"})
                        return self.send_json(200, rows[0])
                    return self.send_json(200, rows, {"Content-Range": f"0-{max(len(rows) - 1, 0)}/*"})
                if method == "POST" and "/rpc/" in p.path:
                    fn = p.path.split("/rpc/")[1]
                    args = self.body() or {}
                    args = {k: (Jsonb(v) if isinstance(v, (dict, list)) else v) for k, v in args.items()}
                    named = sql.SQL(",").join(sql.SQL("{} => %s").format(ident(k)) for k in args)
                    rs = c.execute("select bool_or(proretset) from pg_proc where pronamespace = 'portal'::regnamespace and proname = %s", (fn,)).fetchone()[0]
                    if rs:
                        row = c.execute(sql.SQL("select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) from {}({}) t").format(sql.Identifier("portal", fn), named), list(args.values())).fetchone()
                    else:
                        row = c.execute(sql.SQL("select to_jsonb({}({}))").format(sql.Identifier("portal", fn), named), list(args.values())).fetchone()
                    c.commit()
                    return self.send_json(200, row[0])
                if method == "POST":
                    body = self.body()
                    body = body if isinstance(body, list) else [body]
                    if not body:
                        return self.send_json(201, [])
                    cols = list(body[0].keys())
                    conflict = qd.get("on_conflict")
                    pref = self.headers.get("Prefer", "")
                    if not conflict and "resolution=" in pref:  # PostgREST falls back to the primary key
                        conflict = ",".join(r[0] for r in c.execute(
                            "select a.attname from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=any(i.indkey) "
                            "where i.indrelid=%s::regclass and i.indisprimary", (f"portal.{table}",)).fetchall())
                    stmt = sql.SQL("insert into {} ({}) select {} from jsonb_populate_recordset(null::{}, %s::jsonb)").format(
                        tbl, sql.SQL(",").join(ident(x) for x in cols), sql.SQL(",").join(ident(x) for x in cols), tbl)
                    if conflict:
                        ccols = sql.SQL(",").join(ident(x) for x in conflict.split(","))
                        if "ignore-duplicates" in pref:
                            stmt += sql.SQL(" on conflict ({}) do nothing").format(ccols)
                        else:
                            upd = [x for x in cols if x not in conflict.split(",")]
                            stmt += sql.SQL(" on conflict ({}) do update set {}").format(ccols, sql.SQL(",").join(
                                sql.SQL("{} = excluded.{}").format(ident(x), ident(x)) for x in upd))
                    c.execute(stmt, (json.dumps(body),))
                    c.commit()
                    self.send_response(201); self.send_header("Content-Length", "0"); self.end_headers(); return
                if method == "PATCH":
                    body = self.body()
                    sets = sql.SQL(",").join(sql.SQL("{} = %s").format(ident(k)) for k in body)
                    vals = [Jsonb(v) if isinstance(v, dict) else v for v in body.values()]
                    cur = c.execute(sql.SQL("update {} set {}{}").format(tbl, sets, wsql), vals + params)
                    c.commit()
                    self.send_response(204); self.end_headers(); return
                if method == "DELETE":
                    c.execute(sql.SQL("delete from {}{}").format(tbl, wsql), params)
                    c.commit()
                    self.send_response(204); self.end_headers(); return
        except psycopg.errors.RaiseException as e:
            return self.send_json(400, {"message": str(e).split("\n")[0], "code": "P0001"})
        except psycopg.errors.InsufficientPrivilege as e:
            return self.send_json(403, {"message": str(e).split("\n")[0], "code": "42501"})
        except psycopg.Error as e:
            return self.send_json(400, {"message": str(e).split("\n")[0]})
        except ValueError as e:
            return self.send_json(400, {"message": str(e)})


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--dsn", required=True)
    ap.add_argument("--port", type=int, default=8766)
    a = ap.parse_args()
    H.dsn = a.dsn
    print(f"fake supabase on http://localhost:{a.port}")
    ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()
