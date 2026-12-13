-- PTU Portal update 8: send the alert e-mails from your own Microsoft 365 work mailbox (no DNS or IT needed for the sender).
-- Brevo keeps working; the admin chooses under Admin > Settings > E-mail alerts. Safe to run again. Run update-7.sql first.
begin;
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
commit;
