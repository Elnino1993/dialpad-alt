-- Sound quality of each leg of a call, as FreeSWITCH measured what it received on that leg when it closed. The browser adds its own view as side 'client'.
create table call_quality (id uuid primary key default gen_random_uuid(), tenant_id uuid not null, call_id uuid not null,
  side text not null check (side in ('customer','agent','third','client')), user_id uuid,
  mos numeric(3,2), loss_pct numeric(5,2), jitter_ms numeric(7,2), rtt_ms numeric(7,2), codec text, packets int, at timestamptz not null default now(),
  foreign key (tenant_id, call_id) references calls (tenant_id, id) on delete cascade);
create index call_quality_by_call on call_quality (call_id);
alter table call_quality enable row level security;
create policy tenant on call_quality using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on call_quality to switchyard_app;
