-- Lamp keys on desk phones: up to 10 colleagues per phone, in order. Until an admin chooses (lamps_chosen), a phone shows colleagues from its person's departments.
-- Chosen and empty means no lamps. Who left the company is skipped when the phone's file is made; their rows go when the person or the phone is deleted.
alter table devices add column lamps_chosen boolean not null default false;
create table device_lamps (tenant_id uuid not null, device_id uuid not null, position int not null check (position between 1 and 10), user_id uuid not null,
  primary key (device_id, position), unique (device_id, user_id),
  foreign key (tenant_id, device_id) references devices (tenant_id, id) on delete cascade, foreign key (tenant_id, user_id) references users (tenant_id, id) on delete cascade);
alter table device_lamps enable row level security;
create policy tenant on device_lamps using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on device_lamps to switchyard_app;

-- The lamps a phone shows now: only active people of its own company, never its own person, at most 10.
-- Called for the settings file (the phone is known by device_prov first) and by admins of the phone's company.
create function device_lamps(p_id uuid) returns table (tenant_id uuid, user_id uuid, name text, extension text) language sql stable security definer set search_path = public, pg_temp as $$
  with d as (select id, tenant_id, user_id, lamps_chosen from devices where id = p_id),
  picked as (select l.user_id, l.position from device_lamps l join d on l.device_id = d.id and l.tenant_id = d.tenant_id where d.lamps_chosen
    union select m.user_id, null::int from d join users o on o.id = d.user_id and o.tenant_id = d.tenant_id and o.active join department_members mine on mine.user_id = o.id and mine.tenant_id = d.tenant_id
      join department_members m on m.department_id = mine.department_id and m.tenant_id = d.tenant_id where not d.lamps_chosen)
  select d.tenant_id, u.id, u.name, u.extension from (select p.user_id, min(p.position) position from picked p group by p.user_id) p join d on true join users u on u.id = p.user_id and u.tenant_id = d.tenant_id
  where u.active and u.id is distinct from d.user_id order by p.position nulls last, u.name, u.id limit 10 $$;
revoke all on function device_lamps from public;
grant execute on function device_lamps to switchyard_app;
