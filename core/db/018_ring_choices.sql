-- Choices: where each person's calls ring, whether desk phones must encrypt their voice, and phones that are set up by hand.
alter table users add column ring_on text not null default 'auto' check (ring_on in ('auto','app','desk','both')); -- auto: the desk phone while it is signed in, otherwise the app
grant update (ring_on) on users to switchyard_app;
alter table tenants add column phone_srtp boolean not null default true; -- false: voice is encrypted only when the phone can do it
grant update (phone_srtp) on tenants to switchyard_app;
alter table devices drop constraint devices_model_check, add constraint devices_model_check check (model in ('yealink','poly','grandstream','other'));

drop function device_login(uuid);
create function device_login(p_id uuid) returns table (tenant_id uuid, user_id uuid, secret text, ring_on text) language sql security definer set search_path = public, pg_temp as $$
  select d.tenant_id, u.id, d.secret, coalesce(u.ring_on, 'auto') from devices d join tenants t on t.id = d.tenant_id left join users u on u.id = d.user_id and u.active where d.id = p_id and t.suspended_at is null $$;
drop function device_prov(text, text);
create function device_prov(p_hash text, p_mac text) returns table (id uuid, model text, name text, secret text, person text, extension text, tz text, srtp boolean) language sql security definer set search_path = public, pg_temp as $$
  update devices d set fetched_at = now() from tenants t where t.prov_hash = p_hash and t.suspended_at is null and d.tenant_id = t.id and d.mac = p_mac
  returning d.id, d.model, d.name, d.secret, (select u.name from users u where u.id = d.user_id and u.active), (select u.extension from users u where u.id = d.user_id and u.active), t.tz, t.phone_srtp $$;
revoke all on function device_login, device_prov from public;
grant execute on function device_login, device_prov to switchyard_app;
