#!/usr/bin/env python3
"""
PTU Portal data builder.

Reads the three source files (timetable workbook, timetable JSON export and the
attendance tracker workbook), joins them, and writes ONE ENCRYPTED DATA BUNDLE PER
ACCOUNT into site/data/u/.  Each bundle can only be opened with that account's
password (PBKDF2-SHA256 -> AES-256-GCM), so a student can never read another
student's timetable or attendance, even though the site is static.

Usage (from the repository root):
    pip install -r build/requirements.txt
    python build/build_data.py \
        --timetable "data-source/PTU_new_timetable.xlsx" \
        --timetable-json "data-source/timetable.json" \
        --attendance "data-source/PTU_Attendance_Tracker.xlsx"

Passwords are kept in private/credentials.json (git-ignored) and re-used on every
rebuild, so people keep the same password when you refresh the data. A printable
list is written to private/credentials.csv.
"""
from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import gzip
import hashlib
import json
import os
import re
import secrets
import sys
import unicodedata
import warnings
from collections import defaultdict
from pathlib import Path

import openpyxl
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

warnings.filterwarnings("ignore", category=UserWarning)

ROOT = Path(__file__).resolve().parent.parent
CONFIG = json.loads((ROOT / "build" / "config.json").read_text(encoding="utf-8"))
PBKDF2_ITERATIONS = 250_000
BUNDLE_VERSION = 1
DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"  # no 0/o/1/l/i to avoid confusion


# --------------------------------------------------------------------------- helpers
def iso(d) -> str | None:
    if isinstance(d, dt.datetime):
        return d.date().isoformat()
    if isinstance(d, dt.date):
        return d.isoformat()
    if isinstance(d, str):
        s = d.strip()
        for fmt in ("%d.%m.%y", "%d.%m.%Y", "%Y-%m-%d", "%d/%m/%Y", "%d/%m/%y"):
            try:
                return dt.datetime.strptime(s, fmt).date().isoformat()
            except ValueError:
                pass
    return None


def clean(v):
    if v is None:
        return None
    if isinstance(v, str):
        v = re.sub(r"\s+", " ", v).strip()
        return v or None
    return v


def ascii_slug(text: str) -> str:
    text = text.replace("'", "").replace("’", "").replace("`", "")
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", ".", text.lower()).strip(".")


def norm_teacher(name: str | None) -> str | None:
    name = clean(name)
    if not name:
        return None
    name = re.sub(r"^(dr\.?|prof\.?)\s*", "", name, flags=re.I).strip()
    name = CONFIG["teacherAliases"].get(name, name)
    if name in CONFIG["notATeacher"]:
        return None
    return name


def split_people(text: str | None) -> list[str]:
    out = []
    for part in re.split(r"[;&,]", text or ""):
        n = norm_teacher(part)
        if n:
            out.append(n)
    return out


def short_name(name: str) -> str:
    if not name:
        return name
    if name.lower() == "tutoring hour":
        return "Tutoring"
    return name if len(name) <= 22 else re.sub(r"\s+(and|&|of|for|in|to)\s+", " ", name)[:22].rstrip() + "…"


def rows_of(ws):
    return [list(r) for r in ws.iter_rows(values_only=True)]


def hue_colors(key: str):
    h = int(hashlib.md5(key.encode()).hexdigest()[:6], 16) % 360
    return {
        "tint": f"hsl({h} 60% 93%)",
        "ink": f"hsl({h} 55% 28%)",
        "edge": f"hsl({h} 50% 50%)",
    }


# --------------------------------------------------------------------------- timetable
def load_timetable(xlsx_path: Path, json_path: Path | None):
    wb = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=True)
    tjson = json.loads(json_path.read_text(encoding="utf-8")) if json_path else {}

    json_modules = {m["id"]: m for m in tjson.get("modules", [])}
    json_progs = {p["id"]: p for p in tjson.get("programmes", [])}

    # Programme short names from the FACULTIES sheet (name -> short)
    shorts = {}
    if "FACULTIES" in wb.sheetnames:
        for r in rows_of(wb["FACULTIES"])[4:]:
            if r and r[0] and r[1]:
                shorts[clean(r[0])] = clean(r[1])

    lecturers = {}
    if "LECTURERS" in wb.sheetnames:
        for r in rows_of(wb["LECTURERS"])[4:]:
            if r and len(r) > 2 and r[1] and r[2]:
                name = clean(r[1])
                if name in CONFIG["notATeacher"]:
                    continue
                lecturers[str(r[2])] = {"id": str(r[2]), "name": name}
    for l in tjson.get("lecturers", []):
        if l["name"] not in CONFIG["notATeacher"]:
            lecturers.setdefault(l["id"], {"id": l["id"], "name": l["name"]})

    groups, modules, sessions = {}, {}, defaultdict(list)
    ws = wb["__SOURCE_SCHEDULE"]
    header = None
    for r in ws.iter_rows(values_only=True):
        if header is None:
            header = [clean(h) for h in r]
            col = {h: i for i, h in enumerate(header)}
            continue
        if not r[col["Block ID"]]:
            continue
        g = r[col["Group ID"]]
        prog_id = r[col["Programme ID"]]
        prog_name = clean(r[col["Programme"]])
        if g not in groups:
            jp = json_progs.get(prog_id, {})
            groups[g] = {
                "id": g,
                "name": clean(r[col["Group"]]),
                "programmeId": prog_id,
                "programme": prog_name,
                "short": shorts.get(prog_name) or jp.get("short") or prog_name,
                "color": jp.get("color") or hue_colors(prog_id)["edge"],
            }
        mid = r[col["Module ID"]]
        if mid not in modules:
            jm = json_modules.get(mid, {})
            colors = (
                {"tint": jm["tint"], "ink": jm["ink"], "edge": jm["edge"]}
                if jm.get("tint")
                else hue_colors(mid)
            )
            modules[mid] = {
                "id": mid,
                "name": clean(r[col["Module Name"]]),
                "short": (jm.get("short") if jm and clean(jm.get("name")) == clean(r[col["Module Name"]]) else None) or short_name(clean(r[col["Module Name"]])),
                "code": jm.get("code"),
                **colors,
            }
        lect_ids = [x.strip() for x in str(r[col["Lecturer IDs"]] or "").split("|") if x.strip()]
        lect_ids = [x for x in lect_ids if x in lecturers]
        sessions[g].append(
            {
                "d": iso(r[col["Date"]]),
                "s": int(r[col["Start Min"]]),
                "e": int(r[col["End Min"]]),
                "m": mid,
                "t": clean(r[col["Type"]]),
                "l": lect_ids,
                "r": clean(r[col["Room"]]),
                "wt": clean(r[col["Week Type"]]) or "Teaching",
                "wl": clean(r[col["Week Label"]]),
                "b": r[col["Block ID"]],
            }
        )
    for g in sessions:
        sessions[g].sort(key=lambda x: (x["d"], x["s"]))
    print(f"  timetable: {len(groups)} groups, {len(modules)} modules, "
          f"{len(lecturers)} lecturers, {sum(len(v) for v in sessions.values())} lessons")
    return {"groups": groups, "modules": modules, "lecturers": lecturers, "sessions": sessions}


# --------------------------------------------------------------------------- attendance
def find_row(rows, col, label):
    for i, r in enumerate(rows[:30]):
        if len(r) > col and clean(r[col]) == label:
            return i
    return None


def load_attendance(xlsx_path: Path):
    wb = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=True)

    # Settings / thresholds
    s = rows_of(wb["Settings"])
    settings = {"warnUA": 0.10, "atRisk": 0.20, "meeting": 0.50, "includeAA": True,
                "codes": {"P": "Present", "AA": "Authorised absence", "UA": "Unauthorised absence"},
                "actions": {}}
    for r in s:
        if not r or not r[0]:
            continue
        k = clean(r[0])
        if k.startswith("Warning: unauthorised absence above"):
            settings["warnUA"] = float(r[1])
        elif k.startswith("At risk: total absence above"):
            settings["atRisk"] = float(r[1])
        elif k.startswith("Meeting: absence at or above"):
            settings["meeting"] = float(r[1])
        elif k.startswith("Include authorised absence"):
            settings["includeAA"] = str(r[1]).strip().lower().startswith("y")
        elif k in ("OK", "WARNING", "AT RISK", "MEETING", "No data", "Inactive") and len(r) > 1 and r[1]:
            settings["actions"][k] = clean(r[1])

    # Calendar (week numbers per calendar type)
    cal_rows = rows_of(wb["Calendar"])
    hdr = next(i for i, r in enumerate(cal_rows) if r and clean(r[0]) == "Week No.")
    calendar = {"Semester": [], "Block": [], "Yonsei": [], "Ibn Sino": [], "notes": []}
    for r in cal_rows[hdr + 1:]:
        if r[0] is not None and isinstance(r[1], (dt.date, dt.datetime)):
            wc = iso(r[1])
            calendar["Semester"].append({"wc": wc, "label": clean(r[2])})
            calendar["Block"].append({"wc": wc, "label": clean(r[3])})
            calendar["Yonsei"].append({"wc": wc, "label": clean(r[4])})
            if clean(r[5]):
                calendar["notes"].append({"wc": wc, "text": clean(r[5]).lstrip("* ")})
        if len(r) > 8 and isinstance(r[8], (dt.date, dt.datetime)):
            calendar["Ibn Sino"].append({"wc": iso(r[8]), "label": clean(r[9])})

    # Students
    students = {}
    for r in rows_of(wb["Students"])[4:]:
        if not r or not r[1] or r[2] is None:
            continue
        grp = str(clean(r[1]))
        key = f"{grp}|{int(r[2])}"
        students[key] = {
            "key": key, "group": grp, "no": int(r[2]),
            "first": clean(r[3]), "last": clean(r[4]), "middle": clean(r[5]),
            "status": clean(r[6]) or "Active",
            "programme": clean(r[7]), "level": r[8],
        }

    # Module register
    modules = {}
    group_calendar = {}
    for r in rows_of(wb["Modules"])[4:]:
        if not r or not r[0]:
            continue
        sheet = clean(r[0])
        grp = str(clean(r[1]))
        group_calendar[grp] = clean(r[4]) or "Semester"
        modules[sheet] = {
            "sheet": sheet, "group": grp, "programme": clean(r[2]), "level": r[3],
            "calendar": clean(r[4]), "code": clean(r[5]), "name": clean(r[6]),
            "leader": norm_teacher(r[7]), "staff": split_people(r[8]),
            "plannedRegister": r[9], "status": clean(r[10]),
        }

    # Module sheets (the actual attendance marks). The register may use a different
    # sheet name than the tab (e.g. "308_History" vs tab "History_308").
    tab_for = {}
    for sheet in modules:
        if sheet in wb.sheetnames:
            tab_for[sheet] = sheet
        else:
            parts = sheet.split("_", 1)
            alt = f"{parts[1]}_{parts[0]}" if len(parts) == 2 else sheet
            if alt in wb.sheetnames:
                tab_for[sheet] = alt
            else:
                print(f"  ! module sheet {sheet} not found in workbook", file=sys.stderr)

    for sheet, tab in tab_for.items():
        rows = rows_of(wb[tab])
        L = 4  # labels live in column E
        idx = {name: find_row(rows, L, name) for name in (
            "Week no.", "Teaching week", "Week commencing", "Day", "Class type",
            "Time", "Date (enter)", "Session status")}
        head = next(i for i, r in enumerate(rows) if r and clean(r[0]) == "No.")
        first_col = 16
        sessions = []
        for c in range(first_col, len(rows[head])):
            get = lambda name: (rows[idx[name]][c] if idx[name] is not None and c < len(rows[idx[name]]) else None)
            wk = get("Week no.")
            has_marks = any(len(r) > c and isinstance(r[c], str) and r[c].strip()
                            for r in rows[head + 1:] if r and isinstance(r[0], (int, float)))
            if (wk is None or wk == "") and not has_marks:
                continue  # spare column, nothing recorded
            wc = iso(get("Week commencing"))
            day = clean(get("Day"))
            sched = None
            if wc and day in DAY_NAMES:
                w = dt.date.fromisoformat(wc)
                monday = w - dt.timedelta(days=w.weekday())  # some sheets hold the lesson date, not the Monday
                sched = (monday + dt.timedelta(days=DAY_NAMES.index(day))).isoformat()
            entered = iso(get("Date (enter)"))
            if entered and sched and abs((dt.date.fromisoformat(entered) - dt.date.fromisoformat(sched)).days) > 6:
                entered = None  # obvious typo in the entered date; fall back to the timetable date
            sessions.append({
                "col": c, "wk": wk, "tw": clean(get("Teaching week")), "wc": wc, "day": day,
                "type": clean(get("Class type")), "time": clean(get("Time")),
                "date": sched or entered, "held": entered if entered and entered != sched else None,
                "status": clean(get("Session status")) if clean(get("Session status")) in ("Cancelled", "Public holiday", "Rescheduled") else None,
            })
        mod = modules[sheet]
        mod["tab"] = tab
        mod["sessions"] = [{k: v for k, v in s.items() if k != "col"} for s in sessions]
        # Official denominator: the sheet's own "Planned module hours (= 100%)" cell.
        planned_cell = None
        if idx["Week no."] is not None:
            r = rows[idx["Week no."]]
            if len(r) > 11 and clean(r[6]) and str(r[6]).startswith("Planned") and isinstance(r[11], (int, float)):
                planned_cell = int(r[11])
        mod["planned"] = planned_cell or sum(1 for s in sessions if not s["status"])
        marks = {}
        for r in rows[head + 1:]:
            if len(r) < 3 or r[0] is None or not clean(r[2]):
                continue
            try:
                no = int(r[0])
            except (TypeError, ValueError):
                continue
            grp = str(clean(r[1]) or mod["group"])
            key = f"{grp}|{no}"
            m = []
            for s in sessions:
                v = r[s["col"]] if s["col"] < len(r) else None
                v = (clean(v) or "").upper() if isinstance(v, str) else ""
                m.append(v if v in ("P", "AA", "UA") else "")
            marks[key] = m
        mod["marks"] = marks

    print(f"  attendance: {len(students)} students, {len(modules)} module sheets")
    return {"settings": settings, "calendar": calendar, "students": students,
            "modules": modules, "groupCalendar": group_calendar}


def stats_for(marks, sessions, planned, settings, status):
    p = aa = ua = rec = missing = 0
    for m, s in zip(marks, sessions):
        if s["status"]:
            continue
        if m == "P":
            p += 1
        elif m == "AA":
            aa += 1
        elif m == "UA":
            ua += 1
        if m:
            rec += 1
        elif s["date"] and s["date"] <= dt.date.today().isoformat():
            missing += 1
    den = planned or 1
    absence = (ua + aa) if settings["includeAA"] else ua
    out = {"P": p, "AA": aa, "UA": ua, "rec": rec, "planned": planned,
           "presentPct": p / den, "uaPct": ua / den, "absPct": (ua + aa) / den,
           "flagPct": absence / den}
    if status != "Active":
        flag = "Inactive"
    elif rec == 0:
        flag = "No data"
    elif out["flagPct"] >= settings["meeting"]:
        flag = "MEETING"
    elif out["flagPct"] > settings["atRisk"]:
        flag = "AT RISK"
    elif out["uaPct"] > settings["warnUA"]:
        flag = "WARNING"
    else:
        flag = "OK"
    out["flag"] = flag
    out["recPct"] = p / rec if rec else None
    return out


# --------------------------------------------------------------------------- crypto
def derive_key(password: str, salt: bytes) -> bytes:
    kdf = PBKDF2HMAC(algorithm=SHA256(), length=32, salt=salt, iterations=PBKDF2_ITERATIONS)
    return kdf.derive(password.encode("utf-8"))


def encrypt_bundle(obj, password: str) -> dict:
    raw = gzip.compress(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), 9)
    salt, iv = os.urandom(16), os.urandom(12)
    ct = AESGCM(derive_key(password, salt)).encrypt(iv, raw, None)
    b64 = lambda b: base64.b64encode(b).decode()
    return {"v": BUNDLE_VERSION, "kdf": "PBKDF2-SHA256", "iter": PBKDF2_ITERATIONS,
            "salt": b64(salt), "iv": b64(iv), "ct": b64(ct)}


def bundle_name(username: str, pepper: str) -> str:
    return hashlib.sha256(f"{pepper}:{username.strip().lower()}".encode()).hexdigest()[:32]


def new_password() -> str:
    a = "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(4))
    b = "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(4))
    c = "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(4))
    return f"{a}-{b}-{c}"


# --------------------------------------------------------------------------- main build
def build(args):
    print("Reading timetable…")
    tt = load_timetable(Path(args.timetable), Path(args.timetable_json) if args.timetable_json else None)
    print("Reading attendance…")
    at = load_attendance(Path(args.attendance))
    settings = at["settings"]

    group_map = {k: v["timetableGroup"] for k, v in CONFIG["groups"].items()}
    tt_to_att = {v: k for k, v in group_map.items()}

    # ---- Calendar per timetable group
    for gid, g in tt["groups"].items():
        att_group = tt_to_att.get(gid)
        g["attGroup"] = att_group
        g["calendar"] = at["groupCalendar"].get(att_group, "Semester") if att_group else "Semester"

    # ---- compute per-student stats on every module sheet
    att_modules = at["modules"]
    for sheet, mod in att_modules.items():
        mod["timetableModules"] = CONFIG["moduleSheets"].get(sheet, [])
        mod["timetableGroup"] = group_map.get(mod["group"])
        mod["stats"] = {}
        for key, marks in mod.get("marks", {}).items():
            st = at["students"].get(key, {}).get("status", "Active")
            mod["stats"][key] = stats_for(marks, mod["sessions"], mod["planned"], settings, st)

    # ---- validate against the workbook's own Summary sheet (sanity check)
    validate_against_summary(Path(args.attendance), at)

    # ---- teachers
    teachers = {}  # canonical name -> record

    def teacher(name, tid=None):
        if name not in teachers:
            teachers[name] = {"name": name, "ids": set(), "groups": set(), "sheets": set()}
        if tid:
            teachers[name]["ids"].add(tid)
        return teachers[name]

    for lid, l in tt["lecturers"].items():
        teacher(l["name"], lid)
    id_to_name = {lid: l["name"] for lid, l in tt["lecturers"].items()}

    for gid, sess in tt["sessions"].items():
        for s in sess:
            for lid in s["l"]:
                teacher(id_to_name[lid], lid)["groups"].add(gid)

    for sheet, mod in att_modules.items():
        names = set(mod["staff"]) | ({mod["leader"]} if mod["leader"] else set())
        tg = mod["timetableGroup"]
        for s in tt["sessions"].get(tg, []):
            if s["m"] in mod["timetableModules"]:
                names |= {id_to_name[lid] for lid in s["l"]}
        mod["teachers"] = sorted(names)
        for n in names:
            t = teacher(n)
            t["sheets"].add(sheet)
            if tg:
                t["groups"].add(tg)

    # ---- accounts
    cred_path = ROOT / "private" / "credentials.json"
    creds = json.loads(cred_path.read_text(encoding="utf-8")) if cred_path.exists() else {}
    pepper = creds.get("_pepper") or secrets.token_hex(16)
    creds["_pepper"] = pepper
    accounts = []
    used = set()

    def uname(base):
        u, i = base, 2
        while u in used:
            u, i = f"{base}{i}", i + 1
        used.add(u)
        return u

    for key, s in sorted(at["students"].items(), key=lambda kv: (kv[1]["group"], kv[1]["no"])):
        if s["status"] != "Active" and not args.include_inactive:
            continue
        accounts.append({"role": "student", "username": uname(f"{s['group'].lower()}-{s['no']:02d}"), "ref": key,
                         "display": f"{s['last']} {s['first']}"})
    for name, t in sorted(teachers.items()):
        if not t["groups"] and not t["sheets"]:
            continue
        parts = name.split()
        base = ascii_slug(f"{parts[0][0]}.{parts[-1]}") if len(parts) > 1 else ascii_slug(name)
        accounts.append({"role": "teacher", "username": uname(base), "ref": name, "display": name})
    accounts.append({"role": "admin", "username": uname("admin"), "ref": "admin", "display": "Academic Administration"})

    # ---- shared pieces
    def cal_for(group_ids):
        cals = {tt["groups"][g]["calendar"] for g in group_ids if g in tt["groups"]} | {"Semester"}
        return {c: at["calendar"][c] for c in cals if c in at["calendar"]} | {"notes": at["calendar"]["notes"]}

    def tt_payload(group_ids, extra_lecturer_ids=()):
        group_ids = [g for g in group_ids if g in tt["groups"]]
        mods, lects = set(), set(extra_lecturer_ids)
        groups = {}
        for g in group_ids:
            sess = tt["sessions"][g]
            groups[g] = {**tt["groups"][g],
                         "sessions": [[s["d"], s["s"], s["e"], s["m"], s["t"], s["l"], s["r"], s["wt"], s["wl"]] for s in sess]}
            for s in sess:
                mods.add(s["m"]); lects.update(s["l"])
        return {"groups": groups,
                "modules": {m: tt["modules"][m] for m in sorted(mods)},
                "lecturers": {l: tt["lecturers"][l]["name"] for l in sorted(lects) if l in tt["lecturers"]}}

    def module_meta(mod):
        return {k: mod[k] for k in ("sheet", "group", "programme", "level", "calendar", "code", "name",
                                    "leader", "teachers", "planned", "sessions", "timetableGroup")}

    def student_row(key, mod):
        s = at["students"].get(key, {"first": "?", "last": key, "middle": None, "status": "Active", "no": None})
        return {"key": key, "no": s.get("no"), "first": s["first"], "last": s["last"], "middle": s.get("middle"),
                "status": s["status"], "marks": "".join({"P": "P", "AA": "A", "UA": "U", "": "."}[m] for m in mod["marks"][key]),
                "stats": mod["stats"][key]}

    out_dir = ROOT / "site" / "data" / "u"
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.json"):
        old.unlink()

    generated = dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    rows_csv = []
    for acc in accounts:
        u = acc["username"]
        pw = creds.get(u, {}).get("password") or new_password()
        creds[u] = {"password": pw, "role": acc["role"], "name": acc["display"]}
        common = {"v": BUNDLE_VERSION, "generated": generated, "settings": settings, "username": u, "role": acc["role"]}

        if acc["role"] == "student":
            s = at["students"][acc["ref"]]
            tg = group_map.get(s["group"])
            mods = [m for m in att_modules.values() if acc["ref"] in m.get("marks", {})]
            bundle = {**common,
                      "user": {"name": f"{s['last']} {s['first']}", "first": s["first"], "last": s["last"],
                               "middle": s["middle"], "group": s["group"], "no": s["no"],
                               "programme": s["programme"], "level": s["level"], "status": s["status"],
                               "timetableGroup": tg},
                      "calendar": cal_for([tg] if tg else []),
                      "timetable": tt_payload([tg] if tg else []),
                      "attendance": [{**module_meta(m), "me": student_row(acc["ref"], m)} for m in mods]}
        elif acc["role"] == "teacher":
            t = teachers[acc["ref"]]
            gids = sorted(t["groups"])
            mods = [att_modules[sh] for sh in sorted(t["sheets"]) if "marks" in att_modules[sh]]
            bundle = {**common,
                      "user": {"name": t["name"], "lecturerIds": sorted(t["ids"])},
                      "calendar": cal_for(gids),
                      "timetable": tt_payload(gids, t["ids"]),
                      "attendance": [{**module_meta(m), "students": [student_row(k, m) for k in sorted(m["marks"], key=lambda k: int(k.split("|")[1]))]} for m in mods]}
        else:
            gids = sorted(tt["groups"])
            mods = [m for m in att_modules.values() if "marks" in m]
            bundle = {**common,
                      "user": {"name": "Academic Administration"},
                      "calendar": cal_for(gids),
                      "timetable": tt_payload(gids, tt["lecturers"].keys()),
                      "attendance": [{**module_meta(m), "students": [student_row(k, m) for k in sorted(m["marks"], key=lambda k: int(k.split("|")[1]))]} for m in mods],
                      "teachers": [{"name": n, "ids": sorted(t["ids"]), "groups": sorted(t["groups"]), "sheets": sorted(t["sheets"])}
                                   for n, t in sorted(teachers.items())]}

        enc = encrypt_bundle(bundle, pw)
        (out_dir / f"{bundle_name(u, pepper)}.json").write_text(json.dumps(enc), encoding="utf-8")
        rows_csv.append([acc["role"], u, pw, acc["display"],
                         at["students"][acc["ref"]]["group"] if acc["role"] == "student" else ""])
        print(f"  {acc['role']:8s} {u:22s} {acc['display']}")

    # public, non-sensitive site metadata (pepper is needed client-side to locate a bundle)
    (ROOT / "site" / "data" / "meta.json").write_text(json.dumps({
        "v": BUNDLE_VERSION, "pepper": pepper, "generated": generated,
        "institution": "Pharmaceutical Technical University", "semester": "Semester 1, 2026-27"}, indent=2), encoding="utf-8")

    cred_path.parent.mkdir(exist_ok=True)
    cred_path.write_text(json.dumps(creds, indent=2, ensure_ascii=False), encoding="utf-8")
    with open(ROOT / "private" / "credentials.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["Role", "Username", "Password", "Name", "Group"])
        w.writerows(sorted(rows_csv, key=lambda r: ({"admin": 0, "teacher": 1, "student": 2}[r[0]], r[4], r[1])))
    print(f"\nWrote {len(accounts)} encrypted bundles to site/data/u/ and credentials to private/.")


def validate_against_summary(path: Path, at):
    """Compare our computed flags with the workbook's own Summary sheet."""
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    if "Summary" not in wb.sheetnames:
        return
    rows = rows_of(wb["Summary"])
    hdr = next(i for i, r in enumerate(rows) if r and clean(r[0]) == "Group")
    by_name = {}
    for key, s in at["students"].items():
        by_name.setdefault((s["group"], f"{s['last']} {s['first']} {s['middle'] or ''}".strip()), key)
    checked = mismatched = 0
    for r in rows[hdr + 1:]:
        if not r or not r[2]:
            continue
        sheet = clean(r[2])
        mod = at["modules"].get(sheet)
        key = by_name.get((str(clean(r[0])), clean(r[4])))
        if not mod or not key or key not in mod.get("stats", {}):
            continue
        st = mod["stats"][key]
        checked += 1
        if st["flag"] != clean(r[15]) or st["P"] != r[6] or st["UA"] != r[8]:
            mismatched += 1
            if mismatched <= 60:
                print(f"  ~ {sheet} {key}: ours {st['flag']} P{st['P']} UA{st['UA']} | workbook {r[15]} P{r[6]} UA{r[8]}")
    print(f"  validation vs Summary sheet: {checked} rows checked, {mismatched} differ")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--timetable", required=True, help="Timetable workbook (.xlsx) containing the __SOURCE_SCHEDULE sheet")
    ap.add_argument("--timetable-json", help="Timetable JSON export (used for module colours/codes)")
    ap.add_argument("--attendance", required=True, help="Attendance tracker workbook (.xlsx)")
    ap.add_argument("--include-inactive", action="store_true", help="Also create logins for withdrawn/suspended students")
    build(ap.parse_args())
