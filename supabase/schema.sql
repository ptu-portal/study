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
create or replace function portal.is_service() returns boolean language sql stable as
$$ select current_user in ('service_role', 'postgres', 'supabase_admin') $$;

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

-- ---------------------------------------------------------------- first administrator
-- After running everything above, create your own admin login (choose your own password!):
--   select portal.admin_upsert_login('admin', 'choose-a-strong-password', 'admin', null, null, 'Academic Administration');
-- Then: Project Settings → API → Data API → Exposed schemas → add "portal".
