#!/usr/bin/env python3
"""
Load the PTU timetable + attendance spreadsheets into Supabase and create a login
for every student, teacher and the administrator.

    pip install -r build/requirements.txt
    export SUPABASE_URL=https://<project>.supabase.co
    export SUPABASE_SERVICE_KEY=<service_role key>      # Project Settings → API (keep secret!)
    python build/supabase_import.py \
        --timetable data-source/timetable.xlsx \
        --timetable-json data-source/timetable.json \
        --attendance data-source/attendance.xlsx

Re-running is safe: reference data and timetable are refreshed, existing users keep
their passwords, and attendance marks already entered on the website are kept
(spreadsheet marks are only imported with --import-marks, which is the default the
first time, when the marks table is empty).

The service key bypasses all security rules. Never put it in the website or in git.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_data as bd  # noqa: E402  (re-uses the spreadsheet readers)

ROOT = bd.ROOT
CONFIG = bd.CONFIG
EMAIL_DOMAIN = CONFIG.get("loginEmailDomain", "ptu-portal.local")
CODE = {"P": "P", "AA": "AA", "UA": "UA"}


def _key(name):
    import re, unicodedata
    t = unicodedata.normalize("NFKD", str(name)).lower()
    t = re.sub(r"[\u2018\u2019\u02bb\u02bc`\u00b4'\u02b9\u2032]", "", t)
    return "".join(sorted(re.sub(r"[^a-z0-9 ]+", " ", t).split()))


def _lev(a, b):
    if abs(len(a) - len(b)) > 3: return 99
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def read_student_list(path):
    """The university's student list (columns F.I.Sh, Student ID, Email) -> [{name, sid, email}]."""
    import re, openpyxl
    out = {}
    wb = openpyxl.load_workbook(path, data_only=True)
    for ws in wb:
        rows = list(ws.iter_rows(values_only=True))
        for hi, r in enumerate(rows[:6]):
            h = [str(c or "").strip() for c in r]
            if any(x.lower() == "student id" for x in h) and any(re.match(r"f\.?\s?i\.?\s?sh", x, re.I) for x in h):
                ni = next(i for i, x in enumerate(h) if re.match(r"f\.?\s?i\.?\s?sh", x, re.I))
                si = next(i for i, x in enumerate(h) if x.lower() == "student id")
                ei = next((i for i, x in enumerate(h) if re.match(r"e-?mail$", x, re.I)), None)
                for r2 in rows[hi + 1:]:
                    name = " ".join(str(r2[ni] or "").split()); sid = str(r2[si] or "").strip()
                    if name and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{2,24}", sid):
                        out.setdefault(sid.lower(), {"name": name, "sid": sid, "email": str(r2[ei] or "").strip() if ei is not None else ""})
                break
    return list(out.values())


def match_students(listing, students):
    """students: {key: {first,last,middle}} -> {key: entry}. Exact name first, then one close spelling."""
    db = {k: _key(f"{s['last']} {s['first']} {s['middle'] or ''}") for k, s in students.items()}
    taken, got, rest = set(), {}, []
    for e in listing:
        c = [k for k, v in db.items() if v == _key(e["name"]) and k not in taken]
        if c: got[c[0]] = e; taken.add(c[0])
        else: rest.append(e)
    for e in rest:
        sc = sorted((_lev(_key(e["name"]), v), k) for k, v in db.items() if k not in taken)
        sc = [x for x in sc if x[0] <= 3]
        if sc and (len(sc) == 1 or sc[0][0] < sc[1][0]): got[sc[0][1]] = e; taken.add(sc[0][1])
        else: print(f"  Student list: no match in the register for {e['name']} ({e['sid']})")
    return got


def collect(args):
    tt = bd.load_timetable(Path(args.timetable), Path(args.timetable_json) if args.timetable_json else None)
    at = bd.load_attendance(Path(args.attendance))
    gmap = {k: v["timetableGroup"] for k, v in CONFIG["groups"].items()}
    code_of = {v: k for k, v in gmap.items()}
    s = at["settings"]

    rows = {t: [] for t in ("settings", "calendar_weeks", "calendar_notes", "groups", "teachers", "group_teachers",
                            "students", "contacts", "tt_modules", "lessons", "modules", "module_teachers", "sessions", "marks")}
    rows["settings"].append({"id": 1, "warn_ua": s["warnUA"], "at_risk": s["atRisk"], "meeting": s["meeting"],
                             "include_aa": s["includeAA"], "actions": s["actions"]})
    for cal in ("Semester", "Block", "Yonsei", "Ibn Sino"):
        for w in at["calendar"].get(cal, []):
            rows["calendar_weeks"].append({"calendar": cal, "wc": w["wc"], "label": w["label"]})
    seen_notes = set()
    for n in at["calendar"]["notes"]:
        if n["wc"] not in seen_notes:
            seen_notes.add(n["wc"]); rows["calendar_notes"].append({"wc": n["wc"], "text": n["text"]})

    for gid, g in tt["groups"].items():
        code = code_of.get(gid)
        rows["groups"].append({"id": gid, "code": code, "name": g["name"], "programme": g["programme"], "short": g["short"],
                               "calendar": at["groupCalendar"].get(code, "Semester") if code else "Semester", "color": g["color"]})
    for mid, m in tt["modules"].items():
        rows["tt_modules"].append({k: m.get(k) for k in ("id", "name", "short", "code", "tint", "ink", "edge")})
    for gid, sess in tt["sessions"].items():
        for x in sess:
            rows["lessons"].append({"id": f"{x['b']}:{x['d']}:{x['s']}", "group_id": gid, "date": x["d"], "start_min": x["s"],
                                    "end_min": x["e"], "module_id": x["m"], "type": x["t"], "lecturer_ids": x["l"],
                                    "room": x["r"], "week_type": x["wt"], "week_label": x["wl"]})

    # teachers (same rules as the static build)
    teachers = {}
    def teacher(name, lid=None):
        t = teachers.setdefault(name, {"name": name, "ids": set(), "groups": set(), "sheets": set()})
        if lid: t["ids"].add(lid)
        return t
    id_to_name = {lid: l["name"] for lid, l in tt["lecturers"].items()}
    for lid, l in tt["lecturers"].items():
        teacher(l["name"], lid)
    for gid, sess in tt["sessions"].items():
        for x in sess:
            for lid in x["l"]:
                teacher(id_to_name[lid], lid)["groups"].add(gid)
    for sheet, mod in at["modules"].items():
        names = set(mod["staff"]) | ({mod["leader"]} if mod["leader"] else set())
        tg = gmap.get(mod["group"])
        tms = CONFIG["moduleSheets"].get(sheet, [])
        for x in tt["sessions"].get(tg, []):
            if x["m"] in tms:
                names |= {id_to_name[l] for l in x["l"]}
        for n in names:
            teacher(n)["sheets"].add(sheet)
            if tg: teacher(n)["groups"].add(tg)

    creds_path = ROOT / "private" / "credentials.json"
    creds = json.loads(creds_path.read_text(encoding="utf-8")) if creds_path.exists() else {"_pepper": None}
    by_name = {v.get("name"): k for k, v in creds.items() if isinstance(v, dict) and v.get("role") == "teacher"}

    used, users = set(), []
    def uname(base):
        u, i = base, 2
        while u in used:
            u, i = f"{base}{i}", i + 1
        used.add(u); return u

    teacher_id = {}
    for name, t in sorted(teachers.items()):
        if not t["groups"] and not t["sheets"]:
            continue
        parts = name.split()
        u = by_name.get(name) or uname(bd.ascii_slug(f"{parts[0][0]}.{parts[-1]}") if len(parts) > 1 else bd.ascii_slug(name))
        used.add(u)
        teacher_id[name] = u
        rows["teachers"].append({"id": u, "name": name, "lecturer_ids": sorted(t["ids"])})
        for g in sorted(t["groups"]):
            rows["group_teachers"].append({"group_id": g, "teacher_id": u})
        users.append({"username": u, "role": "teacher", "teacher_id": u, "display_name": name})

    ids = {}
    sl = Path(args.students) if getattr(args, "students", None) else ROOT / "data-source" / "students.xlsx"
    if sl.exists():
        ids = match_students(read_student_list(sl), at["students"])
        print(f"Student list {sl.name}: {len(ids)} of {len(at['students'])} students matched")
    for key, st in sorted(at["students"].items(), key=lambda kv: (kv[1]["group"], kv[1]["no"])):
        if key in ids:
            rows["contacts"].append({"kind": "student", "ref": key, "email": ids[key]["email"]}) if ids[key]["email"] else None
        rows["students"].append({"id": key, "group_code": st["group"], "group_id": gmap.get(st["group"]), "no": st["no"],
                                 "first_name": st["first"], "last_name": st["last"], "middle_name": st["middle"],
                                 "status": st["status"], "programme": st["programme"], "level": str(st["level"] or ""),
                                 "ptu_id": ids[key]["sid"] if key in ids else None})
        same = (st["last"], st["first"], st["middle"])
        dup = ids and key not in ids and any((a["last"], a["first"], a["middle"]) == same for k, a in at["students"].items() if k in ids)
        if dup:
            print(f"  {key} is a second register row of {st['last']} {st['first']} (already has a Student ID login): no login created")
        if (st["status"] == "Active" or args.include_inactive) and not dup:
            old = f"{st['group'].lower()}-{st['no']:02d}"
            u = uname(ids[key]["sid"].lower() if key in ids else old)   # login = Student ID when the student list is available
            users.append({"username": u, "role": "student", "student_id": key, "display_name": f"{st['last']} {st['first']}", "old_username": old})
    users.append({"username": uname("admin"), "role": "admin", "display_name": "Academic Administration"})

    for sheet, mod in at["modules"].items():
        if "sessions" not in mod:
            continue
        rows["modules"].append({"id": sheet, "group_id": gmap.get(mod["group"]), "group_code": mod["group"], "code": mod["code"],
                                "name": mod["name"], "leader": mod["leader"], "planned": mod["planned"],
                                "timetable_modules": CONFIG["moduleSheets"].get(sheet, [])})
        names = set(mod["staff"]) | ({mod["leader"]} if mod["leader"] else set())
        tg = gmap.get(mod["group"])
        for x in tt["sessions"].get(tg, []):
            if x["m"] in CONFIG["moduleSheets"].get(sheet, []):
                names |= {id_to_name[l] for l in x["l"]}
        for n in sorted(names):
            if n in teacher_id:
                rows["module_teachers"].append({"module_id": sheet, "teacher_id": teacher_id[n]})
        for i, se in enumerate(mod["sessions"]):
            rows["sessions"].append({"module_id": sheet, "seq": i + 1, "wk": se["wk"] if isinstance(se["wk"], int) else None,
                                     "tw": se["tw"], "date": se["date"], "day": se["day"], "time": se["time"],
                                     "type": se["type"], "status": se["status"]})
            for key, marks in mod["marks"].items():
                if key in at["students"] and marks[i]:
                    rows["marks"].append({"module_id": sheet, "seq": i + 1, "student_id": key, "code": marks[i]})

    for u in users:
        u["password"] = (creds.get(u["username"]) or creds.get(u.get("old_username") or "") or {}).get("password") or bd.new_password()
        creds[u["username"]] = {"password": u["password"], "role": u["role"], "name": u["display_name"]}
    creds_path.parent.mkdir(exist_ok=True)
    creds_path.write_text(json.dumps(creds, indent=2, ensure_ascii=False), encoding="utf-8")
    import csv
    with open(ROOT / "private" / "credentials.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f); w.writerow(["Role", "Username", "Password", "Name"])
        order = {"admin": 0, "teacher": 1, "student": 2}
        for u in sorted(users, key=lambda u: (order[u["role"]], u["username"])):
            w.writerow([u["role"], u["username"], u["password"], u["display_name"]])
    return rows, users


# ------------------------------------------------------------------------- SQL output (local testing)
def sql_literal(v):
    if v is None: return "null"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, (int, float)): return repr(v)
    if isinstance(v, (list, set)): return "array[" + ",".join(sql_literal(x) for x in v) + "]::text[]"
    if isinstance(v, dict): return sql_literal(json.dumps(v, ensure_ascii=False)) + "::jsonb"
    return "'" + str(v).replace("'", "''") + "'"


def write_sql(rows, users, path, with_auth):
    out = ["begin;"]
    for t in ("settings", "calendar_weeks", "calendar_notes", "groups", "teachers", "group_teachers", "students", "contacts",
              "tt_modules", "lessons", "modules", "module_teachers", "sessions"):
        for r in rows[t]:
            cols = ",".join(r.keys())
            out.append(f"insert into portal.{t} ({cols}) values ({','.join(sql_literal(v) for v in r.values())}) on conflict do nothing;")
    for r in rows["marks"]:
        out.append("insert into portal.marks (session_id, student_id, code) select id, "
                   f"{sql_literal(r['student_id'])}, {sql_literal(r['code'])} from portal.sessions where module_id={sql_literal(r['module_id'])} and seq={r['seq']} on conflict do nothing;")
    if with_auth:
        for u in users:
            out.append(f"insert into auth.users (id, email, password_plain) values (gen_random_uuid(), {sql_literal(u['username'] + '@' + EMAIL_DOMAIN)}, {sql_literal(u['password'])}) on conflict do nothing;")
            out.append(f"insert into portal.profiles (user_id, username, role, student_id, teacher_id, display_name) select id, "
                       f"{sql_literal(u['username'])}, {sql_literal(u['role'])}, {sql_literal(u.get('student_id'))}, {sql_literal(u.get('teacher_id'))}, {sql_literal(u['display_name'])} "
                       f"from auth.users where email={sql_literal(u['username'] + '@' + EMAIL_DOMAIN)} on conflict do nothing;")
    out.append("commit;")
    Path(path).write_text("\n".join(out), encoding="utf-8")
    print(f"Wrote {path}")


# ------------------------------------------------------------------------- Supabase REST
class Supa:
    def __init__(self, url, key):
        self.url, self.key = url.rstrip("/"), key

    def req(self, method, path, body=None, headers=None):
        h = {"apikey": self.key, "Authorization": f"Bearer {self.key}", "Content-Type": "application/json"}
        h.update(headers or {})
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        r = urllib.request.Request(self.url + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, timeout=120) as resp:
                txt = resp.read().decode()
                return json.loads(txt) if txt else None
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"{method} {path} -> {e.code}: {e.read().decode()[:400]}") from None

    def rest(self, method, table, body=None, query="", prefer="return=minimal"):
        return self.req(method, f"/rest/v1/{table}{query}", body,
                        {"Accept-Profile": "portal", "Content-Profile": "portal", "Prefer": prefer})

    def upsert(self, table, rows, on_conflict=None, ignore=False):
        q = f"?on_conflict={on_conflict}" if on_conflict else ""
        pref = ("resolution=ignore-duplicates" if ignore else "resolution=merge-duplicates") + ",return=minimal"
        for i in range(0, len(rows), 500):
            self.rest("POST", table, rows[i:i + 500], q, pref)
        print(f"  {table}: {len(rows)} rows")

    def all(self, table, select="*", query=""):
        out, start = [], 0
        while True:
            chunk = self.req("GET", f"/rest/v1/{table}?select={select}{query}", None,
                             {"Accept-Profile": "portal", "Range": f"{start}-{start + 999}"})
            out += chunk
            if len(chunk) < 1000: return out
            start += 1000


def push(rows, users, url, key, import_marks):
    s = Supa(url, key)
    print("Uploading data…")
    for t, conflict in (("settings", "id"), ("calendar_weeks", "calendar,wc"), ("calendar_notes", "wc"), ("groups", "id"),
                        ("teachers", "id"), ("group_teachers", "group_id,teacher_id"), ("students", "id"), ("contacts", "kind,ref"),
                        ("tt_modules", "id"), ("modules", "id"), ("module_teachers", "module_id,teacher_id")):
        s.upsert(t, rows[t], conflict)
    # timetable lessons: replace completely (the timetable file is the source of truth)
    s.rest("DELETE", "lessons", query="?id=not.is.null")
    s.upsert("lessons", rows["lessons"], "id")
    s.upsert("sessions", rows["sessions"], "module_id,seq")

    existing_marks = s.req("GET", "/rest/v1/marks?select=session_id&limit=1", None, {"Accept-Profile": "portal"})
    if import_marks or not existing_marks:
        ids = {(r["module_id"], r["seq"]): r["id"] for r in s.all("sessions", "id,module_id,seq")}
        marks = [{"session_id": ids[(r["module_id"], r["seq"])], "student_id": r["student_id"], "code": r["code"]}
                 for r in rows["marks"] if (r["module_id"], r["seq"]) in ids]
        # never overwrite marks teachers entered on the website
        s.upsert("marks", marks, "session_id,student_id", ignore=True)
    else:
        print("  marks: kept (website already has attendance; pass --import-marks to add spreadsheet marks)")

    print("Creating logins…")
    existing = {}
    page = 1
    while True:
        res = s.req("GET", f"/auth/v1/admin/users?page={page}&per_page=1000")
        batch = res.get("users", []) if isinstance(res, dict) else res
        for u in batch:
            existing[u["email"]] = u["id"]
        if len(batch) < 1000: break
        page += 1
    profiles, created = [], 0
    for u in users:
        email = f"{u['username']}@{EMAIL_DOMAIN}"
        uid = existing.get(email)
        if not uid:
            res = s.req("POST", "/auth/v1/admin/users", {"email": email, "password": u["password"], "email_confirm": True,
                                                         "user_metadata": {"username": u["username"]}})
            uid = res["id"]; created += 1
        profiles.append({"user_id": uid, "username": u["username"], "role": u["role"], "student_id": u.get("student_id"),
                         "teacher_id": u.get("teacher_id"), "display_name": u["display_name"]})
    s.upsert("profiles", profiles, "user_id")
    print(f"  {created} new logins, {len(users) - created} already existed")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--timetable", required=True)
    ap.add_argument("--timetable-json")
    ap.add_argument("--attendance", required=True)
    ap.add_argument("--students", help="the university student list (xlsx with F.I.Sh, Student ID, Email); default data-source/students.xlsx")
    ap.add_argument("--include-inactive", action="store_true")
    ap.add_argument("--import-marks", action="store_true", help="also import spreadsheet marks when the website already has some")
    ap.add_argument("--sql", help="write a SQL file instead of uploading (for local testing)")
    ap.add_argument("--sql-with-local-auth", action="store_true", help=argparse.SUPPRESS)
    a = ap.parse_args()
    rows, users = collect(a)
    if a.sql:
        write_sql(rows, users, a.sql, a.sql_with_local_auth)
    else:
        url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
        if not url or not key:
            sys.exit("Set SUPABASE_URL and SUPABASE_SERVICE_KEY (service_role key) first.")
        push(rows, users, url, key, a.import_marks)
        anon = os.environ.get("SUPABASE_ANON_KEY")
        if anon:
            meta = {"v": 1, "institution": "Pharmaceutical Technical University", "semester": "Semester 1, 2026-27",
                    "supabase": {"url": url.rstrip("/"), "anonKey": anon, "emailDomain": EMAIL_DOMAIN}}
            (ROOT / "site" / "data" / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
            print("Switched the website to live mode (site/data/meta.json). Commit and push it.")
    print("Done. Logins are in private/credentials.csv")
