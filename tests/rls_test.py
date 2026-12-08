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

print(f"\n{'ALL PASSED' if not fails else str(fails) + ' FAILED'}")
sys.exit(1 if fails else 0)
