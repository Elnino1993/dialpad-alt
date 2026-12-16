-- Reports by mail. An admin sets a schedule; the hourly job claims what is due and sends it.
-- The claim is one statement that also sets last_sent_for, so two runs never send the same report twice.
create table report_schedules (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, kind text not null check (kind in ('team','usage')), every text not null check (every in ('day','week')),
  weekday int check (weekday between 1 and 7), hour int not null check (hour between 0 and 23), recipients uuid[] not null check (cardinality(recipients) between 1 and 50), -- user ids; only people still active are mailed
  last_sent_for date, created_by uuid, created_at timestamptz not null default now(), unique (tenant_id, id), check ((every = 'week') = (weekday is not null)),
  foreign key (tenant_id, created_by) references users (tenant_id, id));
alter table report_schedules enable row level security;
create policy tenant on report_schedules using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on report_schedules to switchyard_app;

-- Times come from the caller so tests can move the clock. A paused company gets nothing. From the set hour on, so a late run still sends the day's report, once.
create function report_schedules_claim(p_now timestamptz) returns table (id uuid, tenant_id uuid, kind text, every text, recipients uuid[], tz text, company text, local_date text) language sql security definer set search_path = public, pg_temp as
  $$ update report_schedules s set last_sent_for = (p_now at time zone n.tz)::date from tenants n
     where n.id = s.tenant_id and n.suspended_at is null and extract(hour from p_now at time zone n.tz) >= s.hour
       and (s.every = 'day' or extract(isodow from p_now at time zone n.tz) = s.weekday) and (s.last_sent_for is null or s.last_sent_for < (p_now at time zone n.tz)::date)
     returning s.id, s.tenant_id, s.kind, s.every, s.recipients, n.tz, n.name, s.last_sent_for::text $$;
revoke all on function report_schedules_claim from public;
grant execute on function report_schedules_claim to switchyard_app;
