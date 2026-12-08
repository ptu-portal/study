-- PTU Portal update 4: (a) a teacher can take attendance for a timetable lesson that has no column
-- in the Excel register yet (e.g. an extra or moved lesson); (b) every teacher sees all timetable changes. Safe to run again.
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

grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
commit;
