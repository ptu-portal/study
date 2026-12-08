-- PTU Portal update 5: the admin can edit the sign-in page (names, headline, three lines, colours). Safe to run again.
begin;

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

grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
grant execute on function portal.site_content() to anon, authenticated, service_role;
grant execute on function portal.set_site_content(jsonb) to authenticated, service_role;
commit;
