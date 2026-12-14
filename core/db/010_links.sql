-- Connections to other systems: API keys, webhooks and a CRM. Everything that has to be sent waits in "outbox", so a lost connection or a restart loses nothing.
create table api_keys (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, hint text not null, hash text not null unique, can_write boolean not null, created_by uuid, created_at timestamptz not null default now(), used_at timestamptz);
create table webhooks (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, url text not null, secret text not null, events text[] not null, active boolean not null default true, created_at timestamptz not null default now(), problem text);
-- The refresh token is encrypted by the service. One CRM per company.
create table crm (tenant_id uuid primary key references tenants, provider text not null check (provider in ('zoho')), token text not null, accounts text not null, web text not null, status text not null default 'on' check (status in ('on','broken')), create_leads boolean not null default false, connected_by uuid, connected_at timestamptz not null default now());
alter table contacts add column crm_id text, add column crm_module text, add column crm_checked_at timestamptz;
alter table calls add column crm_id text;
create table outbox (id bigint generated always as identity primary key, tenant_id uuid not null references tenants, call_id uuid, event text not null, webhook_id uuid references webhooks on delete cascade, -- no webhook: for the CRM
  status text not null default 'waiting' check (status in ('waiting','running','done','failed')), attempts int not null default 0, next_at timestamptz not null default now(), claimed_at timestamptz, created_at timestamptz not null default now(), error text, foreign key (tenant_id, call_id) references calls (tenant_id, id));
create unique index outbox_once on outbox (call_id, event, webhook_id) nulls not distinct where status = 'waiting' and call_id is not null;
create index outbox_open on outbox (next_at) where status in ('waiting','running');
create index outbox_by_target on outbox (tenant_id, webhook_id, id desc);
do $$ declare t text; begin foreach t in array array['api_keys','webhooks','crm','outbox'] loop
  execute format('alter table %I enable row level security', t);
  execute format('create policy tenant on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t); end loop; end $$;
grant select, insert, update, delete on api_keys, webhooks, crm to switchyard_app;
grant select, insert, update on outbox to switchyard_app;

create function outbox_add(p_tenant uuid, p_call uuid, p_event text) returns void language sql security definer set search_path = public, pg_temp as $$
  insert into outbox (tenant_id, call_id, event, webhook_id) select p_tenant, p_call, p_event, id from webhooks where tenant_id = p_tenant and active and p_event = any(events) on conflict do nothing;
  insert into outbox (tenant_id, call_id, event) select p_tenant, p_call, p_event from crm where tenant_id = p_tenant on conflict do nothing $$;
create function outbox_calls() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if tg_op = 'INSERT' then if new.direction = 'in' and new.ended_at is null then perform outbox_add(new.tenant_id, new.id, 'call.started'); end if;
  elsif new.ended_at is not null and old.ended_at is null then perform outbox_add(new.tenant_id, new.id, 'call.finished');
  elsif new.ended_at is not null and (new.outcome is distinct from old.outcome or new.note is distinct from old.note) then perform outbox_add(new.tenant_id, new.id, 'call.updated'); end if; return null; end $$;
create trigger outbox_calls after insert or update on calls for each row execute function outbox_calls();
create function outbox_text() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if new.status = 'done' and old.status <> 'done' then perform outbox_add(new.tenant_id, new.call_id, 'call.updated'); end if; return null; end $$;
create trigger outbox_text after update on transcripts for each row execute function outbox_text();
create trigger outbox_text after update on insights for each row execute function outbox_text();

-- News about one call arrive in order. A caller's card is useful only while it rings, so old "started" news are skipped by the program.
create function outbox_claim() returns table (id bigint, tenant_id uuid, call_id uuid, event text, webhook_id uuid, attempts int, created_at timestamptz, url text, secret text) language sql security definer set search_path = public, pg_temp as $$
  with next as (select o.id from outbox o left join webhooks w on w.id = o.webhook_id left join crm c on c.tenant_id = o.tenant_id
      where ((o.status = 'waiting' and o.next_at <= now()) or (o.status = 'running' and o.claimed_at < now() - interval '5 minutes')) and case when o.webhook_id is null then c.status = 'on' else w.active end
        and not exists (select 1 from outbox e where e.call_id = o.call_id and e.webhook_id is not distinct from o.webhook_id and e.id < o.id and e.status in ('waiting','running'))
      order by o.next_at limit 1 for update of o skip locked),
    took as (update outbox o set status = 'running', attempts = o.attempts + 1, claimed_at = now() from next where o.id = next.id returning o.*)
  select t.id, t.tenant_id, t.call_id, t.event, t.webhook_id, t.attempts, t.created_at, w.url, w.secret from took t left join webhooks w on w.id = t.webhook_id $$;
create function outbox_tidy() returns void language sql security definer set search_path = public, pg_temp as $$ delete from outbox where status in ('done','failed') and created_at < now() - interval '14 days' $$;
create function outbox_backlog() returns table (late int, broken int) language sql security definer set search_path = public, pg_temp as $$
  select (select count(*)::int from outbox where status = 'waiting' and created_at < now() - interval '2 hours'), (select count(*)::int from crm where status = 'broken') $$;
create function api_key_lookup(p_hash text) returns table (id uuid, tenant_id uuid, can_write boolean) language sql security definer set search_path = public, pg_temp as $$
  update api_keys set used_at = now() where hash = p_hash returning id, tenant_id, can_write $$;
revoke all on function outbox_add, outbox_calls, outbox_text, outbox_claim, outbox_tidy, outbox_backlog, api_key_lookup from public;
grant execute on function outbox_claim, outbox_tidy, outbox_backlog, api_key_lookup to switchyard_app;
