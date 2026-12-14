-- Offices: each has its own clock and may have its own holidays. Without an office, the company's clock applies.
create table offices (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, tz text not null, unique (tenant_id, id), unique (tenant_id, name));
alter table departments add column office_id uuid, add constraint departments_office foreign key (tenant_id, office_id) references offices (tenant_id, id) on delete set null (office_id);
alter table users add column office_id uuid, add constraint users_office foreign key (tenant_id, office_id) references offices (tenant_id, id) on delete set null (office_id);
alter table holidays add column office_id uuid, add constraint holidays_office foreign key (tenant_id, office_id) references offices (tenant_id, id) on delete cascade,
  drop constraint holidays_tenant_id_date_yearly_key, add constraint holidays_once unique nulls not distinct (tenant_id, date, yearly, office_id);

-- Rules and the tasks they create. People create tasks by hand as well.
create table automations (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, active boolean not null default true,
  event text not null check (event in ('missed','voicemail','outcome','unhappy','low_score','not_returned')), outcome text, below int check (below between 1 and 100), minutes int check (minutes between 5 and 2880), department_id uuid,
  title text not null, assign text not null check (assign in ('agent','owner','person','nobody')), user_id uuid, due_hours int not null check (due_hours between 0 and 720), created_at timestamptz not null default now(), unique (tenant_id, id),
  check ((event = 'outcome') = (outcome is not null) and (event = 'low_score') = (below is not null) and (event = 'not_returned') = (minutes is not null) and (assign = 'person') = (user_id is not null)),
  foreign key (tenant_id, department_id) references departments (tenant_id, id) on delete cascade, foreign key (tenant_id, user_id) references users (tenant_id, id));
create table tasks (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, title text not null, contact_id uuid, call_id uuid, rule_id uuid references automations on delete set null, owner_id uuid, created_by uuid,
  due_at timestamptz not null, created_at timestamptz not null default now(), done_at timestamptz, done_by uuid,
  foreign key (tenant_id, contact_id) references contacts (tenant_id, id) on delete cascade, foreign key (tenant_id, call_id) references calls (tenant_id, id), foreign key (tenant_id, owner_id) references users (tenant_id, id), foreign key (tenant_id, created_by) references users (tenant_id, id));
create index tasks_open on tasks (tenant_id, due_at) where done_at is null;
create index tasks_by_call on tasks (call_id);
do $$ declare t text; begin foreach t in array array['offices','automations','tasks'] loop
  execute format('alter table %I enable row level security', t);
  execute format('create policy tenant on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t); end loop; end $$;
grant select, insert, update, delete on offices, automations to switchyard_app;
grant select, insert, update on tasks to switchyard_app;
grant update (office_id) on departments, users to switchyard_app;
grant insert (office_id), update (office_id) on holidays to switchyard_app;

create function rule_owner(a automations, p_agent uuid, p_contact_owner uuid, p_callback_owner uuid) returns uuid language sql stable set search_path = public, pg_temp as $$
  select id from users where tenant_id = a.tenant_id and active and id = case a.assign when 'person' then a.user_id when 'agent' then coalesce(p_agent, p_callback_owner) when 'owner' then coalesce(p_contact_owner, p_callback_owner, p_agent) end $$;
-- One open task per rule and customer: five missed calls in an hour are one thing to do.
create function automate(p_call uuid, p_event text, p_outcome text, p_score int) returns void language sql security definer set search_path = public, pg_temp as $$
  insert into tasks (tenant_id, title, contact_id, call_id, rule_id, owner_id, due_at)
  select c.tenant_id, a.title, k.id, c.id, a.id, rule_owner(a, coalesce(c.user_id, c.direct_user_id), k.owner_id, null), now() + make_interval(hours => a.due_hours)
  from calls c join contacts k on k.tenant_id = c.tenant_id and k.phone = c.customer join automations a on a.tenant_id = c.tenant_id
  where c.id = p_call and k.phone <> 'anonymous' and a.active and a.event = p_event and (a.department_id is null or a.department_id = c.department_id) and (a.outcome is null or a.outcome = p_outcome) and (a.below is null or p_score < a.below)
    and not exists (select 1 from tasks t where t.rule_id = a.id and t.contact_id = k.id and t.done_at is null) $$;
create function automate_calls() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if new.ended_at is not null and old.ended_at is null and new.direction = 'in' then if new.status in ('missed','abandoned') then perform automate(new.id, 'missed', null, null); elsif new.status = 'voicemail' then perform automate(new.id, 'voicemail', null, null); end if; end if;
  if new.outcome is not null and new.outcome is distinct from old.outcome then perform automate(new.id, 'outcome', new.outcome, null); end if; return null; end $$;
create trigger automate_calls after update on calls for each row execute function automate_calls();
create function automate_insights() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if new.status = 'done' and old.status <> 'done' then if new.mood = 'unhappy' then perform automate(new.call_id, 'unhappy', null, null); end if; if new.score is not null then perform automate(new.call_id, 'low_score', null, new.score); end if; end if; return null; end $$;
create trigger automate_insights after update on insights for each row execute function automate_insights();
-- Called every minute: customers nobody has called back in time. Once per callback.
create function automate_late() returns table (tenant_id uuid, id uuid) language sql security definer set search_path = public, pg_temp as $$
  insert into tasks (tenant_id, title, contact_id, rule_id, owner_id, due_at)
  select b.tenant_id, a.title, b.contact_id, a.id, rule_owner(a, null, k.owner_id, b.owner_id), now() + make_interval(hours => a.due_hours)
  from automations a join callbacks b on b.tenant_id = a.tenant_id join contacts k on k.id = b.contact_id
  where a.active and a.event = 'not_returned' and b.done_at is null and b.attempts = 0 and (a.department_id is null or a.department_id = b.department_id)
    and b.at < now() - make_interval(mins => a.minutes) and b.at > now() - interval '3 days' and b.at >= a.created_at and not exists (select 1 from tasks t where t.rule_id = a.id and t.contact_id = b.contact_id and t.created_at >= b.at)
  returning tasks.tenant_id, tasks.id $$;
revoke all on function rule_owner, automate, automate_calls, automate_insights, automate_late from public;
grant execute on function automate_late to switchyard_app;
