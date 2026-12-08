-- PTU Portal update 3: teachers and admins can move a lesson to a free time and room.
-- Run once in Supabase → SQL Editor (safe to run again).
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
