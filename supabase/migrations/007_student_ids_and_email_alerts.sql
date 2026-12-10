-- PTU Portal update 7: (a) Student ID on every student, (b) e-mail alerts when a lesson is moved (Brevo, free plan).
-- Safe to run again. Run the whole file.
begin;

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
commit;
