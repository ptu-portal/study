-- PTU Portal: Supabase schema with row-level security.
-- Run in the Supabase SQL editor (Dashboard → SQL Editor → New query → paste → Run).
-- Re-running it RESETS all portal data (logins are kept), so on a live system use the
-- admin panel's sync instead.
--
-- Who can see / change what (enforced by Postgres for every request):
--   student : own profile, own group's timetable, own attendance only (read-only)
--   teacher : timetables of groups they teach + own lessons, students and attendance of the
--             modules they teach; can record attendance and cancel lessons for those modules
--   admin   : everything, can change everything (timetable, students, teachers, logins, settings)

begin;

create extension if not exists pgcrypto with schema extensions;

drop schema if exists portal cascade;
create schema portal;
grant usage on schema portal to authenticated, service_role;

-- ---------------------------------------------------------------- settings & config
create table portal.settings (
  id int primary key default 1 check (id = 1),
  warn_ua numeric not null default 0.10,
  at_risk numeric not null default 0.20,
  meeting numeric not null default 0.50,
  include_aa boolean not null default true,
  actions jsonb not null default '{}'::jsonb,
  institution text default 'Pharmaceutical Technical University',
  semester text default 'Semester 1, 2026-27',
  -- how attendance groups / module sheets / teacher spellings map onto the timetable
  mapping jsonb not null default '{}'::jsonb,
  email_domain text not null default 'ptu-portal.local'
);
insert into portal.settings (id) values (1);

create table portal.calendar_weeks (
  calendar text not null, wc date not null, label text, primary key (calendar, wc)
);
create table portal.calendar_notes (wc date primary key, text text not null);

-- ---------------------------------------------------------------- people & groups
create table portal.groups (
  id text primary key,              -- timetable group id, e.g. gipc
  code text unique,                 -- attendance group code, e.g. 308 (null if no students)
  name text not null,
  programme text not null,
  short text not null,
  calendar text not null default 'Semester',
  color text
);

create table portal.teachers (
  id text primary key,              -- also the username, e.g. n.eshbekova
  name text not null unique,
  lecturer_ids text[] not null default '{}'
);

create table portal.group_teachers (
  group_id text references portal.groups(id) on delete cascade on update cascade,
  teacher_id text references portal.teachers(id) on delete cascade on update cascade,
  primary key (group_id, teacher_id)
);

create table portal.students (
  id text primary key,              -- "<group code>|<no>", e.g. 308|5
  group_code text not null,
  group_id text references portal.groups(id) on update cascade,
  no int not null,
  first_name text, last_name text, middle_name text,
  status text not null default 'Active',
  programme text, level text,
  notes text
);
create index on portal.students (group_id);

-- ---------------------------------------------------------------- timetable
create table portal.tt_modules (
  id text primary key, name text not null, short text, code text, tint text, ink text, edge text
);
create table portal.rooms (id text primary key, name text not null, kind text);

create table portal.lessons (
  id text primary key default ('L' || replace(gen_random_uuid()::text, '-', '')),
  group_id text not null references portal.groups(id) on delete cascade on update cascade,
  date date not null,
  start_min int not null check (start_min between 0 and 1440),
  end_min int not null check (end_min between 0 and 1440 and end_min > start_min),
  module_id text references portal.tt_modules(id) on update cascade,
  type text,
  lecturer_ids text[] not null default '{}',
  room text,
  week_type text default 'Teaching',
  week_label text,
  manual boolean not null default false, -- added/edited in the admin panel (a re-import keeps the admin's version)
  hidden boolean not null default false  -- deleted in the admin panel (kept so a re-import doesn't bring it back)
);
create index on portal.lessons (group_id, date);
create index on portal.lessons using gin (lecturer_ids);

-- ---------------------------------------------------------------- attendance
create table portal.modules (
  id text primary key,              -- attendance sheet name, e.g. 308_EAP1
  group_id text not null references portal.groups(id) on update cascade,
  group_code text not null,
  code text, name text not null, leader text,
  planned int,                      -- planned module hours (= 100%); null = count sessions
  timetable_modules text[] not null default '{}',
  layout jsonb                      -- where this module lives in the Excel tracker (tab, rows) for two-way sync
);

create table portal.module_teachers (
  module_id text references portal.modules(id) on delete cascade on update cascade,
  teacher_id text references portal.teachers(id) on delete cascade on update cascade,
  primary key (module_id, teacher_id)
);

create table portal.sessions (
  id bigint generated always as identity primary key,
  module_id text not null references portal.modules(id) on delete cascade on update cascade,
  seq int not null,
  wk int, tw text, date date, day text, time text, type text,
  status text check (status in ('Cancelled', 'Public holiday', 'Rescheduled')),
  unique (module_id, seq)
);

create table portal.marks (
  session_id bigint not null references portal.sessions(id) on delete cascade,
  student_id text not null references portal.students(id) on delete cascade on update cascade,
  code text not null check (code in ('P', 'AA', 'UA')),
  source text not null default 'web' check (source in ('web', 'excel')),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (session_id, student_id)
);
create index on portal.marks (student_id);

create table portal.marks_log (
  id bigint generated always as identity primary key,
  session_id bigint, student_id text, old_code text, new_code text, source text,
  changed_by uuid, changed_at timestamptz default now()
);

create table portal.sync_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  by_user uuid default auth.uid(),
  kind text not null,               -- attendance-excel | timetable-xlsx | timetable-json | onedrive | export
  summary jsonb not null default '{}'::jsonb
);

-- OneDrive connection (refresh token etc.); only administrators and the sync job can read it
create table portal.secrets (key text primary key, value jsonb not null, updated_at timestamptz default now());

-- ---------------------------------------------------------------- accounts
create table portal.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null,
  role text not null check (role in ('student', 'teacher', 'admin')),
  student_id text references portal.students(id) on delete cascade on update cascade,
  teacher_id text references portal.teachers(id) on delete cascade on update cascade,
  display_name text
);

-- ---------------------------------------------------------------- helper functions
-- True for the sync job (service key) and for the Supabase SQL editor; never for a signed-in person.
-- Uses the request's JWT role and the connection's login user, because inside SECURITY DEFINER
-- functions current_user is the function owner (postgres) and must not count.
create or replace function portal.is_service() returns boolean language sql stable as
$$ select coalesce(
     coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
              nullif(current_setting('request.jwt.claim.role', true), '')) = 'service_role'
     or (session_user in ('postgres', 'supabase_admin')
         and coalesce(nullif(current_setting('request.jwt.claims', true), ''), nullif(current_setting('request.jwt.claim.role', true), '')) is null),
   false) $$;

create or replace function portal.my_role() returns text language sql stable security definer set search_path = portal as
$$ select role from portal.profiles where user_id = auth.uid() $$;

create or replace function portal.is_admin() returns boolean language sql stable security invoker set search_path = portal as
$$ select portal.is_service() or coalesce((select portal.my_role() = 'admin'), false) $$;
create or replace function portal.my_student() returns text language sql stable security definer set search_path = portal as
$$ select student_id from portal.profiles where user_id = auth.uid() $$;
create or replace function portal.my_teacher() returns text language sql stable security definer set search_path = portal as
$$ select teacher_id from portal.profiles where user_id = auth.uid() $$;
create or replace function portal.my_group() returns text language sql stable security definer set search_path = portal as
$$ select s.group_id from portal.students s join portal.profiles p on p.student_id = s.id where p.user_id = auth.uid() $$;
create or replace function portal.my_lecturer_ids() returns text[] language sql stable security definer set search_path = portal as
$$ select coalesce((select t.lecturer_ids from portal.teachers t where t.id = portal.my_teacher()), '{}') $$;

create or replace function portal.teaches_module(m text) returns boolean language sql stable security definer set search_path = portal as
$$ select exists (select 1 from portal.module_teachers where module_id = m and teacher_id = portal.my_teacher()) $$;

create or replace function portal.teaches_group(g text) returns boolean language sql stable security definer set search_path = portal as
$$ select exists (select 1 from portal.group_teachers where group_id = g and teacher_id = portal.my_teacher())
       or exists (select 1 from portal.modules mo join portal.module_teachers mt on mt.module_id = mo.id
                  where mo.group_id = g and mt.teacher_id = portal.my_teacher()) $$;

create or replace function portal.can_see_module(m text) returns boolean language sql stable security definer set search_path = portal as
$$ select portal.is_admin() or portal.teaches_module(m)
       or exists (select 1 from portal.modules mo where mo.id = m and mo.group_id = portal.my_group()) $$;

create or replace function portal.can_edit_module(m text) returns boolean language sql stable security definer set search_path = portal as
$$ select portal.is_admin() or portal.teaches_module(m) $$;

create or replace function portal.session_module(sid bigint) returns text language sql stable security definer set search_path = portal as
$$ select module_id from portal.sessions where id = sid $$;

-- ---------------------------------------------------------------- row-level security
do $$
declare t text;
begin
  foreach t in array array['settings','calendar_weeks','calendar_notes','groups','teachers','group_teachers','students',
    'tt_modules','rooms','lessons','modules','module_teachers','sessions','marks','marks_log','sync_log','profiles','secrets'] loop
    execute format('alter table portal.%I enable row level security', t);
    -- administrators can read and change everything
    execute format('create policy admin_all on portal.%I for all to authenticated using (portal.is_admin()) with check (portal.is_admin())', t);
  end loop;
end $$;

-- reference data: every signed-in user may read
create policy read_all on portal.settings for select to authenticated using (true);
create policy read_all on portal.calendar_weeks for select to authenticated using (true);
create policy read_all on portal.calendar_notes for select to authenticated using (true);
create policy read_all on portal.tt_modules for select to authenticated using (true);
create policy read_all on portal.rooms for select to authenticated using (true);
create policy read_all on portal.teachers for select to authenticated using (true);  -- names only

create policy read_groups on portal.groups for select to authenticated
  using (id = portal.my_group() or portal.teaches_group(id));
create policy read_gt on portal.group_teachers for select to authenticated
  using (teacher_id = portal.my_teacher());

create policy read_lessons on portal.lessons for select to authenticated
  using (group_id = portal.my_group() or portal.teaches_group(group_id) or lecturer_ids && portal.my_lecturer_ids());

create policy read_students on portal.students for select to authenticated
  using (id = portal.my_student()
         or exists (select 1 from portal.modules mo join portal.module_teachers mt on mt.module_id = mo.id
                    where mo.group_id = students.group_id and mt.teacher_id = portal.my_teacher()));

create policy read_modules on portal.modules for select to authenticated using (portal.can_see_module(id));
create policy read_mt on portal.module_teachers for select to authenticated using (portal.can_see_module(module_id));
create policy read_sessions on portal.sessions for select to authenticated using (portal.can_see_module(module_id));
create policy teacher_edit_sessions on portal.sessions for update to authenticated
  using (portal.can_edit_module(module_id)) with check (portal.can_edit_module(module_id));

create policy read_marks on portal.marks for select to authenticated
  using (student_id = portal.my_student() or portal.teaches_module(portal.session_module(session_id)));
create policy teacher_insert_marks on portal.marks for insert to authenticated
  with check (portal.can_edit_module(portal.session_module(session_id)));
create policy teacher_update_marks on portal.marks for update to authenticated
  using (portal.can_edit_module(portal.session_module(session_id)))
  with check (portal.can_edit_module(portal.session_module(session_id)));
create policy teacher_delete_marks on portal.marks for delete to authenticated
  using (portal.can_edit_module(portal.session_module(session_id)));

create policy read_profile on portal.profiles for select to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------- audit trail
create or replace function portal.log_mark() returns trigger language plpgsql security definer set search_path = portal as $$
begin
  if tg_op = 'DELETE' then
    insert into portal.marks_log (session_id, student_id, old_code, new_code, source, changed_by)
      values (old.session_id, old.student_id, old.code, null, 'web', auth.uid());
    return old;
  end if;
  if tg_op = 'UPDATE' and new.code = old.code and new.source = old.source then return new; end if;
  new.updated_by := auth.uid(); new.updated_at := now();
  insert into portal.marks_log (session_id, student_id, old_code, new_code, source, changed_by)
    values (new.session_id, new.student_id, case when tg_op = 'UPDATE' then old.code end, new.code, new.source, auth.uid());
  return new;
end $$;
create trigger marks_audit before insert or update or delete on portal.marks for each row execute function portal.log_mark();

-- teachers may only change a session's status (cancel / holiday), not move it
create or replace function portal.guard_session() returns trigger language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() and (new.module_id, new.seq, new.date, new.time, new.wk) is distinct from (old.module_id, old.seq, old.date, old.time, old.wk) then
    raise exception 'Only administrators can change lesson details';
  end if;
  return new;
end $$;
create trigger sessions_guard before update on portal.sessions for each row execute function portal.guard_session();

-- teachers' marks always count as website marks
create or replace function portal.guard_mark_source() returns trigger language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then new.source := 'web'; end if;
  return new;
end $$;
create trigger marks_source before insert or update on portal.marks for each row execute function portal.guard_mark_source();

-- ---------------------------------------------------------------- per-student stats (respects the caller's access)
create or replace view portal.student_module_stats with (security_invoker = true) as
select mo.id as module_id, st.id as student_id,
       count(m.*) filter (where m.code = 'P')  as p,
       count(m.*) filter (where m.code = 'AA') as aa,
       count(m.*) filter (where m.code = 'UA') as ua
from portal.modules mo
join portal.students st on st.group_id = mo.group_id
left join portal.sessions se on se.module_id = mo.id and se.status is null
left join portal.marks m on m.session_id = se.id and m.student_id = st.id
group by mo.id, st.id;

-- ---------------------------------------------------------------- login management (admin only)
-- Creates (or re-links) a Supabase Auth login. Logins are "<username>@<email_domain>".
create or replace function portal.admin_upsert_login(p_username text, p_password text, p_role text,
    p_student text default null, p_teacher text default null, p_display text default null, p_reset boolean default false)
returns uuid language plpgsql security definer set search_path = portal, auth, extensions as $$
declare
  v_user text := lower(trim(p_username));
  v_email text := lower(trim(p_username)) || '@' || (select email_domain from portal.settings where id = 1);
  v_id uuid;
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  if v_user !~ '^[a-z0-9][a-z0-9._-]*$' then raise exception 'usernames may only use letters, digits, dot, dash and underscore'; end if;
  select id into v_id from auth.users where email = v_email;
  if v_id is null then
    if coalesce(length(p_password), 0) < 8 then raise exception 'password must be at least 8 characters'; end if;
    v_id := gen_random_uuid();
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                            raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                            confirmation_token, recovery_token, email_change_token_new, email_change)
    values ('00000000-0000-0000-0000-000000000000', v_id, 'authenticated', 'authenticated', v_email,
            extensions.crypt(p_password, extensions.gen_salt('bf')), now(),
            '{"provider":"email","providers":["email"]}'::jsonb, jsonb_build_object('username', v_user), now(), now(), '', '', '', '');
    insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), v_id::text, v_id, jsonb_build_object('sub', v_id::text, 'email', v_email, 'email_verified', true),
            'email', now(), now(), now());
  elsif p_reset and p_password is not null then
    if length(p_password) < 8 then raise exception 'password must be at least 8 characters'; end if;
    update auth.users set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf')), updated_at = now() where id = v_id;
  end if;
  insert into portal.profiles (user_id, username, role, student_id, teacher_id, display_name)
  values (v_id, v_user, p_role, p_student, p_teacher, p_display)
  on conflict (user_id) do update set username = excluded.username, role = excluded.role, student_id = excluded.student_id,
    teacher_id = excluded.teacher_id, display_name = excluded.display_name;
  return v_id;
end $$;

create or replace function portal.admin_set_password(p_username text, p_password text) returns void
language plpgsql security definer set search_path = portal, auth, extensions as $$
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  if coalesce(length(p_password), 0) < 8 then raise exception 'password must be at least 8 characters'; end if;
  update auth.users set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf')), updated_at = now()
  where id = (select user_id from portal.profiles where username = lower(trim(p_username)));
  if not found then raise exception 'no login called %', p_username; end if;
end $$;

create or replace function portal.admin_delete_login(p_username text) returns void
language plpgsql security definer set search_path = portal, auth as $$
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  if lower(trim(p_username)) = (select username from portal.profiles where user_id = auth.uid()) then
    raise exception 'you cannot delete your own login';
  end if;
  delete from auth.users where id = (select user_id from portal.profiles where username = lower(trim(p_username)));
end $$;

-- tiny public endpoint used by the free keep-alive job (keeps a free Supabase project from pausing)
create or replace function portal.ping() returns text language sql stable as $$ select 'ok'::text $$;

-- ---------------------------------------------------------------- grants
grant select, insert, update, delete on all tables in schema portal to authenticated;
grant usage on all sequences in schema portal to authenticated;
grant execute on all functions in schema portal to authenticated;
grant all on all tables in schema portal to service_role;
grant all on all sequences in schema portal to service_role;
grant execute on all functions in schema portal to service_role;
grant usage on schema portal to anon;
revoke all on all tables in schema portal from anon;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
grant execute on all functions in schema portal to authenticated, service_role;

commit;

-- ---------------------------------------------------------------- update 2 (also in supabase/migrations/002_…sql)
begin;

-- Teachers can add another group's register themselves (e.g. when covering a class).
alter table portal.module_teachers add column if not exists self_added boolean not null default false;

-- every module (no student data) so a teacher can pick one to add
create or replace function portal.teacher_all_modules()
returns table (id text, name text, code text, group_id text, group_code text, group_name text, programme text, mine boolean, self_added boolean)
language sql stable security definer set search_path = portal as $$
  select mo.id, mo.name, mo.code, mo.group_id, mo.group_code, g.name, g.programme,
         exists (select 1 from portal.module_teachers mt where mt.module_id = mo.id and mt.teacher_id = portal.my_teacher()),
         coalesce((select mt.self_added from portal.module_teachers mt where mt.module_id = mo.id and mt.teacher_id = portal.my_teacher()), false)
  from portal.modules mo left join portal.groups g on g.id = mo.group_id
  where portal.my_teacher() is not null or portal.is_admin()
  order by mo.group_code, mo.name $$;

create or replace function portal.teacher_add_module(p_module text) returns void
language plpgsql security definer set search_path = portal as $$
declare v_t text := portal.my_teacher(); v_g text;
begin
  if v_t is null then raise exception 'only teachers can add a group'; end if;
  select group_id into v_g from portal.modules where id = p_module;
  if v_g is null then raise exception 'no such module'; end if;
  insert into portal.module_teachers (module_id, teacher_id, self_added) values (p_module, v_t, true) on conflict do nothing;
  insert into portal.group_teachers (group_id, teacher_id) values (v_g, v_t) on conflict do nothing;
  insert into portal.sync_log (kind, summary) values ('teacher-added', jsonb_build_object('what', v_t || ' added ' || p_module));
end $$;

create or replace function portal.teacher_remove_module(p_module text) returns void
language plpgsql security definer set search_path = portal as $$
declare v_t text := portal.my_teacher(); v_g text;
begin
  delete from portal.module_teachers where module_id = p_module and teacher_id = v_t and self_added;
  if not found then raise exception 'you can only remove groups you added yourself'; end if;
  select group_id into v_g from portal.modules where id = p_module;
  -- drop the group link too if nothing else ties the teacher to that group
  if not exists (select 1 from portal.module_teachers mt join portal.modules mo on mo.id = mt.module_id where mo.group_id = v_g and mt.teacher_id = v_t)
     and not exists (select 1 from portal.lessons l where l.group_id = v_g and l.lecturer_ids && portal.my_lecturer_ids()) then
    delete from portal.group_teachers where group_id = v_g and teacher_id = v_t;
  end if;
end $$;

-- teachers see students of every group they teach (including groups they added)
drop policy if exists read_students on portal.students;
create policy read_students on portal.students for select to authenticated
  using (id = portal.my_student() or portal.teaches_group(group_id));

-- Admin: hand everything one teacher has (registers, groups, timetable lessons) to another teacher
create or replace function portal.admin_replace_teacher(p_from text, p_to text, p_delete_old boolean default false) returns int
language plpgsql security definer set search_path = portal, auth as $$
declare v_from text[]; v_to text[]; n int;
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  if p_from = p_to then raise exception 'pick two different teachers'; end if;
  select lecturer_ids into v_from from portal.teachers where id = p_from;
  select lecturer_ids into v_to from portal.teachers where id = p_to;
  if v_to is null then raise exception 'teacher % not found', p_to; end if;
  if coalesce(array_length(v_to, 1), 0) = 0 then update portal.teachers set lecturer_ids = array[p_to] where id = p_to; v_to := array[p_to]; end if;
  insert into portal.module_teachers (module_id, teacher_id) select module_id, p_to from portal.module_teachers where teacher_id = p_from on conflict do nothing;
  insert into portal.group_teachers (group_id, teacher_id) select group_id, p_to from portal.group_teachers where teacher_id = p_from on conflict do nothing;
  delete from portal.module_teachers where teacher_id = p_from;
  delete from portal.group_teachers where teacher_id = p_from;
  update portal.lessons set lecturer_ids = array(select distinct x from unnest(array_cat(
           array(select y from unnest(lecturer_ids) y where not (y = any(v_from))), array[v_to[1]])) x),
         manual = true
   where lecturer_ids && v_from;
  get diagnostics n = row_count;
  if p_delete_old then
    delete from auth.users where id in (select user_id from portal.profiles where teacher_id = p_from);
    delete from portal.teachers where id = p_from;
  end if;
  return n;
end $$;

-- Admin: rename a login (username)
create or replace function portal.admin_rename_login(p_old text, p_new text) returns void
language plpgsql security definer set search_path = portal, auth as $$
declare v_new text := lower(trim(p_new)); v_id uuid;
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  if v_new !~ '^[a-z0-9][a-z0-9._-]*$' then raise exception 'usernames may only use letters, digits, dot, dash and underscore'; end if;
  if exists (select 1 from portal.profiles where username = v_new) then raise exception 'the username % is taken', v_new; end if;
  select user_id into v_id from portal.profiles where username = lower(trim(p_old));
  if v_id is null then raise exception 'no login called %', p_old; end if;
  update auth.users set email = v_new || '@' || (select email_domain from portal.settings where id = 1), updated_at = now() where id = v_id;
  update auth.identities set identity_data = identity_data || jsonb_build_object('email', v_new || '@' || (select email_domain from portal.settings where id = 1)) where user_id = v_id;
  update portal.profiles set username = v_new where user_id = v_id;
end $$;

-- Admin: change what a login is (role and who it belongs to)
create or replace function portal.admin_set_role(p_username text, p_role text, p_student text default null, p_teacher text default null) returns void
language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  if p_role not in ('student', 'teacher', 'admin') then raise exception 'unknown role'; end if;
  if lower(trim(p_username)) = (select username from portal.profiles where user_id = auth.uid()) and p_role <> 'admin' then
    raise exception 'you cannot remove your own admin rights';
  end if;
  update portal.profiles set role = p_role,
    student_id = case when p_role = 'student' then p_student end,
    teacher_id = case when p_role = 'teacher' then coalesce(p_teacher, teacher_id) when p_role = 'admin' then teacher_id end
  where username = lower(trim(p_username));
  if not found then raise exception 'no login called %', p_username; end if;
end $$;

grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
commit;

-- ---------------------------------------------------------------- update 3 (also in supabase/migrations/003_move_lessons.sql)
begin;

alter table portal.lessons add column if not exists moved_from jsonb;   -- {"date","start_min","end_min","room"} before the first move
alter table portal.lessons add column if not exists moved_at timestamptz;
alter table portal.lessons add column if not exists moved_by text;
alter table portal.lessons add column if not exists move_note text;

-- every room the portal knows: the rooms list plus rooms used in the timetable
create or replace function portal.all_rooms() returns setof text language sql stable security definer set search_path = portal as $$
  select name from (select name from portal.rooms union select distinct room from portal.lessons where room is not null and room <> '' and not hidden) r
  order by name $$;

-- may the signed-in person move this lesson?
create or replace function portal.can_move_lesson(p_lesson text) returns boolean language sql stable security definer set search_path = portal as $$
  select portal.is_admin() or exists (select 1 from portal.lessons l where l.id = p_lesson and l.lecturer_ids && portal.my_lecturer_ids()) $$;

-- free start times and rooms for a lesson on a given day (same length as the lesson).
-- A slot is offered only when the group, every teacher of the lesson and the room are all free.
create or replace function portal.lesson_move_options(p_lesson text, p_date date)
returns table (start_min int, end_min int, room text, same_room boolean)
language plpgsql stable security definer set search_path = portal as $$
declare l portal.lessons; dur int;
begin
  select * into l from portal.lessons where id = p_lesson;
  if l.id is null then raise exception 'lesson not found'; end if;
  if not portal.can_move_lesson(p_lesson) then raise exception 'only the lesson''s teacher or an administrator can move it'; end if;
  dur := l.end_min - l.start_min;
  return query
  with starts as (
    select s from (select distinct x.start_min as s from portal.lessons x where not x.hidden
                   union select generate_series(480, 1080, 30)) t
    where s + dur <= 1200
  ), busy as (
    select x.start_min, x.end_min, x.group_id, x.lecturer_ids, x.room from portal.lessons x
    where x.date = p_date and not x.hidden and x.id <> l.id
  ), ok_times as (
    select st.s from starts st
    where not exists (select 1 from busy b where b.group_id = l.group_id and b.start_min < st.s + dur and st.s < b.end_min)
      and not exists (select 1 from busy b where b.lecturer_ids && l.lecturer_ids and b.start_min < st.s + dur and st.s < b.end_min)
  )
  select ot.s, ot.s + dur, r.r, r.r = l.room
  from ok_times ot cross join (select portal.all_rooms() as r) r
  where not exists (select 1 from busy b where b.room = r.r and b.start_min < ot.s + dur and ot.s < b.end_min)
    and not (p_date = l.date and ot.s = l.start_min and r.r = l.room)
  order by ot.s, (r.r = l.room) desc, r.r;
end $$;

create or replace function portal.move_lesson(p_lesson text, p_date date, p_start int, p_room text, p_note text default null)
returns void language plpgsql security definer set search_path = portal as $$
declare l portal.lessons; dur int; who text;
begin
  select * into l from portal.lessons where id = p_lesson for update;
  if l.id is null then raise exception 'lesson not found'; end if;
  if not portal.can_move_lesson(p_lesson) then raise exception 'only the lesson''s teacher or an administrator can move it'; end if;
  if not exists (select 1 from portal.lesson_move_options(p_lesson, p_date) o where o.start_min = p_start and o.room = p_room) then
    raise exception 'that time or room is no longer free; pick another slot';
  end if;
  dur := l.end_min - l.start_min;
  select coalesce(display_name, username) into who from portal.profiles where user_id = auth.uid();
  update portal.lessons set
    moved_from = coalesce(moved_from, jsonb_build_object('date', date, 'start_min', start_min, 'end_min', end_min, 'room', room)),
    date = p_date, start_min = p_start, end_min = p_start + dur, room = p_room,
    moved_at = now(), moved_by = coalesce(who, 'Administrator'), move_note = nullif(trim(p_note), ''), manual = true
  where id = p_lesson;
  insert into portal.sync_log (kind, summary) values ('lesson-moved', jsonb_build_object('what',
    coalesce(who, 'Admin') || ' moved a lesson of ' || l.group_id || ' from ' || l.date || ' to ' || p_date || ', room ' || p_room));
end $$;

-- put a moved lesson back where it was
create or replace function portal.undo_move_lesson(p_lesson text) returns void language plpgsql security definer set search_path = portal as $$
declare l portal.lessons;
begin
  select * into l from portal.lessons where id = p_lesson for update;
  if not portal.can_move_lesson(p_lesson) then raise exception 'not allowed'; end if;
  if l.moved_from is null then return; end if;
  update portal.lessons set date = (l.moved_from->>'date')::date, start_min = (l.moved_from->>'start_min')::int,
    end_min = (l.moved_from->>'end_min')::int, room = l.moved_from->>'room', moved_from = null, moved_at = null, moved_by = null, move_note = null
  where id = p_lesson;
end $$;

grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
commit;

-- ---------------------------------------------------------------- update 4 (also in supabase/migrations/004_…sql)
begin;
alter table portal.sessions add column if not exists web_only boolean not null default false;

create or replace function portal.teacher_add_session(p_module text, p_date date, p_time text, p_type text default null)
returns bigint language plpgsql security definer set search_path = portal as $$
declare v_id bigint; v_seq int;
begin
  if not portal.can_edit_module(p_module) then raise exception 'you can only add lessons to registers you record'; end if;
  select id into v_id from portal.sessions where module_id = p_module and date = p_date and replace(coalesce(time, ''), ' ', '') like replace(split_part(p_time, '-', 1), ' ', '') || '%';
  if v_id is not null then return v_id; end if;
  select greatest(coalesce(max(seq), 0), 9999) + 1 into v_seq from portal.sessions where module_id = p_module;
  insert into portal.sessions (module_id, seq, date, day, time, type, web_only)
  values (p_module, v_seq, p_date, to_char(p_date, 'Dy'), p_time, p_type, true)
  returning id into v_id;
  return v_id;
end $$;

-- Every teacher (and admin) sees every timetable change across PTU, not only their own groups.
create or replace function portal.staff_lesson_changes()
returns table (id text, group_name text, group_short text, subject text, date date, start_min int, end_min int,
  room text, moved_from jsonb, moved_at timestamptz, moved_by text, move_note text, teachers text, mine boolean)
language sql stable security definer set search_path = portal as $$
  select l.id, g.name, g.short, coalesce(m.name, l.module_id), l.date, l.start_min, l.end_min, l.room,
    l.moved_from, l.moved_at, l.moved_by, l.move_note,
    (select string_agg(t.name, ', ' order by t.name) from portal.teachers t where t.lecturer_ids && l.lecturer_ids),
    (portal.teaches_group(l.group_id) or l.lecturer_ids && portal.my_lecturer_ids())
  from portal.lessons l join portal.groups g on g.id = l.group_id left join portal.tt_modules m on m.id = l.module_id
  where l.moved_from is not null and not l.hidden and l.date >= current_date - 1
    and (portal.is_admin() or portal.my_teacher() is not null or portal.my_role() = 'teacher')
  order by l.moved_at desc nulls last limit 40
$$;

-- Sign-in page wording and colours, editable by the admin (Admin > Site content).
create table if not exists portal.site_content (
  id int primary key default 1 check (id = 1),
  content jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into portal.site_content (id) values (1) on conflict do nothing;
alter table portal.site_content enable row level security;

-- Anyone may read it (the sign-in page shows it before login). Only an admin may change it.
create or replace function portal.site_content() returns jsonb
language sql stable security definer set search_path = portal as
$$ select coalesce((select content from portal.site_content where id = 1), '{}'::jsonb) $$;

create or replace function portal.set_site_content(p_content jsonb) returns void
language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then raise exception 'only an administrator can change the site content'; end if;
  if jsonb_typeof(p_content) <> 'object' then raise exception 'content must be an object'; end if;
  update portal.site_content set content = p_content, updated_at = now() where id = 1;
end $$;

-- ---------------------------------------------------------------- update 7: Student ID + e-mail alerts

-- (a) Student ID (e.g. U000132). Logins for students become their Student ID.
alter table portal.students add column if not exists ptu_id text;
create unique index if not exists students_ptu_id_key on portal.students (lower(ptu_id)) where ptu_id is not null;

-- (b) e-mail addresses live in their own table so only an admin can read them
create table if not exists portal.contacts (
  kind text not null check (kind in ('student', 'teacher')),
  ref text not null,                       -- students.id or teachers.id
  email text not null,
  primary key (kind, ref)
);
create table if not exists portal.mail_settings (
  id int primary key default 1 check (id = 1),
  enabled boolean not null default false,
  api_key text,                            -- Brevo API key. Never readable through the API (no policy), only by the functions below.
  sender_email text,
  sender_name text not null default 'PTU Portal',
  notify_students boolean not null default true,
  notify_group_teachers boolean not null default true,
  notify_all_teachers boolean not null default true,
  extra_recipients text not null default '',  -- e.g. the Academic Office address, separated by commas
  site_url text not null default ''
);
insert into portal.mail_settings (id) values (1) on conflict do nothing;
create table if not exists portal.mail_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null,                      -- moved | restored | test
  subject text,
  recipients int not null default 0,
  request_id bigint,
  status text not null default 'queued',   -- queued | sent | failed | skipped
  detail text
);
alter table portal.contacts enable row level security;
alter table portal.mail_settings enable row level security;
alter table portal.mail_log enable row level security;
drop policy if exists admin_all on portal.contacts;
create policy admin_all on portal.contacts for all to authenticated using (portal.is_admin()) with check (portal.is_admin());
drop policy if exists admin_read on portal.mail_log;
create policy admin_read on portal.mail_log for select to authenticated using (portal.is_admin());

-- pg_net lets the database call Brevo's web API. Free on Supabase.
do $$ begin create extension if not exists pg_net with schema extensions; exception when others then raise notice 'pg_net could not be enabled: %', sqlerrm; end $$;

create or replace function portal.html_esc(t text) returns text language sql immutable as
$$ select replace(replace(replace(replace(coalesce(t, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;') $$;

-- Sends one e-mail to many people (each person only sees their own address). Never raises: a mail problem must not block a lesson move.
create or replace function portal.send_mail(p_kind text, p_subject text, p_html text, p_to jsonb, p_lesson text default null)
returns void language plpgsql security definer set search_path = portal as $$
declare s portal.mail_settings; req bigint; chunk jsonb; i int := 0; n int := coalesce(jsonb_array_length(p_to), 0);
begin
  select * into s from portal.mail_settings where id = 1;
  if n = 0 then insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, 0, 'skipped', 'nobody to e-mail: no addresses saved'); return; end if;
  if not s.enabled or coalesce(s.api_key, '') = '' or coalesce(s.sender_email, '') = '' then
    insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, n, 'skipped', 'e-mail alerts are switched off or not set up'); return;
  end if;
  while i < n loop
    select jsonb_agg(jsonb_build_object('to', jsonb_build_array(jsonb_build_object('email', x->>'email', 'name', coalesce(x->>'name', x->>'email')))))
      into chunk from jsonb_array_elements(p_to) with ordinality t(x, k) where k > i and k <= i + 50;
    execute 'select net.http_post(url := $1, body := $2, headers := $3)' into req using
      'https://api.brevo.com/v3/smtp/email',
      jsonb_build_object('sender', jsonb_build_object('name', s.sender_name, 'email', s.sender_email), 'subject', p_subject, 'htmlContent', p_html, 'messageVersions', chunk),
      jsonb_build_object('api-key', s.api_key, 'content-type', 'application/json', 'accept', 'application/json');
    insert into portal.mail_log (kind, subject, recipients, request_id) values (p_kind, p_subject, jsonb_array_length(chunk), req);
    i := i + 50;
  end loop;
exception when others then
  insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, n, 'failed', left(sqlerrm, 300));
end $$;

create or replace function portal.lesson_mail_text(l portal.lessons) returns text language sql stable as
$$ select to_char(l.date, 'FMDay FMDD FMMon YYYY') || ', ' || lpad((l.start_min / 60)::text, 2, '0') || ':' || lpad((l.start_min % 60)::text, 2, '0') || '–' ||
   lpad((l.end_min / 60)::text, 2, '0') || ':' || lpad((l.end_min % 60)::text, 2, '0') || ', room ' || coalesce(nullif(l.room, ''), 'to be confirmed') $$;

create or replace function portal.notify_lesson_move() returns trigger language plpgsql security definer set search_path = portal as $$
declare kind text; s portal.mail_settings; g portal.groups; subj text; head text; who text; html text; rcpt jsonb;
begin
  if new.moved_from is not null and new.moved_at is distinct from old.moved_at then kind := 'moved';
  elsif old.moved_from is not null and new.moved_from is null then kind := 'restored';
  else return new; end if;
  select * into s from portal.mail_settings where id = 1;
  if not s.enabled then return new; end if;
  select * into g from portal.groups where id = new.group_id;
  subj := coalesce((select name from portal.tt_modules where id = new.module_id), new.module_id, 'Lesson');
  head := case kind when 'moved' then 'Lesson moved' else 'Lesson back at its original time' end;
  who := (select string_agg(t.name, ', ' order by t.name) from portal.teachers t where t.lecturer_ids && new.lecturer_ids);
  html := '<div style="font-family:Arial,sans-serif;max-width:520px;color:#17211e">'
    || '<h2 style="margin:0 0 8px;color:#145a47">' || portal.html_esc(head) || '</h2>'
    || '<p style="margin:0 0 12px"><b>' || portal.html_esc(subj) || '</b><br>' || portal.html_esc(coalesce(g.short, '') || ' ' || coalesce(g.name, ''))
    || case when who is not null then '<br>' || portal.html_esc(who) else '' end || '</p>'
    || '<table style="border-collapse:collapse"><tr><td style="padding:4px 12px 4px 0;color:#5f6c68">Before</td><td><s>' || portal.html_esc(portal.lesson_mail_text(old)) || '</s></td></tr>'
    || '<tr><td style="padding:4px 12px 4px 0;color:#5f6c68">Now</td><td><b>' || portal.html_esc(portal.lesson_mail_text(new)) || '</b></td></tr></table>'
    || case when kind = 'moved' then '<p style="margin:12px 0 0;color:#5f6c68">Moved by ' || portal.html_esc(coalesce(new.moved_by, 'the Academic Office'))
         || case when new.move_note is not null then ': ' || portal.html_esc(new.move_note) else '' end || '</p>' else '' end
    || case when s.site_url <> '' then '<p style="margin:16px 0 0"><a href="' || portal.html_esc(s.site_url) || '">Open the timetable</a></p>' else '' end
    || '</div>';
  select coalesce(jsonb_agg(jsonb_build_object('email', e, 'name', n)), '[]'::jsonb) into rcpt from (
    select distinct on (lower(c.email)) c.email as e, w.n as n from (
      select st.id as ref, 'student' as kind, trim(coalesce(st.first_name, '') || ' ' || coalesce(st.last_name, '')) as n from portal.students st
        where s.notify_students and st.group_id = new.group_id and st.status = 'Active'
      union all
      select t.id, 'teacher', t.name from portal.teachers t
        where (s.notify_group_teachers and (t.lecturer_ids && new.lecturer_ids or exists (select 1 from portal.group_teachers gt where gt.group_id = new.group_id and gt.teacher_id = t.id)))
           or s.notify_all_teachers
    ) w join portal.contacts c on c.kind = w.kind and c.ref = w.ref
  ) q;
  select rcpt || coalesce((select jsonb_agg(jsonb_build_object('email', trim(x), 'name', trim(x))) from unnest(string_to_array(s.extra_recipients, ',')) x where trim(x) like '%@%'), '[]'::jsonb) into rcpt;
  perform portal.send_mail(kind, head || ': ' || subj || ' (' || coalesce(g.short, '') || ')', html, rcpt, new.id);
  return new;
exception when others then
  insert into portal.mail_log (kind, subject, recipients, status, detail) values (coalesce(kind, 'moved'), 'Lesson e-mail', 0, 'failed', left(sqlerrm, 300));
  return new;  -- never block the move itself
end $$;
drop trigger if exists lesson_move_mail on portal.lessons;
create trigger lesson_move_mail after update on portal.lessons for each row execute function portal.notify_lesson_move();

-- Admin tools (the API key never leaves the database)
create or replace function portal.get_mail_settings() returns jsonb language plpgsql stable security definer set search_path = portal as $$
declare s portal.mail_settings;
begin
  if not portal.is_admin() then raise exception 'only an administrator can see the e-mail settings'; end if;
  select * into s from portal.mail_settings where id = 1;
  return to_jsonb(s) - 'api_key' || jsonb_build_object('has_key', coalesce(s.api_key, '') <> '',
    'students_with_email', (select count(*) from portal.contacts where kind = 'student'), 'teachers_with_email', (select count(*) from portal.contacts where kind = 'teacher'));
end $$;
create or replace function portal.set_mail_settings(p jsonb) returns void language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then raise exception 'only an administrator can change the e-mail settings'; end if;
  update portal.mail_settings set
    enabled = coalesce((p->>'enabled')::boolean, enabled),
    api_key = case when coalesce(trim(p->>'api_key'), '') <> '' then trim(p->>'api_key') else api_key end,
    sender_email = coalesce(trim(p->>'sender_email'), sender_email),
    sender_name = coalesce(nullif(trim(p->>'sender_name'), ''), sender_name),
    notify_students = coalesce((p->>'notify_students')::boolean, notify_students),
    notify_group_teachers = coalesce((p->>'notify_group_teachers')::boolean, notify_group_teachers),
    notify_all_teachers = coalesce((p->>'notify_all_teachers')::boolean, notify_all_teachers),
    extra_recipients = coalesce(trim(p->>'extra_recipients'), extra_recipients),
    site_url = coalesce(trim(p->>'site_url'), site_url)
  where id = 1;
end $$;
create or replace function portal.send_test_mail(p_to text) returns void language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then raise exception 'only an administrator can send a test e-mail'; end if;
  if p_to !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'that is not an e-mail address'; end if;
  perform portal.send_mail('test', 'PTU Portal test e-mail', '<p>This is a test from the PTU Portal. E-mail alerts work.</p>', jsonb_build_array(jsonb_build_object('email', p_to, 'name', p_to)));
end $$;
create or replace function portal.refresh_mail_log() returns void language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then raise exception 'not allowed'; end if;
  execute $q$ update portal.mail_log m set status = case when r.status_code between 200 and 299 then 'sent' else 'failed' end,
      detail = case when r.status_code between 200 and 299 then null else left(coalesce(r.content, r.error_msg, ''), 300) end
    from net._http_response r where r.id = m.request_id and m.status = 'queued' $q$;
exception when others then null;
end $$;

-- Lets the installer on a second PC tell which update files are still missing (booleans only, nothing private).
create or replace function portal.schema_status() returns jsonb language sql stable security definer set search_path = portal as $$
  select jsonb_build_object(
    'base', to_regclass('portal.lessons') is not null,
    'update2', to_regproc('portal.teacher_add_module') is not null,
    'update3', to_regproc('portal.move_lesson') is not null,
    'update4', to_regproc('portal.staff_lesson_changes') is not null,
    'update5', to_regproc('portal.set_site_content') is not null,
    'update6', coalesce(has_function_privilege('authenticated', 'portal.set_site_content(jsonb)', 'execute'), false),
    'update7', to_regclass('portal.mail_settings') is not null) $$;

grant select, insert, update, delete on all tables in schema portal to authenticated;
grant all on all tables in schema portal to service_role;
grant usage on all sequences in schema portal to authenticated, service_role;
grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
grant execute on function portal.site_content() to anon, authenticated, service_role;
grant execute on function portal.schema_status() to anon, authenticated, service_role;
revoke all on portal.mail_settings from authenticated;   -- the API key is only reachable through the functions above

-- ---------------------------------------------------------------- update 8: e-mail through Microsoft 365
alter table portal.mail_settings add column if not exists provider text not null default 'brevo';
alter table portal.mail_settings drop constraint if exists mail_settings_provider_check;
alter table portal.mail_settings add constraint mail_settings_provider_check check (provider in ('brevo', 'microsoft'));

-- Mail waiting for the Microsoft 365 sender (a small job on GitHub sends it every 5 minutes). One row per person.
create table if not exists portal.mail_outbox (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  log_id bigint,
  to_email text not null,
  to_name text,
  subject text not null,
  html text not null,
  status text not null default 'pending',   -- pending | sent | failed
  attempts int not null default 0,
  detail text,
  sent_at timestamptz
);
create index if not exists mail_outbox_pending on portal.mail_outbox (status) where status = 'pending';
alter table portal.mail_outbox enable row level security;   -- no policy: only the database functions and the sending job (service role) touch it

create or replace function portal.send_mail(p_kind text, p_subject text, p_html text, p_to jsonb, p_lesson text default null)
returns void language plpgsql security definer set search_path = portal as $$
declare s portal.mail_settings; req bigint; chunk jsonb; i int := 0; n int := coalesce(jsonb_array_length(p_to), 0); lid bigint;
begin
  select * into s from portal.mail_settings where id = 1;
  if n = 0 then insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, 0, 'skipped', 'nobody to e-mail: no addresses saved'); return; end if;
  if s.provider = 'microsoft' then
    if not s.enabled then insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, n, 'skipped', 'e-mail alerts are switched off'); return; end if;
    insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, n, 'queued', 'waiting for the Microsoft 365 sender (runs every 5 minutes)') returning id into lid;
    insert into portal.mail_outbox (log_id, to_email, to_name, subject, html)
      select lid, x->>'email', coalesce(x->>'name', x->>'email'), p_subject, p_html from jsonb_array_elements(p_to) x;
    return;
  end if;
  if not s.enabled or coalesce(s.api_key, '') = '' or coalesce(s.sender_email, '') = '' then
    insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, n, 'skipped', 'e-mail alerts are switched off or not set up'); return;
  end if;
  while i < n loop
    select jsonb_agg(jsonb_build_object('to', jsonb_build_array(jsonb_build_object('email', x->>'email', 'name', coalesce(x->>'name', x->>'email')))))
      into chunk from jsonb_array_elements(p_to) with ordinality t(x, k) where k > i and k <= i + 50;
    execute 'select net.http_post(url := $1, body := $2, headers := $3)' into req using
      'https://api.brevo.com/v3/smtp/email',
      jsonb_build_object('sender', jsonb_build_object('name', s.sender_name, 'email', s.sender_email), 'subject', p_subject, 'htmlContent', p_html, 'messageVersions', chunk),
      jsonb_build_object('api-key', s.api_key, 'content-type', 'application/json', 'accept', 'application/json');
    insert into portal.mail_log (kind, subject, recipients, request_id) values (p_kind, p_subject, jsonb_array_length(chunk), req);
    i := i + 50;
  end loop;
exception when others then
  insert into portal.mail_log (kind, subject, recipients, status, detail) values (p_kind, p_subject, n, 'failed', left(sqlerrm, 300));
end $$;

create or replace function portal.get_mail_settings() returns jsonb language plpgsql stable security definer set search_path = portal as $$
declare s portal.mail_settings;
begin
  if not portal.is_admin() then raise exception 'only an administrator can see the e-mail settings'; end if;
  select * into s from portal.mail_settings where id = 1;
  return to_jsonb(s) - 'api_key' || jsonb_build_object('has_key', coalesce(s.api_key, '') <> '',
    'students_with_email', (select count(*) from portal.contacts where kind = 'student'), 'teachers_with_email', (select count(*) from portal.contacts where kind = 'teacher'),
    'pending', (select count(*) from portal.mail_outbox where status = 'pending'),
    'ms_account', (select value->>'account' from portal.secrets where key = 'onedrive'));
end $$;

create or replace function portal.set_mail_settings(p jsonb) returns void language plpgsql security definer set search_path = portal as $$
begin
  if not portal.is_admin() then raise exception 'only an administrator can change the e-mail settings'; end if;
  update portal.mail_settings set
    enabled = coalesce((p->>'enabled')::boolean, enabled),
    provider = case when p->>'provider' in ('brevo', 'microsoft') then p->>'provider' else provider end,
    api_key = case when coalesce(trim(p->>'api_key'), '') <> '' then trim(p->>'api_key') else api_key end,
    sender_email = coalesce(trim(p->>'sender_email'), sender_email),
    sender_name = coalesce(nullif(trim(p->>'sender_name'), ''), sender_name),
    notify_students = coalesce((p->>'notify_students')::boolean, notify_students),
    notify_group_teachers = coalesce((p->>'notify_group_teachers')::boolean, notify_group_teachers),
    notify_all_teachers = coalesce((p->>'notify_all_teachers')::boolean, notify_all_teachers),
    extra_recipients = coalesce(trim(p->>'extra_recipients'), extra_recipients),
    site_url = coalesce(trim(p->>'site_url'), site_url)
  where id = 1;
end $$;

create or replace function portal.schema_status() returns jsonb language sql stable security definer set search_path = portal as $$
  select jsonb_build_object(
    'base', to_regclass('portal.lessons') is not null,
    'update2', to_regproc('portal.teacher_add_module') is not null,
    'update3', to_regproc('portal.move_lesson') is not null,
    'update4', to_regproc('portal.staff_lesson_changes') is not null,
    'update5', to_regproc('portal.set_site_content') is not null,
    'update6', coalesce(has_function_privilege('authenticated', 'portal.set_site_content(jsonb)', 'execute'), false),
    'update7', to_regclass('portal.mail_settings') is not null,
    'update8', to_regclass('portal.mail_outbox') is not null) $$;

grant select, insert, update, delete on all tables in schema portal to authenticated;
grant all on all tables in schema portal to service_role;
grant usage on all sequences in schema portal to authenticated, service_role;
grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
grant execute on function portal.site_content() to anon, authenticated, service_role;
grant execute on function portal.schema_status() to anon, authenticated, service_role;
revoke all on portal.mail_settings from authenticated;
revoke all on portal.mail_outbox from authenticated;

grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
grant execute on function portal.site_content() to anon, authenticated, service_role;
grant execute on function portal.schema_status() to anon, authenticated, service_role;
grant execute on function portal.site_content() to anon, authenticated, service_role;
grant execute on function portal.set_site_content(jsonb) to authenticated, service_role;
commit;

-- ---------------------------------------------------------------- first administrator
-- After running everything above, create your own admin login (choose your own password!):
--   select portal.admin_upsert_login('admin', 'choose-a-strong-password', 'admin', null, null, 'Academic Administration');
-- Then: Project Settings → API → Data API → Exposed schemas → add "portal".
