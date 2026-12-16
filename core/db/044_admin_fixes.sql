-- Fixes after the review of the admin panels. Functions of 034–043 are redefined here as they are now, with the change named above each.

-- A replacement in a function as it stands, refused when the function no longer has the text: so a change made since is never lost.
create or replace function pg_temp.patch(f regprocedure, old text, new text) returns void language plpgsql as $$ declare d text := pg_get_functiondef(f); begin
  if position(old in d) = 0 then raise exception '% has changed: %', f, old; end if; execute replace(d, old, new); end $$;

-- A closed company is never charged: a card added at Checkout after the closing is cancelled and refunded, as a second card is. A repeat of an earlier Checkout stays 'same'.
select pg_temp.patch('billing_card(uuid,text,text,boolean)', $x$if n.stripe_subscription = p_subscription then return 'same'; end if;$x$,
  $x$if n.stripe_subscription = p_subscription then return 'same'; end if; if n.closed_at is not null then return 'duplicate'; end if;$x$);

-- Porting and 10DLC: nothing more changes for a closed company.
select pg_temp.patch('desk_port_status(uuid,uuid,text,date,text,text)', $x$if not found then return jsonb_build_object('outcome', 'missing'); end if;$x$,
  $x$if not found then return jsonb_build_object('outcome', 'missing'); end if; if exists (select from tenants where tenants.id = r.tenant_id and closed_at is not null) then return jsonb_build_object('outcome', 'closed'); end if;$x$);
select pg_temp.patch('desk_tendlc_status(uuid,uuid,text,uuid,text,text,text)', $x$if p_status = 'rejected' and nullif(trim(p_reason), '') is null then return jsonb_build_object('outcome', 'reason'); end if;$x$,
  $x$if exists (select from tenants where tenants.id = p_tenant and closed_at is not null) then return jsonb_build_object('outcome', 'closed'); end if; if p_status = 'rejected' and nullif(trim(p_reason), '') is null then return jsonb_build_object('outcome', 'reason'); end if;$x$);

-- Plans and trials: nothing for a closed company. It is reopened first.
create or replace function desk_set_plan(p_by uuid, p_tenant uuid, p_plan uuid, p_moved boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare p plans; begin perform desk_check_role(p_by, '{owner,billing}');
  if exists (select from tenants where tenants.id = p_tenant and closed_at is not null) then raise exception 'the company is closed' using errcode = '55000'; end if;
  p := billing_plan_to(p_tenant, p_plan, p_moved); perform desk_log(p_by, p_tenant, 'plan_assigned', jsonb_build_object('plan', p.name)); end $$;
create or replace function desk_trial(p_by uuid, p_tenant uuid, p_days int, p_stored boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check_role(p_by, '{owner,billing}');
  if exists (select from tenants where tenants.id = p_tenant and closed_at is not null) then raise exception 'the company is closed' using errcode = '55000'; end if;
  if p_stored then update tenants set trial_days = p_days where tenants.id = p_tenant; end if;
  perform desk_log(p_by, p_tenant, 'trial_given', jsonb_build_object('days', p_days)); end $$;

-- Support never looks into a closed company.
create or replace function desk_settings_access(p_by uuid, p_tenant uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}');
  if exists (select from tenants where tenants.id = p_tenant and closed_at is not null) then return false; end if;
  if not exists (select from support_grants where tenant_id = p_tenant and revoked_at is null and until > now()) then return false; end if;
  perform desk_log(p_by, p_tenant, 'support_viewed', '{}'); return true; end $$;

-- As in 040, and the closing also ends what waits on the company: number moves not yet sent on are cancelled with a note, and a support window is revoked.
-- The journal entry lists the company's numbers: they stay ours at the carrier until somebody releases them there.
create or replace function desk_close(p_by uuid, p_tenant uuid, p_name text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare t tenants; begin
  perform desk_check_role(p_by, '{owner}');
  select * into t from tenants where tenants.id = p_tenant for update; if not found then return 'missing'; end if;
  if t.name is distinct from btrim(p_name) then return 'name'; end if;
  if exists (select from users where users.id = p_by and users.tenant_id = p_tenant) then return 'own'; end if;
  if exists (select from users where users.tenant_id = p_tenant and operator_role is not null and active) then return 'staff'; end if;
  if t.closed_at is not null then return 'closed'; end if;
  -- A pause for not paying becomes a pause for closing, so a late payment does not lift it.
  update tenants set closed_at = now(), closed_by = p_by, delete_after = now() + interval '60 days', suspended_at = coalesce(suspended_at, now()), billing_suspended = false where tenants.id = p_tenant;
  delete from sessions where user_id in (select users.id from users where users.tenant_id = p_tenant);
  with c as (update port_requests set status = 'cancelled' where port_requests.tenant_id = p_tenant and port_requests.status in ('draft', 'submitted') returning port_requests.id)
    insert into port_events (tenant_id, request_id, status, note, by_user, by_operator) select p_tenant, c.id, 'cancelled', 'The company was closed.', p_by, true from c;
  update support_grants set revoked_at = now() where support_grants.tenant_id = p_tenant and revoked_at is null;
  perform desk_log(p_by, p_tenant, 'company_closed', jsonb_build_object('deleteAfter', now() + interval '60 days', 'numbers', array(select n.e164 from numbers n where n.tenant_id = p_tenant order by n.e164))); return 'ok'; end $$;

-- Invoices and refunds are the platform's own money records: they stay when a company is deleted, with its name, so past totals keep.
alter table billing_invoices drop constraint billing_invoices_tenant_id_fkey, add column company_name text;
alter table billing_refunds drop constraint billing_refunds_tenant_id_fkey, add column company_name text;
select pg_temp.patch('desk_money(uuid,date,date)', $x$'company', t.name, 'tenant', t.id,$x$, $x$'company', coalesce(t.name, i.company_name), 'tenant', t.id,$x$);
select pg_temp.patch('desk_money(uuid,date,date)', $x$limit 500) i join tenants t on t.id = i.tenant_id$x$, $x$limit 500) i left join tenants t on t.id = i.tenant_id$x$);

-- Spoken texts are kept as files named after the text tidied as voice.ts does (spaces joined, trimmed, at most 600 characters), so texts that differ only in spaces share a file.
create function speech_key(p text) returns text language sql immutable set search_path = public, pg_temp as $$ select left(btrim(regexp_replace(p, '\s+', ' ', 'g')), 600) $$;
create or replace function texts_in_use(p_texts text[]) returns setof text language sql security definer set search_path = public, pg_temp as
  $$ select distinct x from unnest(p_texts) x where speech_key(x) in (select speech_key(k.text) from tenant_texts() k) $$;
-- Only the deletion functions below ask, and they hand out only texts nobody uses.
revoke execute on function texts_in_use from switchyard_app;

-- As in 040, except: invoices and refunds stay, named; the deletion entry lists the numbers; the texts handed back are only those no company still uses.
create or replace function purge_company(p_tenant uuid) returns table (name text, sounds uuid[], texts text[]) language plpgsql security definer set search_path = public, pg_temp as $$
declare t tenants; s uuid[]; x text[]; nums text[]; tabs text[]; waiting text[]; tb text; begin
  select * into t from tenants where tenants.id = p_tenant for update;
  if not found or t.closed_at is null or t.delete_after > now() then return; end if;
  if exists (select from users where users.tenant_id = p_tenant and operator_role is not null and active) then raise exception 'staff of the service work in this company'; end if;
  if t.stripe_subscription is not null and t.billing_state <> 'cancelled' then raise exception 'its Stripe subscription % is not cancelled yet', t.stripe_subscription; end if;
  s := array(select k.id from sounds k where k.tenant_id = p_tenant); x := array(select k.text from tenant_texts() k where k.tenant_id = p_tenant); nums := array(select n.e164 from numbers n where n.tenant_id = p_tenant order by n.e164);
  -- Captures are kept by number, not by company; one started by a person of this company, back when they were staff, would keep that person.
  delete from sip_captures where started_by in (select users.id from users where users.tenant_id = p_tenant);
  update billing_invoices set company_name = t.name where billing_invoices.tenant_id = p_tenant; update billing_refunds set company_name = t.name where billing_refunds.tenant_id = p_tenant;
  select array_agg(c.relname::text order by c.relname) into tabs from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped where c.relkind in ('r', 'p') and c.relname not in ('tenants', 'billing_invoices', 'billing_refunds');
  loop
    waiting := '{}';
    foreach tb in array tabs loop
      begin execute format('delete from %I where tenant_id = $1', tb) using p_tenant;
      exception when foreign_key_violation then waiting := waiting || tb; end;
    end loop;
    exit when cardinality(waiting) = 0;
    if cardinality(waiting) = cardinality(tabs) then raise exception 'rows of % are still pointed to', waiting; end if;
    tabs := waiting;
  end loop;
  delete from tenants where tenants.id = p_tenant;
  insert into audit_log (tenant_id, action, detail) values (null, 'company_deleted', jsonb_build_object('by', 'deletion', 'id', p_tenant, 'company', t.name, 'closedAt', t.closed_at, 'numbers', nums, 'sounds', s, 'texts', x));
  return query select t.name, s, array(select unnest(x) except select texts_in_use(x)); end $$;

-- Deleted companies whose files are not settled yet: each day for a week, then once more on the first run after day 6 (last), which settles them whatever the day.
-- Their texts are only those no company uses now.
create or replace function purge_recent() returns table (id uuid, sounds uuid[], texts text[], last boolean) language sql security definer set search_path = public, pg_temp as
  $$ select (a.detail->>'id')::uuid, array(select jsonb_array_elements_text(coalesce(a.detail->'sounds', '[]'))::uuid),
       array(select jsonb_array_elements_text(a.detail->'texts') except select texts_in_use(array(select jsonb_array_elements_text(a.detail->'texts')))), a.at <= now() - interval '6 days'
     from audit_log a where a.tenant_id is null and a.action = 'company_deleted' and a.detail ? 'texts' and not exists (select from tenants t where t.id::text = a.detail->>'id') $$;
-- The last run is recorded on the deletion entry itself: its lists of files go, and the company is not returned again.
create function purge_settled(p_tenant uuid) returns void language sql security definer set search_path = public, pg_temp as
  $$ update audit_log set detail = detail - 'sounds' - 'texts' where tenant_id is null and action = 'company_deleted' and detail->>'id' = p_tenant::text $$;

-- As in 040, with the entry made of named fields only, so the caller cannot name an operator. Files left are written once. A deleted company is named from its deletion entry.
create or replace function purge_journal(p_tenant uuid, p_action text, p_detail jsonb) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if p_action not in ('company_purge_refused', 'company_files_left') then raise exception 'not a deletion entry'; end if;
  if p_action = 'company_files_left' and exists (select from audit_log a where a.tenant_id is null and a.action = p_action and a.detail->>'id' = p_tenant::text) then return; end if;
  insert into audit_log (tenant_id, action, detail) values (null, p_action, jsonb_strip_nulls(jsonb_build_object('by', 'deletion', 'id', p_tenant, 'reason', p_detail->>'reason', 'files', p_detail->'files',
    'company', coalesce((select t.name from tenants t where t.id = p_tenant), (select a.detail->>'company' from audit_log a where a.tenant_id is null and a.action = 'company_deleted' and a.detail->>'id' = p_tenant::text order by a.id desc limit 1))))); end $$;

-- As after 043, with amounts of money (refunds, discounts, disputes, a day's spend) shown only to the roles that handle money.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ declare m boolean; begin perform desk_check(p_by);
  m := exists (select from users u where u.id = p_by and u.operator_role in ('owner', 'billing')); return query
  select a.at, coalesce(t.name, a.detail->>'company', 'No company'), a.action, a.detail - 'operator' - 'by' - 'sounds' - 'texts' - case when m then '{}'::text[] else '{cents,percent,spentToday}'::text[] end, coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' when a.detail->>'by' = 'deletion' then 'Deletion job' when a.detail->>'by' = 'carrier' then 'Number purchase' when a.detail->>'operator' = 'cli' then 'Server command' else 'removed' end)
  from audit_log a left join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock', 'deletion', 'carrier') or a.action = 'signed_up' order by a.id desc limit 500; end $$;

revoke all on function speech_key, purge_settled from public;
grant execute on function purge_settled to switchyard_app;
drop function pg_temp.patch;
