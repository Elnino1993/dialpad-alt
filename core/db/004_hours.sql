-- Opening hours, holidays, spoken texts and the keypad menu of a department.
alter table tenants add column tz text not null default 'America/New_York';
alter table departments
  add column hours jsonb,                                -- null: always open; otherwise 7 entries, Monday first: null or ["08:00","20:00"]
  add column closed_department_id uuid,                  -- where calls go when closed; null: voicemail
  add column greeting text not null default '', add column closed_text text not null default '', add column menu_text text not null default '',
  add column menu jsonb not null default '[]',           -- [{"key":"1","deptId":"..."}]; deptId null: voicemail
  add constraint departments_closed foreign key (tenant_id, closed_department_id) references departments (tenant_id, id) on delete set null (closed_department_id);
create table holidays (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, date date not null, yearly boolean not null, unique (tenant_id, date, yearly));
alter table holidays enable row level security;
create policy tenant on holidays using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on holidays to switchyard_app;
grant update (hours, closed_department_id, greeting, closed_text, menu_text, menu) on departments to switchyard_app;
grant update (tz) on tenants to switchyard_app;
