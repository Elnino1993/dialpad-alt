-- Leaving: a company owner downloads the company's data; an owner of the service closes a company, which stops it at once and deletes it 60 days later unless it is reopened first.
-- Only the daily deletion job deletes a company, and only once its date has passed; no route deletes anything.
alter table tenants add column closed_at timestamptz, add column closed_by uuid, add column delete_after timestamptz,
  add constraint closed_has_date check ((closed_at is null) = (delete_after is null));

-- The owner's data, as one archive kept on disk for 7 days. The link in the mail carries a token stored here only as a hash; the same token opens the recordings listed in the archive.
create table data_exports (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, requested_by uuid references users on delete set null, created_at timestamptz not null default now(),
  status text not null default 'working' check (status in ('working', 'ready', 'failed', 'expired')), file text, size bigint, token_hash text unique, expires_at timestamptz);
create index data_exports_tenant on data_exports (tenant_id, created_at desc);
alter table data_exports enable row level security;
create policy tenant on data_exports using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on data_exports to switchyard_app;
grant update (status, file, size, token_hash, expires_at) on data_exports to switchyard_app;

-- A link from the mail, before anyone signs in. Works while it is fresh and the company's data still exists.
create function export_find(p_hash text) returns table (id uuid, tenant_id uuid, file text) language sql security definer set search_path = public, pg_temp as
  $$ select e.id, e.tenant_id, e.file from data_exports e where e.token_hash = p_hash and e.status = 'ready' and e.expires_at > now() $$;
-- Archives whose 7 days are over, so the daily job removes the files.
create function exports_expired(p_now timestamptz) returns table (id uuid, tenant_id uuid, file text) language sql security definer set search_path = public, pg_temp as
  $$ select e.id, e.tenant_id, e.file from data_exports e where e.status = 'ready' and e.expires_at <= p_now $$;

-- 'missing', 'name' (the typed name is not the company's), 'own' (the operator's own company), 'staff' (staff of the service work there), 'closed' (already), 'ok'.
create function desk_close(p_by uuid, p_tenant uuid, p_name text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare t tenants; begin
  perform desk_check_role(p_by, '{owner}');
  select * into t from tenants where tenants.id = p_tenant for update; if not found then return 'missing'; end if;
  if t.name is distinct from btrim(p_name) then return 'name'; end if;
  if exists (select from users where users.id = p_by and users.tenant_id = p_tenant) then return 'own'; end if;
  if exists (select from users where users.tenant_id = p_tenant and operator_role is not null and active) then return 'staff'; end if;
  if t.closed_at is not null then return 'closed'; end if;
  -- A pause for not paying becomes a pause for closing, so a late payment does not lift it.
  update tenants set closed_at = now(), closed_by = p_by, delete_after = now() + interval '60 days', suspended_at = coalesce(suspended_at, now()), billing_suspended = false where tenants.id = p_tenant;
  delete from sessions where user_id in (select users.id from users where users.tenant_id = p_tenant);
  perform desk_log(p_by, p_tenant, 'company_closed', jsonb_build_object('deleteAfter', now() + interval '60 days')); return 'ok'; end $$;
-- 'missing', 'name', 'open' (not closed), 'late' (its deletion date has passed), 'ok'. Everything comes back except the subscription: the company adds a card again.
create function desk_reopen(p_by uuid, p_tenant uuid, p_name text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare t tenants; begin
  perform desk_check_role(p_by, '{owner}');
  select * into t from tenants where tenants.id = p_tenant for update; if not found then return 'missing'; end if;
  if t.name is distinct from btrim(p_name) then return 'name'; end if;
  if t.closed_at is null then return 'open'; end if;
  if t.delete_after <= now() then return 'late'; end if;
  update tenants set closed_at = null, closed_by = null, delete_after = null, suspended_at = null where tenants.id = p_tenant;
  perform desk_log(p_by, p_tenant, 'company_reopened', jsonb_build_object('closedAt', t.closed_at)); return 'ok'; end $$;
-- Closed companies, for every staff role.
create function desk_closed(p_by uuid) returns table (id uuid, closed_at timestamptz, delete_after timestamptz) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check(p_by); return query select t.id, t.closed_at, t.delete_after from tenants t where t.closed_at is not null; end $$;
-- After Stripe cancelled the subscription of a closed company: no subscription and nothing to bill. The plan stays, so a reopened company adds a card and pays from then.
create function billing_closed(p_tenant uuid) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants set had_subscription = had_subscription or stripe_subscription is not null, billing_state = 'none', stripe_subscription = null, sub_seat_price = null, sub_number_price = null, period_start = null, period_end = null,
    sent_seats = null, sent_numbers = null, warned_on = null, billing_hold = false, billing_suspended = false, failed_at = null where tenants.id = p_tenant and closed_at is not null $$;
create function desk_close_billing(p_by uuid, p_tenant uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner}'); perform billing_closed(p_tenant); end $$;

-- As after 034, with its role check, and a closed company is not resumed by a pause switch: it is reopened.
create or replace function desk_suspend(p_by uuid, p_tenant uuid, p_on boolean) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check_role(p_by, '{owner,support}'); perform desk_check_reach(p_by, p_tenant, null);
  if exists (select from users where users.id = p_by and users.tenant_id = p_tenant) then return false; end if;
  if exists (select from tenants where tenants.id = p_tenant and closed_at is not null) then raise exception 'the company is closed' using errcode = '55000'; end if;
  update tenants set suspended_at = case when p_on then coalesce(suspended_at, now()) end, billing_suspended = billing_suspended and not p_on where tenants.id = p_tenant; if not found then return false; end if;
  perform desk_log(p_by, p_tenant, case when p_on then 'company_paused' else 'company_resumed' end, '{}'); return true; end $$;

-- The numbers of a closed company answer nobody: no call and no voicemail is taken for it any more.
create or replace function number_lookup(p_e164 text) returns table (tenant_id uuid, department_id uuid, carrier text, user_id uuid, skill text) language sql security definer set search_path = public, pg_temp as
  $$ select n.tenant_id, n.department_id, n.carrier, u.id, n.skill from numbers n join tenants t on t.id = n.tenant_id and t.closed_at is null left join users u on u.id = n.user_id and u.active where n.e164 = p_e164 and n.active $$;

-- Sign-in tells a closed company apart from a paused one.
drop function login_lookup(text);
create function login_lookup(p_email text) returns table (user_id uuid, password_hash text, totp boolean, suspended boolean, billing_suspended boolean, admin boolean, closed boolean) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.password_hash, coalesce(t.confirmed, false), n.suspended_at is not null, n.suspended_at is not null and n.billing_suspended, u.role = 'admin', n.closed_at is not null
     from users u join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id where lower(u.email) = lower(p_email) and u.active $$;

-- Companies whose deletion date has passed.
create function purge_due(p_now timestamptz) returns setof uuid language sql security definer set search_path = public, pg_temp as
  $$ select id from tenants where closed_at is not null and delete_after <= p_now order by delete_after $$;
-- Deletes one company with every row that carries its id, in one transaction, and leaves one journal entry that names it. Nothing when it was reopened or is not due.
-- Tables are found by their tenant_id column, so a table added later is included; a table that other rows still point to waits for them and is tried again.
create function purge_company(p_tenant uuid, p_now timestamptz) returns table (name text, sounds uuid[]) language plpgsql security definer set search_path = public, pg_temp as $$
declare t tenants; s uuid[]; tabs text[]; waiting text[]; tb text; begin
  select * into t from tenants where tenants.id = p_tenant for update;
  if not found or t.closed_at is null or t.delete_after > p_now then return; end if;
  if exists (select from users where users.tenant_id = p_tenant and operator_role is not null) then raise exception 'staff of the service work in company %', p_tenant; end if;
  s := array(select x.id from sounds x where x.tenant_id = p_tenant);
  -- Captures are kept by number, not by company; one started by a person of this company, back when they were staff, would keep that person.
  delete from sip_captures where started_by in (select users.id from users where users.tenant_id = p_tenant);
  select array_agg(c.relname::text order by c.relname) into tabs from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped where c.relkind in ('r', 'p') and c.relname <> 'tenants';
  loop
    waiting := '{}';
    foreach tb in array tabs loop
      begin execute format('delete from %I where tenant_id = $1', tb) using p_tenant;
      exception when foreign_key_violation then waiting := waiting || tb; end;
    end loop;
    exit when cardinality(waiting) = 0;
    if cardinality(waiting) = cardinality(tabs) then raise exception 'company % cannot be deleted: rows of % are still pointed to', p_tenant, waiting; end if;
    tabs := waiting;
  end loop;
  delete from tenants where tenants.id = p_tenant;
  insert into audit_log (tenant_id, action, detail) values (null, 'company_deleted', jsonb_build_object('by', 'deletion', 'id', p_tenant, 'company', t.name, 'closedAt', t.closed_at, 'sounds', s));
  return query select t.name, s; end $$;
-- Companies deleted in the last 7 days, so their folders are cleared again in case a file could not be removed the first time.
create function purge_recent(p_now timestamptz) returns table (id uuid, sounds uuid[]) language sql security definer set search_path = public, pg_temp as
  $$ select (a.detail->>'id')::uuid, array(select jsonb_array_elements_text(coalesce(a.detail->'sounds', '[]'))::uuid) from audit_log a where a.tenant_id is null and a.action = 'company_deleted' and a.at > p_now - interval '7 days' $$;

-- The journal names a deleted company from its entry, and shows the deletion job as such.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, coalesce(t.name, a.detail->>'company', 'No company'), a.action, a.detail - 'operator' - 'by' - 'sounds', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' when a.detail->>'by' = 'deletion' then 'Deletion job' when a.detail->>'operator' = 'cli' then 'Server command' else 'removed' end)
  from audit_log a left join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock', 'deletion') or a.action = 'signed_up' order by a.id desc limit 500; end $$;

revoke all on function export_find, exports_expired, desk_close, desk_reopen, desk_closed, billing_closed, desk_close_billing, login_lookup, purge_due, purge_company, purge_recent from public;
grant execute on function export_find, exports_expired, desk_close, desk_reopen, desk_closed, billing_closed, desk_close_billing, login_lookup, purge_due, purge_company, purge_recent to switchyard_app;
