-- Hint cards for live text: words the customer says on a call bring a short hint to the agent, or an alarm to the supervisors of the agent's department.
-- A card of a department goes with it: left without one it would apply to the whole company.
create table hint_cards (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, department_id uuid, kind text not null check (kind in ('hint','alarm')),
  name text not null check (length(name) between 1 and 80), phrases text[] not null check (cardinality(phrases) between 1 and 30), text text not null default '' check (length(text) <= 200), created_at timestamptz not null default now(),
  foreign key (tenant_id, department_id) references departments (tenant_id, id) on delete cascade);
create index hint_cards_tenant on hint_cards (tenant_id);
alter table hint_cards enable row level security;
create policy tenant on hint_cards using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on hint_cards to switchyard_app;
