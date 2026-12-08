-- PTU Portal update 6: fixes "permission denied for function set_site_content" when saving the sign-in page.
-- Safe to run again. Run the whole file (do not select only part of it).
begin;
grant usage on schema portal to anon, authenticated, service_role;
grant execute on function portal.site_content() to anon, authenticated, service_role;
grant execute on function portal.set_site_content(jsonb) to authenticated, service_role;
grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on all functions in schema portal from anon, public;
grant execute on function portal.ping() to anon;
grant execute on function portal.site_content() to anon;
commit;
