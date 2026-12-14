-- Summaries and checklist answers made by a language model from the text of a call, and reviews written by supervisors.
-- Off until an admin switches it on, because the text leaves this server. The ceiling belongs to the operator, who pays the bill (cli.ts ai-limit).
alter table tenants add column ai_enabled boolean not null default false, add column ai_ceiling numeric(10,2) not null default 10 check (ai_ceiling >= 0),
  add column ai_max_per_day numeric(10,2) not null default 5 check (ai_max_per_day >= 0), add constraint within_ai_ceiling check (ai_max_per_day <= ai_ceiling);
grant update (ai_enabled, ai_max_per_day) on tenants to switchyard_app;

create table scorecards (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, items jsonb not null, -- ["Asked about stairs", ...]
  department_id uuid, created_at timestamptz not null default now(), unique (tenant_id, id), foreign key (tenant_id, department_id) references departments (tenant_id, id) on delete set null (department_id));
-- Belongs to the transcript: when a recording is deleted, its text and everything made from it go too.
create table insights (call_id uuid primary key references transcripts on delete cascade, tenant_id uuid not null references tenants, status text not null default 'waiting' check (status in ('waiting','running','done','failed')),
  attempts int not null default 0, claimed_at timestamptz, done_at timestamptz, summary text, next_step text, mood text check (mood in ('happy','neutral','unhappy')), card_name text,
  checks jsonb not null default '[]', -- [{"item":"...","result":"yes|no|skip","at":12.3}]
  score int check (score between 0 and 100), model text, cost numeric(10,6) not null default 0);
create index insights_open on insights (status) where status in ('waiting','running');
create index insights_spent on insights (tenant_id, done_at);
create table reviews (call_id uuid primary key, tenant_id uuid not null, reviewer_id uuid not null, card_name text not null, checks jsonb not null, note text not null default '', at timestamptz not null default now(), seen_at timestamptz,
  foreign key (tenant_id, call_id) references calls (tenant_id, id), foreign key (tenant_id, reviewer_id) references users (tenant_id, id));
do $$ declare t text; begin foreach t in array array['scorecards','insights','reviews'] loop
  execute format('alter table %I enable row level security', t);
  execute format('create policy tenant on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t); end loop; end $$;
grant select, insert, update, delete on scorecards to switchyard_app;
grant select, insert, update on reviews to switchyard_app;
grant select, update on insights to switchyard_app;

-- A few words are not worth a summary.
create function insight_queue() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if new.status = 'done' and old.status <> 'done' and length(new.body) >= 200 and (select ai_enabled from tenants where id = new.tenant_id) then insert into insights (call_id, tenant_id) values (new.call_id, new.tenant_id) on conflict do nothing; end if; return new; end $$;
create trigger insight_queue after update on transcripts for each row execute function insight_queue();

-- Only for companies that switched it on and still have money left today. The department's own checklist comes before the general one.
create function insight_claim() returns table (call_id uuid, tenant_id uuid, lines jsonb, direction text, voicemail boolean, card_name text, items jsonb) language sql security definer set search_path = public, pg_temp as $$
  with next as (select i.call_id from insights i join tenants n on n.id = i.tenant_id
      where n.ai_enabled and i.attempts < 3 and (i.status = 'waiting' or (i.status = 'running' and i.claimed_at < now() - interval '30 minutes'))
        and (select coalesce(sum(s.cost), 0) from insights s where s.tenant_id = i.tenant_id and s.claimed_at > now() - interval '24 hours') < n.ai_max_per_day
      order by i.claimed_at nulls first, (select started_at from calls c where c.id = i.call_id) desc limit 1 for update of i skip locked),
    took as (update insights i set status = 'running', attempts = attempts + 1, claimed_at = now() from next where i.call_id = next.call_id returning i.call_id)
  select c.id, c.tenant_id, t.lines, c.direction, r.kind = 'voicemail', s.name, s.items from took join calls c on c.id = took.call_id join transcripts t on t.call_id = c.id join recordings r on r.call_id = c.id
    left join lateral (select name, items from scorecards s where s.tenant_id = c.tenant_id and r.kind = 'call' and (s.department_id is null or s.department_id = c.department_id) order by s.department_id is null, s.created_at limit 1) s on true $$;
create function insight_backlog() returns table (waiting int, oldest_hours float, failed int) language sql security definer set search_path = public, pg_temp as $$
  select count(*) filter (where i.status in ('waiting','running'))::int, coalesce(extract(epoch from now() - min(t.done_at) filter (where i.status in ('waiting','running'))) / 3600, 0)::float, count(*) filter (where i.status = 'failed' and i.claimed_at > now() - interval '1 day')::int
  from insights i join transcripts t on t.call_id = i.call_id join tenants n on n.id = i.tenant_id where n.ai_enabled $$;
revoke all on function insight_queue, insight_claim, insight_backlog from public;
grant execute on function insight_claim, insight_backlog to switchyard_app;
