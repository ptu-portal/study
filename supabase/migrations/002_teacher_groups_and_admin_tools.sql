-- PTU Portal update 2 — includes an important security fix (run once in Supabase → SQL Editor if you ran schema.sql before 8 Dec 2026).
-- Safe to run more than once.
begin;

-- SECURITY FIX: signed-in users must never count as the service role.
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
