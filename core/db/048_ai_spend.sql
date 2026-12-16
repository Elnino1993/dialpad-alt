-- What Claude cost outside call summaries: answers suggested during a call. Only the price, never the text of the call or the answer.
-- It counts toward the same daily limit as the summaries.
create table ai_spend (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, at timestamptz not null default now(), kind text not null check (kind in ('suggestion')), model text, cost numeric(10,6) not null check (cost >= 0));
create index ai_spend_tenant on ai_spend (tenant_id, at);
alter table ai_spend enable row level security;
create policy tenant on ai_spend using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on ai_spend to switchyard_app;

-- As in 009, with suggestions counted in today's spending.
create or replace function insight_claim() returns table (call_id uuid, tenant_id uuid, lines jsonb, direction text, voicemail boolean, card_name text, items jsonb) language sql security definer set search_path = public, pg_temp as $$
  with next as (select i.call_id from insights i join tenants n on n.id = i.tenant_id
      where n.ai_enabled and i.attempts < 3 and (i.status = 'waiting' or (i.status = 'running' and i.claimed_at < now() - interval '30 minutes'))
        and (select coalesce(sum(s.cost), 0) from insights s where s.tenant_id = i.tenant_id and s.claimed_at > now() - interval '24 hours')
          + (select coalesce(sum(a.cost), 0) from ai_spend a where a.tenant_id = i.tenant_id and a.at > now() - interval '24 hours') < n.ai_max_per_day
      order by i.claimed_at nulls first, (select started_at from calls c where c.id = i.call_id) desc limit 1 for update of i skip locked),
    took as (update insights i set status = 'running', attempts = attempts + 1, claimed_at = now() from next where i.call_id = next.call_id returning i.call_id)
  select c.id, c.tenant_id, t.lines, c.direction, r.kind = 'voicemail', s.name, s.items from took join calls c on c.id = took.call_id join transcripts t on t.call_id = c.id join recordings r on r.call_id = c.id
    left join lateral (select name, items from scorecards s where s.tenant_id = c.tenant_id and r.kind = 'call' and (s.department_id is null or s.department_id = c.department_id) order by s.department_id is null, s.created_at limit 1) s on true $$;
