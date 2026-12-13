"""Row-level security checks against a local Postgres loaded with supabase/schema.sql and data.
Usage: python tests/rls_test.py "host=/tmp/pg port=5499 user=postgres dbname=ptu"
Each check runs as a real signed-in user would through the Supabase API (role + JWT claims)."""
import json, sys
import psycopg

dsn = sys.argv[1]
fails = 0

def as_user(c, uid, role="authenticated"):
    c.execute(f"set local role {role}")
    c.execute("select set_config('request.jwt.claim.sub', %s, true)", (uid or "",))
    c.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps({"role": role, "sub": uid or ""}),))

def check(name, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + name)
    fails += 0 if ok else 1

with psycopg.connect(dsn) as conn:
    def q(sql, args=(), uid=None, role="authenticated"):
        with conn.transaction(force_rollback=True):
            with conn.cursor() as c:
                as_user(c, uid, role)
                c.execute(sql, args)
                return c.fetchall() if c.description else c.rowcount
    with conn.cursor() as c:
        c.execute("select p.user_id::text, s.group_id from portal.profiles p join portal.students s on s.id = p.student_id where p.role='student' limit 1")
        stu, stu_group = c.fetchone()
        c.execute("select user_id::text, teacher_id from portal.profiles where role='teacher' and teacher_id in (select teacher_id from portal.module_teachers) limit 1")
        tea, tea_id = c.fetchone()
        c.execute("select count(*) from portal.modules where group_id = %s", (stu_group,)); stu_mods = c.fetchone()[0]
        c.execute("select count(*) from portal.module_teachers where teacher_id = %s", (tea_id,)); tea_mods = c.fetchone()[0]
        c.execute("select s.id, se.id from portal.students s join portal.modules mo on mo.group_id <> s.group_id join portal.sessions se on se.module_id = mo.id where s.status='Active' and mo.id not in (select module_id from portal.module_teachers where teacher_id = %s) limit 1", (tea_id,))
        other_student, other_session = c.fetchone()

    check("student sees only their group's modules", q("select count(*) from portal.modules", uid=stu)[0][0] == stu_mods)
    check("student sees only their own student row", q("select count(*) from portal.students", uid=stu)[0][0] == 1)
    check("student is not admin", q("select portal.is_admin()", uid=stu)[0][0] is False)
    check("student cannot edit any module", q("select count(*) filter (where portal.can_edit_module(id)) from portal.modules", uid=stu)[0][0] == 0)
    try:
        q("insert into portal.marks (session_id, student_id, code) values (%s, %s, 'P')", (other_session, other_student), uid=stu); check("student cannot write marks", False)
    except psycopg.Error:
        check("student cannot write marks", True)
    check("student sees only own marks", q("select count(distinct student_id) from portal.marks", uid=stu)[0][0] <= 1)
    check("teacher sees only modules they teach", q("select count(*) from portal.modules", uid=tea)[0][0] == tea_mods)
    try:
        q("insert into portal.marks (session_id, student_id, code) values (%s, %s, 'P')", (other_session, other_student), uid=tea); check("teacher cannot write marks for other modules", False)
    except psycopg.Error:
        check("teacher cannot write marks for other modules", True)
    check("teacher cannot read secrets", q("select count(*) from portal.secrets", uid=tea)[0][0] == 0)
    check("teacher cannot read other profiles", q("select count(*) from portal.profiles", uid=tea)[0][0] == 1)
    try:
        check("anonymous sees nothing", q("select count(*) from portal.students", role="anon")[0][0] == 0)
    except psycopg.Error:
        check("anonymous sees nothing", True)
    check("service role is admin", q("select portal.is_admin()", role="service_role")[0][0] is True)

    with conn.cursor() as c:
        c.execute("select id, date from portal.lessons where not hidden and not (lecturer_ids && (select lecturer_ids from portal.teachers where id = %s)) limit 1", (tea_id,))
        other_lesson, other_date = c.fetchone()
        c.execute("select id, date from portal.lessons where not hidden and lecturer_ids && (select lecturer_ids from portal.teachers where id = %s) limit 1", (tea_id,))
        own_lesson, own_date = c.fetchone()
    for who, uid in (("student", stu), ("teacher (not their lesson)", tea)):
        try:
            q("select * from portal.lesson_move_options(%s, %s)", (other_lesson, other_date), uid=uid); check(f"{who} cannot move a lesson", False)
        except psycopg.Error:
            check(f"{who} cannot move a lesson", True)
    check("teacher gets free slots for their own lesson", len(q("select * from portal.lesson_move_options(%s, %s)", (own_lesson, own_date), uid=tea)) > 0)
    conn.commit()
    with conn.cursor() as c:  # rolled back below so the test leaves no move behind
        c.execute("update portal.lessons set moved_from = jsonb_build_object('date', date, 'start_min', start_min, 'end_min', end_min, 'room', room), date = current_date + 1 where id = %s", (other_lesson,))
    check("every teacher sees changes to other groups' lessons", any(r[0] == other_lesson for r in q("select id from portal.staff_lesson_changes()", uid=tea)))
    check("students don't get the staff change list", len(q("select id from portal.staff_lesson_changes()", uid=stu)) == 0)
    conn.rollback()
    check("anonymous can read the sign-in page content", q("select portal.site_content()", role="anon")[0][0] is not None)
    for who, uid in (("student", stu), ("teacher", tea)):
        try:
            q("select portal.set_site_content('{\"name\":\"x\"}'::jsonb)", uid=uid); check(f"{who} cannot change the sign-in page", False)
        except psycopg.Error:
            check(f"{who} cannot change the sign-in page", True)
    try:
        q("select portal.set_site_content('{}'::jsonb)", role="anon"); check("anonymous cannot change the sign-in page", False)
    except psycopg.Error:
        check("anonymous cannot change the sign-in page", True)
    check("service role can change the sign-in page", q("select portal.set_site_content('{}'::jsonb)", role="service_role") is not None)

    # --- e-mail alerts (Brevo through pg_net; a stub net.http_post records the calls) ---
    with conn.transaction(force_rollback=True):
        with conn.cursor() as c:
            c.execute("select id, group_id, (current_date + 7 - extract(isodow from current_date)::int + 3)::date from portal.lessons where not hidden and lecturer_ids && (select lecturer_ids from portal.teachers where id = %s) order by date limit 1", (tea_id,))
            lid, lgroup, ldate = c.fetchone()
            c.execute("insert into portal.contacts select 'student', id, 'stu' || no || '@example.org' from portal.students where group_id = %s and status = 'Active' on conflict do nothing", (lgroup,))
            c.execute("insert into portal.contacts select 'teacher', id, id || '@example.org' from portal.teachers on conflict do nothing")
            c.execute("select c.email from portal.contacts c join portal.students s on s.id = c.ref where c.kind = 'student' and s.group_id = %s and s.status = 'Active'", (lgroup,))
            grp_mails = {r[0] for r in c.fetchall()}
            c.execute("update portal.mail_settings set enabled = true, api_key = 'xkey-secret', sender_email = 'portal@example.org', extra_recipients = 'office@example.org'")
            c.execute("delete from net.calls")
            as_user(c, tea)
            c.execute("select start_min, room from portal.lesson_move_options(%s, %s) limit 1", (lid, ldate))
            start, room = c.fetchone()
            c.execute("select portal.move_lesson(%s, %s, %s, %s, %s)", (lid, ldate, start, room, "test move"))
            try:
                c.execute("savepoint t"); c.execute("select count(*) from portal.mail_settings"); check("teacher cannot read mail settings table", c.fetchone()[0] == 0)
            except psycopg.Error:
                c.execute("rollback to savepoint t"); check("teacher cannot read mail settings table", True)
            c.execute("select count(*) from portal.contacts"); check("teacher cannot read e-mail addresses", c.fetchone()[0] == 0)
            try:
                c.execute("savepoint s"); c.execute("select portal.get_mail_settings()"); check("teacher cannot read mail settings", False)
            except psycopg.Error:
                c.execute("rollback to savepoint s"); check("teacher cannot read mail settings", True)
            c.execute("reset role")
            c.execute("select url, body, headers from net.calls")
            calls = c.fetchall()
            check("moving a lesson queues an e-mail", len(calls) >= 1 and calls[0][0] == "https://api.brevo.com/v3/smtp/email")
            body = calls[0][1] if calls else {}
            tos = [v["to"][0]["email"] for call in calls for v in call[1]["messageVersions"]]
            check("e-mail goes to the group's students", len(grp_mails) > 0 and grp_mails <= set(tos))
            check("e-mail goes to every teacher and the office", any(t.endswith("@example.org") and not t.startswith("stu") for t in tos) and "office@example.org" in tos)
            check("every recipient gets a private copy", all(len(v["to"]) == 1 for call in calls for v in call[1]["messageVersions"]))
            check("API key is sent as a header, not in the body", "xkey-secret" not in json.dumps(body) and calls[0][2].get("api-key") == "xkey-secret")
            as_user(c, stu)
            c.execute("select count(*) from portal.mail_log"); check("student cannot read the mail log", c.fetchone()[0] == 0)
            c.execute("reset role")
            c.execute("update portal.mail_settings set enabled = false"); c.execute("delete from net.calls")
            as_user(c, tea); c.execute("select portal.undo_move_lesson(%s)", (lid,)); c.execute("reset role")
            c.execute("select count(*) from net.calls"); check("no e-mail when alerts are switched off", c.fetchone()[0] == 0)

    # --- update 8: the Microsoft 365 provider queues one private row per person and never calls Brevo ---
    with conn.transaction(force_rollback=True):
        with conn.cursor() as c:
            c.execute("insert into portal.contacts select 'teacher', id, id || '@example.org' from portal.teachers on conflict do nothing")
            c.execute("update portal.mail_settings set enabled = true, provider = 'microsoft', api_key = 'xkey-secret', sender_email = 'x@example.org'")
            c.execute("delete from net.calls"); c.execute("delete from portal.mail_outbox")
            c.execute("select portal.send_mail('test', 'Hi', '<p>x</p>', '[{\"email\":\"a@example.org\"},{\"email\":\"b@example.org\"}]'::jsonb)")
            c.execute("select count(*), count(distinct to_email) from portal.mail_outbox where status = 'pending'"); n = c.fetchone()
            c.execute("select count(*) from net.calls"); calls = c.fetchone()[0]
            c.execute("select status from portal.mail_log order by id desc limit 1"); st = c.fetchone()[0]
            check("Microsoft provider queues one row per person, no Brevo call", n == (2, 2) and calls == 0 and st == "queued")
            as_user(c, stu)
            try:
                c.execute("savepoint o"); c.execute("select count(*) from portal.mail_outbox"); check("student cannot read the outbox", c.fetchone()[0] == 0)
            except psycopg.Error:
                c.execute("rollback to savepoint o"); check("student cannot read the outbox", True)
            c.execute("reset role")

print(f"\n{'ALL PASSED' if not fails else str(fails) + ' FAILED'}")
sys.exit(1 if fails else 0)

