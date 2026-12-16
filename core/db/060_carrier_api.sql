-- BulkVS by its API: 911 addresses sent per number, 10DLC and porting orders sent by staff and checked by the server, numbers released at the carrier when they leave.
-- Numbered from 060: 046–059 belong to another branch. Nothing earlier is redefined except carrier_journal (not a desk function), and two lines of desk_journal and the start of desk_drop_number, patched in place.

-- 911. The carrier checks each address once (carrier_state) and keeps its own id for it; every number of ours that has an address is sent with that id.
-- A changed address is checked again, and its numbers are sent again. The company sees only these states and fixed texts; the carrier's words go to the operator's journal.
alter table e911_addresses add column carrier_id text, add column carrier_state text not null default 'waiting' check (carrier_state in ('waiting', 'valid', 'invalid')), add column carrier_reason text;
alter table numbers add column e911_address_id uuid, add constraint numbers_e911 foreign key (tenant_id, e911_address_id) references e911_addresses (tenant_id, id) on delete set null (e911_address_id),
  add column e911_state text check (e911_state in ('waiting', 'sent', 'failed')), add column e911_reason text,
  add column e911_sent_address uuid, -- the address the carrier has for this number now, or null; no foreign key: it outlives a deleted address until the record is removed
  add column e911_at timestamptz;
grant update (e911_address_id, e911_state, e911_reason, e911_sent_address, e911_at) on numbers to switchyard_app;

-- Orders placed with the carrier for a 10DLC campaign or a number move. Staff start them; the server checks them. Only through the functions below: the fee is money, shown to the owner role only.
-- 'unknown': asked, and the carrier did not answer clearly (it may have been placed: nothing is sent again until staff say they checked). 'pending': placed, being followed. 'done' and 'failed' are final.
create table carrier_orders (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references tenants on delete cascade, -- not tenant_id: the deletion job empties tables by that column, and these go with the company
  kind text not null check (kind in ('tendlc', 'port')), item_id uuid not null, order_id text, state text not null default 'unknown' check (state in ('unknown', 'pending', 'done', 'failed')),
  tcr text check (tcr ~ '^[A-Za-z0-9]{3,20}$'), fee_cents int, carrier_status text, attached boolean not null default false,
  started_by uuid references users on delete set null, created_at timestamptz not null default now(), checked_at timestamptz);
create unique index carrier_orders_open on carrier_orders (kind, item_id) where state in ('unknown', 'pending');
create index carrier_orders_item on carrier_orders (kind, item_id, created_at desc);
create unique index carrier_orders_tcr on carrier_orders (upper(tcr)) where tcr is not null and state <> 'failed'; -- one campaign id belongs to one order
alter table carrier_orders enable row level security; -- no policy and no grant: the app reaches it only through the functions below

-- Numbers that left us and are given back to the carrier: queued when a BulkVS number is deleted (staff took it away, or the company was deleted), tried until the carrier says done.
create table carrier_releases (
  id bigint generated always as identity primary key, e164 text not null, company_id uuid, company text, -- no foreign key: the company may be gone
  queued_at timestamptz not null default now(), attempts int not null default 0, last_error text, journaled_at timestamptz, done_at timestamptz,
  outcome text check (outcome in ('released', 'gone', 'kept', 'abandoned')), check ((done_at is null) = (outcome is null)));
create unique index carrier_releases_open on carrier_releases (e164) where done_at is null;
alter table carrier_releases enable row level security;

create function numbers_released() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if old.carrier = 'bulkvs' then
    insert into carrier_releases (e164, company_id, company) values (old.e164, old.tenant_id, (select t.name from tenants t where t.id = old.tenant_id)) on conflict (e164) where done_at is null do nothing;
  end if; return old; end $$;
create trigger numbers_released after delete on numbers for each row execute function numbers_released();

-- As in 043, with the carrier's entries. Purchases stay 'carrier' (shown as Number purchase); what comes from the BulkVS API is 'bulkvs'.
create or replace function carrier_journal(p_tenant uuid, p_action text, p_detail jsonb) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if p_action not in ('number_purchase_unknown', 'number_paid_not_added', 'e911_refused', 'e911_address_invalid', 'tendlc_carrier_refused', 'tendlc_carrier_unknown',
    'port_carrier_refused', 'port_carrier_unknown', 'port_carrier_update', 'port_attach_failed', 'port_carrier_problem') then raise exception 'not a carrier entry'; end if;
  insert into audit_log (tenant_id, action, detail) values (null, p_action, p_detail || jsonb_build_object('by', case when p_action like 'number\_%' then 'carrier' else 'bulkvs' end, 'id', p_tenant, 'company', (select t.name from tenants t where t.id = p_tenant))); end $$;

-- The journal names entries of the BulkVS API as such. Patched in place, so whatever else changed in it since stays.
create or replace function pg_temp.patch(f regprocedure, old text, new text) returns void language plpgsql as $$ declare d text := pg_get_functiondef(f); begin
  if position(old in d) = 0 then raise exception '% has changed: %', f, old; end if; execute replace(d, old, new); end $$;
select pg_temp.patch('desk_journal(uuid)', $x$when a.detail->>'by' = 'carrier' then 'Number purchase'$x$, $x$when a.detail->>'by' = 'carrier' then 'Number purchase' when a.detail->>'by' = 'bulkvs' then 'BulkVS'$x$);
select pg_temp.patch('desk_journal(uuid)', $x$in ('service operator', 'stripe', 'clock', 'deletion', 'carrier')$x$, $x$in ('service operator', 'stripe', 'clock', 'deletion', 'carrier', 'bulkvs')$x$);
drop function pg_temp.patch;

-- Staff (owner, support) send a sent campaign or a received number move to the carrier. One open order per item; never for a closed company.
-- Answers 'missing', 'closed', 'status' (not waiting for this), 'brand' (the brand is not sent), 'open' (an order is open), or 'ok' with the order and what the carrier needs.
create function desk_carrier_start(p_by uuid, p_kind text, p_tenant uuid, p_item uuid) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare t tenants; o uuid; x jsonb; begin
  perform desk_check_role(p_by, '{owner,support}');
  if p_kind = 'tendlc' then
    select to_jsonb(c) into x from tendlc_campaigns c where c.id = p_item and c.tenant_id = p_tenant for update;
    if x is null or x->>'status' = 'draft' then return jsonb_build_object('outcome', 'missing'); end if;
  elsif p_kind = 'port' then
    select to_jsonb(r) into x from port_requests r where r.id = p_item and r.status <> 'draft' for update;
    if x is null then return jsonb_build_object('outcome', 'missing'); end if;
  else raise exception 'not an order kind' using errcode = '22023'; end if;
  select * into t from tenants where tenants.id = (x->>'tenant_id')::uuid;
  if t.closed_at is not null then return jsonb_build_object('outcome', 'closed'); end if;
  if x->>'status' <> 'submitted' then return jsonb_build_object('outcome', 'status'); end if;
  if p_kind = 'tendlc' and not exists (select from tendlc_brands b where b.tenant_id = t.id and b.status in ('submitted', 'approved')) then return jsonb_build_object('outcome', 'brand'); end if;
  -- A campaign sent again after a rejection is a new registration: an order from before that sending is over.
  if p_kind = 'tendlc' then update carrier_orders k set state = 'failed', checked_at = now() where k.kind = 'tendlc' and k.item_id = p_item and k.state in ('unknown', 'pending')
    and k.created_at < (select max(e.at) from tendlc_events e where e.campaign_id = p_item and e.status = 'submitted'); end if;
  if exists (select from carrier_orders k where k.kind = p_kind and k.item_id = p_item and k.state in ('unknown', 'pending')) then return jsonb_build_object('outcome', 'open'); end if;
  insert into carrier_orders (company_id, kind, item_id, started_by) values (t.id, p_kind, p_item, p_by) returning id into o;
  return jsonb_build_object('outcome', 'ok', 'order', o, 'tenant', t.id, 'company', t.name, 'item', x,
    'brand', case when p_kind = 'tendlc' then (select to_jsonb(b) from tendlc_brands b where b.tenant_id = t.id) end); end $$;

-- What the carrier answered to an order staff started: placed ('pending', with its number and fee), refused ('failed'), or unclear (stays 'unknown'). Both journals get the step; the fee only this table.
create function desk_carrier_result(p_by uuid, p_order uuid, p_state text, p_order_id text, p_fee_cents int, p_status text) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare k carrier_orders; begin
  perform desk_check_role(p_by, '{owner,support}');
  if p_state not in ('unknown', 'pending', 'failed') then raise exception 'not a result' using errcode = '22023'; end if;
  update carrier_orders set state = p_state, order_id = p_order_id, fee_cents = p_fee_cents, carrier_status = p_status, checked_at = now() where id = p_order and state = 'unknown' returning * into k;
  if not found then raise exception 'no such order waiting for its answer' using errcode = '55000'; end if;
  perform desk_log(p_by, k.company_id, k.kind || '_carrier_' || case p_state when 'pending' then 'sent' when 'failed' then 'refused' else 'unclear' end, jsonb_strip_nulls(jsonb_build_object(case when k.kind = 'port' then 'request' else 'campaign' end, k.item_id, 'order', p_order_id))); end $$;

-- After an unclear answer staff looked at the carrier: either nothing was placed (the order fails, and it may be sent again) or it was, with this number (it is followed from now on).
create function desk_carrier_checked(p_by uuid, p_order uuid, p_order_id text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ declare k carrier_orders; begin
  perform desk_check_role(p_by, '{owner,support}');
  update carrier_orders set state = case when nullif(btrim(p_order_id), '') is null then 'failed' else 'pending' end, order_id = nullif(btrim(p_order_id), ''), checked_at = now() where id = p_order and state = 'unknown' returning * into k;
  if not found then return false; end if;
  perform desk_log(p_by, k.company_id, k.kind || '_carrier_checked', jsonb_strip_nulls(jsonb_build_object(case when k.kind = 'port' then 'request' else 'campaign' end, k.item_id, 'order', k.order_id))); return true; end $$;

-- The campaign's id at The Campaign Registry, as BulkVS reports it once the campaign is filed (by mail or in its portal). The hourly check asks for its approval with it.
create function desk_carrier_tcr(p_by uuid, p_order uuid, p_tcr text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ declare k carrier_orders; begin
  perform desk_check_role(p_by, '{owner,support}');
  if exists (select from carrier_orders x where upper(x.tcr) = upper(btrim(p_tcr)) and x.state <> 'failed' and x.id <> p_order) then return false; end if;
  update carrier_orders set tcr = upper(btrim(p_tcr)) where id = p_order and kind = 'tendlc' and state = 'pending' returning * into k;
  if not found then return false; end if;
  perform desk_log(p_by, k.company_id, 'tendlc_carrier_id_set', jsonb_build_object('campaign', k.item_id, 'tcr', k.tcr)); return true; end $$;

-- The orders of one company for staff: the fee only for the owner role. Newest first.
create function desk_carrier_orders(p_by uuid, p_tenant uuid) returns table (id uuid, kind text, item_id uuid, order_id text, state text, tcr text, fee_cents int, carrier_status text, attached boolean, created_at timestamptz, checked_at timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$ declare m boolean; begin
  perform desk_check_role(p_by, '{owner,support}'); m := exists (select from users u where u.id = p_by and u.operator_role = 'owner');
  return query select k.id, k.kind, k.item_id, k.order_id, k.state, k.tcr, case when m then k.fee_cents end, k.carrier_status, k.attached, k.created_at, k.checked_at from carrier_orders k where k.company_id = p_tenant order by k.created_at desc limit 200; end $$;

-- The server's own side, with no person of staff: the orders to follow, and what it saw.
-- First it closes orders whose item staff finished by hand: a campaign answered, a move done; a move cancelled or rejected while BulkVS still has it is journaled once, to be stopped there.
-- An order younger than five minutes is left to the staff action that placed it; a campaign without its id waits for staff.
create function carrier_orders_due() returns table (id uuid, kind text, item_id uuid, company_id uuid, order_id text, tcr text, attached boolean, carrier_status text) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update carrier_orders k set state = case when c.status = 'approved' then 'done' else 'failed' end, checked_at = now() from tendlc_campaigns c where c.id = k.item_id and k.kind = 'tendlc' and k.state = 'pending' and c.status <> 'submitted';
  update carrier_orders k set state = 'failed', checked_at = now() where k.kind = 'tendlc' and k.state = 'pending' and not exists (select from tendlc_campaigns c where c.id = k.item_id);
  with gone as (update carrier_orders k set state = case when r.status = 'done' then 'done' else 'failed' end, checked_at = now() from port_requests r
      where r.id = k.item_id and k.kind = 'port' and k.state = 'pending' and r.status in ('done', 'rejected', 'cancelled') returning k.*, r.status, r.numbers)
    insert into audit_log (tenant_id, action, detail) select null, 'port_carrier_problem', jsonb_build_object('by', 'bulkvs', 'id', g.company_id, 'company', (select t.name from tenants t where t.id = g.company_id), 'request', g.item_id, 'order', g.order_id, 'numbers', g.numbers,
      'error', 'The move was ' || g.status || ' here while BulkVS still has the order. Cancel it at BulkVS, or release the numbers if they arrived.') from gone g where g.status <> 'done';
  return query select k.id, k.kind, k.item_id, k.company_id, k.order_id, k.tcr, k.attached, k.carrier_status from carrier_orders k join tenants t on t.id = k.company_id and t.closed_at is null
    where k.state = 'pending' and k.created_at < now() - interval '5 minutes' and (k.kind = 'port' or k.tcr is not null) order by k.checked_at nulls first limit 200; end $$;

-- Is a carrier order open for this item? For the company's cancel, which must not cancel what BulkVS is working on. Yes or no only.
create function carrier_order_open(p_kind text, p_item uuid) returns boolean language sql stable security definer set search_path = public, pg_temp as
  $$ select exists (select from carrier_orders k where k.kind = p_kind and k.item_id = p_item and k.state in ('unknown', 'pending')) $$;

-- A company deleted with a move still open at BulkVS (requests go only with their company): the journal keeps what staff must stop or release there.
create function carrier_orders_gone() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ declare k carrier_orders; begin
  for k in select * from carrier_orders where kind = 'port' and item_id = old.id and state in ('unknown', 'pending') loop
    insert into audit_log (tenant_id, action, detail) values (null, 'port_carrier_problem', jsonb_build_object('by', 'bulkvs', 'id', old.tenant_id, 'company', (select t.name from tenants t where t.id = old.tenant_id), 'request', old.id, 'order', k.order_id,
      'numbers', old.numbers, 'error', 'The company was deleted while BulkVS still had this order. Cancel it at BulkVS, or release the numbers if they arrived.'));
  end loop; return old; end $$;
create trigger carrier_orders_gone before delete on port_requests for each row execute function carrier_orders_gone();

-- Staff no longer take numbers away from a closed company: it may be reopened within 60 days, and a number given back to BulkVS cannot be taken back. Patched in place, as 044 does.
create or replace function pg_temp.patch(f regprocedure, old text, new text) returns void language plpgsql as $$ declare d text := pg_get_functiondef(f); begin
  if position(old in d) = 0 then raise exception '% has changed: %', f, old; end if; execute replace(d, old, new); end $$;
select pg_temp.patch('desk_drop_number(uuid,uuid,text)', $x$perform desk_check_role(p_by, '{owner,support}');$x$,
  $x$perform desk_check_role(p_by, '{owner,support}'); if exists (select from tenants where tenants.id = p_tenant and closed_at is not null) then raise exception 'the company is closed' using errcode = '55000'; end if;$x$);
drop function pg_temp.patch;
create function carrier_order_seen(p_order uuid, p_status text, p_attached boolean) returns void language sql security definer set search_path = public, pg_temp as
  $$ update carrier_orders set carrier_status = coalesce(p_status, carrier_status), attached = attached or coalesce(p_attached, false), checked_at = now() where id = p_order $$;

-- The carrier approved a campaign: the brand is approved with it when it was waiting, and the campaign; both journals and the history say so. Once.
create function carrier_tendlc_approved(p_order uuid) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$ declare k carrier_orders; c tendlc_campaigns; begin
  select * into k from carrier_orders where id = p_order and kind = 'tendlc' and state = 'pending' for update; if not found then return jsonb_build_object('outcome', 'missing'); end if;
  select * into c from tendlc_campaigns where tendlc_campaigns.id = k.item_id for update;
  -- An approval belongs to what was sent with this order: a campaign sent again since (after a rejection) is a new registration, and staff send it again.
  if c.id is null or c.status <> 'submitted' or k.created_at < (select max(e.at) from tendlc_events e where e.campaign_id = c.id and e.status = 'submitted') then
    update carrier_orders set state = 'failed', checked_at = now() where id = p_order; return jsonb_build_object('outcome', 'missing'); end if;
  update carrier_orders set state = 'done', checked_at = now() where id = p_order;
  if exists (select from tendlc_brands b where b.tenant_id = c.tenant_id and b.status = 'submitted') then
    update tendlc_brands set status = 'approved', reason = null where tenant_id = c.tenant_id;
    insert into tendlc_events (tenant_id, campaign_id, status, note, by_operator) values (c.tenant_id, null, 'approved', 'Approved with the campaign.', true);
  end if;
  update tendlc_campaigns set status = 'approved', reason = null where id = c.id;
  insert into tendlc_events (tenant_id, campaign_id, status, by_operator) values (c.tenant_id, c.id, 'approved', true);
  insert into audit_log (tenant_id, action, detail) values (c.tenant_id, 'tendlc_status_changed', jsonb_build_object('kind', 'campaign', 'id', c.id, 'status', 'approved', 'was', 'submitted', 'by', 'bulkvs', 'tcr', k.tcr));
  return jsonb_build_object('outcome', 'ok', 'tenant', c.tenant_id, 'campaign', c.id); end $$;

-- The carrier moved a number move on: the date it set (scheduled) or done. As desk_port_status, without a person of staff; only for a request with this order.
-- Answers 'missing', 'final', 'closed', 'same', or 'ok' with the numbers.
create function carrier_port_moved(p_order uuid, p_status text, p_foc date, p_note text) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$ declare k carrier_orders; r port_requests; begin
  if p_status not in ('scheduled', 'done') then raise exception 'not a status the carrier sets' using errcode = '22023'; end if;
  select * into k from carrier_orders where id = p_order and kind = 'port' and state = 'pending' for update; if not found then return jsonb_build_object('outcome', 'missing'); end if;
  select * into r from port_requests where id = k.item_id for update;
  if r.status in ('done', 'rejected', 'cancelled') then
    update carrier_orders set state = case when r.status = 'done' then 'done' else 'failed' end, checked_at = now() where id = p_order;
    if r.status <> 'done' then insert into audit_log (tenant_id, action, detail) values (null, 'port_carrier_problem', jsonb_build_object('by', 'bulkvs', 'id', r.tenant_id, 'company', (select t.name from tenants t where t.id = r.tenant_id), 'request', r.id, 'order', k.order_id, 'numbers', r.numbers,
      'error', 'BulkVS reports ' || p_status || ' for a move that was ' || r.status || ' here. Cancel it at BulkVS, or release the numbers if they arrived.')); end if;
    return jsonb_build_object('outcome', 'final'); end if;
  if exists (select from tenants where tenants.id = r.tenant_id and closed_at is not null) then return jsonb_build_object('outcome', 'closed'); end if;
  if p_status = 'scheduled' and (p_foc is null or r.status = 'scheduled' and r.foc_date = p_foc) then return jsonb_build_object('outcome', 'same'); end if;
  update port_requests set status = p_status, foc_date = coalesce(p_foc, foc_date) where id = r.id;
  insert into port_events (tenant_id, request_id, status, note, by_operator) values (r.tenant_id, r.id, p_status, nullif(btrim(p_note), ''), true);
  insert into audit_log (tenant_id, action, detail) values (r.tenant_id, 'port_status_changed', jsonb_strip_nulls(jsonb_build_object('request', r.id, 'status', p_status, 'was', r.status, 'focDate', p_foc, 'by', 'bulkvs', 'order', k.order_id)));
  if p_status = 'done' then update carrier_orders set state = 'done', checked_at = now() where id = p_order; end if;
  return jsonb_build_object('outcome', 'ok', 'tenant', r.tenant_id, 'request', r.id, 'numbers', r.numbers); end $$;

-- A number of a move the carrier finished joins the company, as staff add numbers: the first department, BulkVS. Only a number of that very request, once it is done.
create function carrier_port_number(p_order uuid, p_e164 text) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare r port_requests; begin
  select p.* into r from carrier_orders k join port_requests p on p.id = k.item_id where k.id = p_order and k.kind = 'port' and p.status = 'done' and p_e164 = any(p.numbers);
  if not found then raise exception 'not a number of a finished move' using errcode = '42501'; end if;
  insert into numbers (e164, tenant_id, carrier, local_pool, department_id) values (p_e164, r.tenant_id, 'bulkvs', false, (select d.id from departments d where d.tenant_id = r.tenant_id order by d.name limit 1));
  insert into audit_log (tenant_id, action, detail) values (r.tenant_id, 'number_added', jsonb_build_object('number', p_e164, 'carrier', 'bulkvs', 'by', 'bulkvs', 'request', r.id)); end $$;

-- Releases: those still to do (a number that is ours again is kept, not released), and what the carrier said. A failure is journaled at most once a day, with the carrier's words;
-- after 14 days the release is given up and left to staff, once in the journal.
create function releases_due(p_e164 text default null) returns table (id bigint, e164 text, company_id uuid, attempts int) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update carrier_releases c set done_at = now(), outcome = 'kept' where c.done_at is null and exists (select from numbers n where n.e164 = c.e164);
  return query select c.id, c.e164, c.company_id, c.attempts from carrier_releases c where c.done_at is null and (p_e164 is null or c.e164 = p_e164) order by c.queued_at limit 500; end $$;
create function release_result(p_id bigint, p_outcome text, p_error text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare c carrier_releases; begin
  if p_outcome not in ('released', 'gone', 'failed') then raise exception 'not a release outcome' using errcode = '22023'; end if;
  select * into c from carrier_releases where id = p_id and done_at is null for update; if not found then return 'missing'; end if;
  if p_outcome in ('released', 'gone') then
    update carrier_releases set done_at = now(), outcome = p_outcome, attempts = attempts + 1, last_error = null where id = p_id;
    insert into audit_log (tenant_id, action, detail) values (null, 'number_released', jsonb_build_object('by', 'bulkvs', 'id', c.company_id, 'company', c.company, 'number', c.e164, 'notFound', p_outcome = 'gone'));
    return p_outcome; end if;
  update carrier_releases set attempts = attempts + 1, last_error = left(p_error, 500) where id = p_id;
  if c.queued_at < now() - interval '14 days' then
    update carrier_releases set done_at = now(), outcome = 'abandoned' where id = p_id;
    insert into audit_log (tenant_id, action, detail) values (null, 'number_release_abandoned', jsonb_build_object('by', 'bulkvs', 'id', c.company_id, 'company', c.company, 'number', c.e164, 'error', left(p_error, 500)));
    return 'abandoned'; end if;
  if c.journaled_at is null or c.journaled_at < now() - interval '23 hours' then
    update carrier_releases set journaled_at = now() where id = p_id;
    insert into audit_log (tenant_id, action, detail) values (null, 'number_release_failed', jsonb_build_object('by', 'bulkvs', 'id', c.company_id, 'company', c.company, 'number', c.e164, 'error', left(p_error, 500), 'tries', c.attempts + 1));
  end if; return 'failed'; end $$;

-- The 911 work of all companies: those with a BulkVS number waiting, or refused more than a day ago (tried again).
create function e911_due(p_refused text) returns setof uuid language sql security definer set search_path = public, pg_temp as
  $$ select distinct n.tenant_id from numbers n join tenants t on t.id = n.tenant_id and t.closed_at is null where n.carrier = 'bulkvs' and (n.e911_state = 'waiting' or n.e911_state = 'failed' and n.e911_reason = p_refused and n.e911_at < now() - interval '1 day') $$;

revoke all on function numbers_released, desk_carrier_start, desk_carrier_result, desk_carrier_checked, desk_carrier_tcr, desk_carrier_orders, carrier_orders_due, carrier_order_seen, carrier_tendlc_approved, carrier_port_moved, carrier_port_number, releases_due, release_result, e911_due, carrier_order_open, carrier_orders_gone from public;
grant execute on function desk_carrier_start, desk_carrier_result, desk_carrier_checked, desk_carrier_tcr, desk_carrier_orders, carrier_orders_due, carrier_order_seen, carrier_tendlc_approved, carrier_port_moved, carrier_port_number, releases_due, release_result, e911_due, carrier_order_open to switchyard_app;
