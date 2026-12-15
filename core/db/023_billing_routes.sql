-- The bill a company sees, and the operator's billing controls: plan, trial, graduation, discount, refund.
alter table tenants add column trial_days int, -- set by the operator before the card: the trial Checkout gives instead of the plan's
  add column paid_invoice text, add column paid_cents int, add column paid_at timestamptz; -- the last paid invoice, which a refund goes to

-- A discount or refund the operator asked for, by the id the page sent, so a second click or a retry does nothing twice.
create table billing_requests (id uuid primary key, tenant_id uuid not null references tenants, kind text not null check (kind in ('refund','discount')), invoice text, cents int, detail jsonb not null, at timestamptz not null default now(), done_at timestamptz);
revoke all on billing_requests from switchyard_app;

-- The newest paid invoice, applied in the order Stripe made them.
create function billing_last_paid(p_tenant uuid, p_at timestamptz, p_invoice text, p_cents int) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants set paid_invoice = p_invoice, paid_cents = p_cents, paid_at = p_at where tenants.id = p_tenant and p_cents > 0 and (paid_at is null or paid_at <= p_at) $$;

-- The own company's bill, in a company transaction. Seats are active people; numbers are active ones over what the plan includes.
create function billing_mine() returns table (plan jsonb, state text, period_start timestamptz, period_end timestamptz, new_until timestamptz, failed_at timestamptz, customer text, subscription text, live boolean, trial_days int, people int, numbers int, owner_email text)
language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(p), n.billing_state, n.period_start, n.period_end, n.new_until, n.failed_at, n.stripe_customer, n.stripe_subscription, n.stripe_subscription is not null and n.billing_state <> 'cancelled', coalesce(n.trial_days, p.trial_days),
    (select count(*)::int from users u where u.tenant_id = n.id and u.active), greatest(0, (select count(*)::int from numbers m where m.tenant_id = n.id and m.active) - coalesce(p.numbers_included, 0)),
    (select u.email from users u where u.tenant_id = n.id and u.owner and u.active)
  from tenants n left join plans p on p.id = n.plan_id where n.id = nullif(current_setting('app.tenant_id', true), '')::uuid $$;
-- A plan a company may choose itself: for sale and in Stripe.
create function billing_plan_for_sale(p_plan uuid) returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(p) from plans p where p.id = p_plan and p.public and p.archived_at is null and p.stripe_seat_price is not null and p.stripe_number_price is not null $$;
-- Only the owner. With a subscription, after Stripe moved it to the plan's prices.
create function billing_set_plan(p_by uuid, p_plan uuid, p_moved boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; p plans; begin
  if not exists (select from users where users.id = p_by and users.tenant_id = t and owner and active) then raise exception 'not the owner' using errcode = '42501'; end if;
  select * into p from plans where plans.id = p_plan;
  update tenants set plan_id = p.id, sub_seat_price = case when p_moved then p.stripe_seat_price else sub_seat_price end, sub_number_price = case when p_moved then p.stripe_number_price else sub_number_price end where tenants.id = t;
  insert into audit_log (tenant_id, user_id, action, detail) values (t, p_by, 'plan_changed', jsonb_build_object('plan', p.name)); end $$;

-- What the operator's billing actions need of a company.
create function desk_billing(p_by uuid, p_tenant uuid) returns table (plan_id uuid, name text, subscription text, live boolean, owner_email text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select n.plan_id, n.name, n.stripe_subscription, n.stripe_subscription is not null and n.billing_state <> 'cancelled', (select u.email from users u where u.tenant_id = n.id and u.owner and u.active) from tenants n where n.id = p_tenant; end $$;
-- Without a subscription the company only gets the plan: it pays from the day it adds a card.
create function desk_set_plan(p_by uuid, p_tenant uuid, p_plan uuid, p_moved boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare p plans; begin perform desk_check(p_by);
  select * into p from plans where plans.id = p_plan;
  update tenants set plan_id = p.id, sub_seat_price = case when p_moved then p.stripe_seat_price else sub_seat_price end, sub_number_price = case when p_moved then p.stripe_number_price else sub_number_price end where tenants.id = p_tenant;
  perform desk_log(p_by, p_tenant, 'plan_assigned', jsonb_build_object('plan', p.name)); end $$;
-- The usual ceilings, as the billing clock gives them; what the company chose itself stays unless it was at the newcomer ceiling.
create function billing_lift(p_tenant uuid) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants t set calls_ceiling = greatest(t.calls_ceiling, 5), spend_ceiling = greatest(t.spend_ceiling, 10), ai_ceiling = greatest(t.ai_ceiling, 10),
    max_calls = case when t.max_calls >= t.calls_ceiling then greatest(t.calls_ceiling, 5) else t.max_calls end, max_spend_per_day = case when t.max_spend_per_day >= t.spend_ceiling then greatest(t.spend_ceiling, 10) else t.max_spend_per_day end,
    ai_max_per_day = case when t.ai_max_per_day >= t.ai_ceiling then greatest(t.ai_max_per_day, 5) else t.ai_max_per_day end, max_people = null, max_numbers = null, new_until = null where t.id = p_tenant $$;
-- Back to free: a company without a plan is never charged or limited. Ceilings the operator set for a company that was not new stay; a pause by the operator stays.
create function desk_drop_plan(p_by uuid, p_tenant uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if (select new_until is not null from tenants where tenants.id = p_tenant) then perform billing_lift(p_tenant); end if;
  update tenants set plan_id = null, billing_state = 'none', stripe_subscription = null, sub_seat_price = null, sub_number_price = null, period_start = null, period_end = null, sent_seats = null, sent_numbers = null, trial_days = null, warned_on = null,
    billing_hold = false, suspended_at = case when billing_suspended then null else suspended_at end, billing_suspended = false, failed_at = null, new_until = null, max_people = null, max_numbers = null where tenants.id = p_tenant;
  perform desk_log(p_by, p_tenant, 'plan_removed', '{}'); end $$;
create function desk_trial(p_by uuid, p_tenant uuid, p_days int, p_stored boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if p_stored then update tenants set trial_days = p_days where tenants.id = p_tenant; end if;
  perform desk_log(p_by, p_tenant, 'trial_given', jsonb_build_object('days', p_days)); end $$;
-- Unlike the clock, the operator may lift the limits of a company that disputed a payment.
create function desk_graduate(p_by uuid, p_tenant uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if not exists (select from tenants where tenants.id = p_tenant) then return false; end if;
  perform billing_lift(p_tenant); perform desk_log(p_by, p_tenant, 'graduated', '{}'); return true; end $$;

-- 'take': do it now. 'done': done before. 'busy': another click is at it; one left unfinished for 5 minutes is taken again. 'conflict': the id was used for something else.
-- 'unpaid', 'over': no paid invoice, or more than is left of it. 'nosub': no live subscription to discount.
create function desk_request_take(p_by uuid, p_tenant uuid, p_key uuid, p_kind text, p_detail jsonb) returns table (outcome text, invoice text, subscription text) language plpgsql security definer set search_path = public, pg_temp as $$ declare n tenants; r billing_requests; c int := (p_detail->>'cents')::int; begin perform desk_check(p_by);
  select * into n from tenants where tenants.id = p_tenant for update; if not found then return query select 'missing', null::text, null::text; return; end if;
  select * into r from billing_requests where billing_requests.id = p_key for update;
  if found then
    if r.tenant_id <> p_tenant or r.kind <> p_kind or r.detail <> p_detail then return query select 'conflict', null::text, null::text; return; end if;
    if r.done_at is not null then return query select 'done', r.invoice, n.stripe_subscription; return; end if;
    if r.at > now() - interval '5 minutes' then return query select 'busy', null::text, null::text; return; end if;
    update billing_requests set at = now() where billing_requests.id = p_key; return query select 'take', r.invoice, n.stripe_subscription; return;
  end if;
  if p_kind = 'refund' then
    if n.paid_invoice is null then return query select 'unpaid', null::text, null::text; return; end if;
    if c > n.paid_cents - (select coalesce(sum(b.cents), 0) from billing_requests b where b.tenant_id = p_tenant and b.kind = 'refund' and b.invoice = n.paid_invoice) then return query select 'over', null::text, null::text; return; end if;
  elsif n.stripe_subscription is null or n.billing_state = 'cancelled' then return query select 'nosub', null::text, null::text; return; end if;
  insert into billing_requests (id, tenant_id, kind, invoice, cents, detail) values (p_key, p_tenant, p_kind, case when p_kind = 'refund' then n.paid_invoice end, c, p_detail);
  return query select 'take', case when p_kind = 'refund' then n.paid_invoice end, n.stripe_subscription; end $$;
create function desk_request_done(p_by uuid, p_key uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare r billing_requests; begin perform desk_check(p_by);
  update billing_requests set done_at = now() where billing_requests.id = p_key and done_at is null returning * into r;
  if found then perform desk_log(p_by, r.tenant_id, case r.kind when 'refund' then 'refunded' else 'discount_given' end, r.detail || jsonb_strip_nulls(jsonb_build_object('invoice', r.invoice))); end if; end $$;
-- Stripe refused: forgotten, so it can be asked again.
create function desk_request_drop(p_by uuid, p_key uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  delete from billing_requests where billing_requests.id = p_key and done_at is null; end $$;

-- The desk lists the plan, the state of payment, since when a payment is overdue and until when the company is new.
drop function desk_companies(uuid);
create function desk_companies(p_by uuid) returns table (id uuid, name text, created_at timestamptz, suspended_at timestamptz, people int, numbers int, calls_ceiling int, spend_ceiling float, ai_ceiling float, can_add_numbers boolean, live int, calls int, minutes int, spent float, spent_today float, ai float, last_call timestamptz,
  plan_id uuid, plan text, billing_state text, failed_at timestamptz, new_until timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select t.id, t.name, t.created_at, t.suspended_at, (select count(*)::int from users u where u.tenant_id = t.id and u.active), (select count(*)::int from numbers n where n.tenant_id = t.id and n.active), t.calls_ceiling, t.spend_ceiling::float, t.ai_ceiling::float, t.can_add_numbers,
    c.live, c.calls, c.minutes, c.spent, c.today, (select coalesce(sum(i.cost), 0)::float from insights i where i.tenant_id = t.id and i.claimed_at > now() - interval '30 days'), c.last,
    t.plan_id, p.name, t.billing_state, t.failed_at, t.new_until
  from tenants t left join plans p on p.id = t.plan_id cross join lateral (select count(*) filter (where k.ended_at is null)::int live, count(*)::int calls, coalesce(sum(least(240, ceil(extract(epoch from k.ended_at - case k.direction when 'in' then k.started_at else k.answered_at end) / 60))), 0)::int minutes,
    coalesce(sum(k.cost_estimate), 0)::float spent, coalesce(sum(k.cost_estimate) filter (where k.started_at > now() - interval '24 hours'), 0)::float today, max(k.started_at) last from calls k where k.tenant_id = t.id and k.started_at > now() - interval '30 days') c order by t.name; end $$;

revoke all on function billing_last_paid, billing_mine, billing_plan_for_sale, billing_set_plan, billing_lift, desk_billing, desk_set_plan, desk_drop_plan, desk_trial, desk_graduate, desk_request_take, desk_request_done, desk_request_drop, desk_companies from public;
grant execute on function billing_last_paid, billing_mine, billing_plan_for_sale, billing_set_plan, desk_billing, desk_set_plan, desk_drop_plan, desk_trial, desk_graduate, desk_request_take, desk_request_done, desk_request_drop, desk_companies to switchyard_app;
