-- Desk phones. Each phone has its own SIP login; the password is kept encrypted by the service, because the phone receives it in its settings file.
create table devices (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, mac text not null unique check (mac ~ '^[0-9a-f]{12}$'),
  model text not null check (model in ('yealink','poly','grandstream')), name text not null default '', user_id uuid, secret text not null,
  created_at timestamptz not null default now(), fetched_at timestamptz, unique (tenant_id, id), foreign key (tenant_id, user_id) references users (tenant_id, id) on delete set null (user_id));
alter table devices enable row level security;
create policy tenant on devices using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on devices to switchyard_app;
-- The address phones fetch their settings from. Its key is kept encrypted, so an admin can see it again; the hash finds the company.
alter table tenants add column prov_key text, add column prov_hash text unique;
grant update (prov_key, prov_hash) on tenants to switchyard_app;

-- Before the company is known: a phone asking for its settings, FreeSWITCH asking for a login, a phone placing a call.
create function device_prov(p_hash text, p_mac text) returns table (id uuid, model text, name text, secret text, person text, extension text, tz text) language sql security definer set search_path = public, pg_temp as $$
  update devices d set fetched_at = now() from tenants t where t.prov_hash = p_hash and t.suspended_at is null and d.tenant_id = t.id and d.mac = p_mac
  returning d.id, d.model, d.name, d.secret, (select u.name from users u where u.id = d.user_id and u.active), (select u.extension from users u where u.id = d.user_id and u.active), t.tz $$;
create function device_login(p_id uuid) returns table (tenant_id uuid, user_id uuid, secret text) language sql security definer set search_path = public, pg_temp as $$
  select d.tenant_id, u.id, d.secret from devices d join tenants t on t.id = d.tenant_id left join users u on u.id = d.user_id and u.active where d.id = p_id and t.suspended_at is null $$;
revoke all on function device_prov, device_login from public;
grant execute on function device_prov, device_login to switchyard_app;
