-- Lamp keys on desk phones: up to 10 colleagues per phone, in order. A phone's keys 2–11 are ours only after an admin turns lamps on (lamps):
-- off: the file leaves the keys alone; departments: colleagues from the departments of the phone's person; chosen: the rows below, and none if there are none;
-- clear: just turned off, the next file frees the keys once, then off. Who left the company is skipped when the file is made; their rows go when the person or the phone is deleted.
alter table devices add column lamps text not null default 'off' check (lamps in ('off','departments','chosen','clear'));
create table device_lamps (tenant_id uuid not null, device_id uuid not null, position int not null check (position between 1 and 10), user_id uuid not null,
  primary key (device_id, position), unique (device_id, user_id),
  foreign key (tenant_id, device_id) references devices (tenant_id, id) on delete cascade, foreign key (tenant_id, user_id) references users (tenant_id, id) on delete cascade);
alter table device_lamps enable row level security;
create policy tenant on device_lamps using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on device_lamps to switchyard_app;

-- The lamps a phone shows (chosen) or would show (any other setting: from the departments): only active people of its own company, never its own person, at most 10.
-- For the settings file (the phone is known by device_prov first, no company given) and for admins (p_tenant: their company).
create function device_lamps(p_id uuid, p_tenant uuid default null) returns table (tenant_id uuid, user_id uuid, name text, extension text) language sql stable security definer set search_path = public, pg_temp as $$
  with d as (select id, tenant_id, user_id, lamps from devices where id = p_id and (p_tenant is null or tenant_id = p_tenant)),
  picked as (select l.user_id, l.position from device_lamps l join d on l.device_id = d.id and l.tenant_id = d.tenant_id where d.lamps = 'chosen'
    union select m.user_id, null::int from d join users o on o.id = d.user_id and o.tenant_id = d.tenant_id and o.active join department_members mine on mine.user_id = o.id and mine.tenant_id = d.tenant_id
      join department_members m on m.department_id = mine.department_id and m.tenant_id = d.tenant_id where d.lamps <> 'chosen')
  select d.tenant_id, u.id, u.name, u.extension from (select p.user_id, min(p.position) position from picked p group by p.user_id) p join d on true join users u on u.id = p.user_id and u.tenant_id = d.tenant_id
  where u.active and u.id is distinct from d.user_id order by p.position nulls last, u.name, u.id limit 10 $$;
-- What the phone's settings file does with its keys now; a phone that was just turned off gets free keys this once.
create function device_lamps_fetch(p_id uuid) returns text language sql security definer set search_path = public, pg_temp as $$
  with o as (select lamps from devices where id = p_id for update), u as (update devices set lamps = 'off' where id = p_id and lamps = 'clear') select lamps from o $$;
revoke all on function device_lamps, device_lamps_fetch from public;
grant execute on function device_lamps, device_lamps_fetch to switchyard_app;
