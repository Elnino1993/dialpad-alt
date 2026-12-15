-- The bill a company sees, and the operator's billing controls: plan, trial, graduation, discount, refund.
alter table tenants add column trial_days int, -- set by the operator before the card: the trial Checkout gives instead of the plan's
  add column paid_invoice text, add column paid_cents int, add column paid_at timestamptz, -- the last paid invoice, which a refund goes to
  add column pending_plan_id uuid references plans, -- chosen during a paid month: it takes over once that month is billed, so the month is billed on the terms it was used under
  add column had_subscription boolean not null default false; -- the free trial is given once per company

-- A discount or refund the operator asked for, by the id the page sent, so a second click or a retry does nothing twice.
create table billing_requests (id uuid primary key, tenant_id uuid not null references tenants, kind text not null check (kind in ('refund','discount')), invoice text, cents int, detail jsonb not null, at timestamptz not null default now(), done_at timestamptz);
revoke all on billing_requests from switchyard_app;

-- The newest paid invoice, applied in the order Stripe made them.
create function billing_last_paid(p_tenant uuid, p_at timestamptz, p_invoice text, p_cents int) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants set paid_invoice = p_invoice, paid_cents = p_cents, paid_at = p_at where tenants.id = p_tenant and p_cents > 0 and (paid_at is null or paid_at <= p_at) $$;

-- The own company's bill, in a company transaction. Seats are active people; numbers are active ones over what the plan includes.
create function billing_mine() returns table (plan jsonb, next_plan jsonb, state text, period_start timestamptz, period_end timestamptz, new_until timestamptz, failed_at timestamptz, customer text, subscription text, live boolean, trial_days int, people int, numbers int, owner_email text)
language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(p), (select jsonb_build_object('id', x.id, 'name', x.name) from plans x where x.id = n.pending_plan_id), n.billing_state, n.period_start, n.period_end, n.new_until, n.failed_at, n.stripe_customer, n.stripe_subscription,
    n.stripe_subscription is not null and n.billing_state <> 'cancelled',
    -- A trial the operator gave counts; the plan's trial only for a company that never had a subscription.
    case when n.trial_days is not null then n.trial_days when n.had_subscription or n.stripe_subscription is not null then 0 else p.trial_days end,
    (select count(*)::int from users u where u.tenant_id = n.id and u.active), greatest(0, (select count(*)::int from numbers m where m.tenant_id = n.id and m.active) - coalesce(p.numbers_included, 0)),
    (select u.email from users u where u.tenant_id = n.id and u.owner and u.active)
  from tenants n left join plans p on p.id = n.plan_id where n.id = nullif(current_setting('app.tenant_id', true), '')::uuid $$;
-- A plan a company may choose itself: for sale and in Stripe.
create function billing_plan_for_sale(p_plan uuid) returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(p) from plans p where p.id = p_plan and p.public and p.archived_at is null and p.stripe_seat_price is not null and p.stripe_number_price is not null $$;
-- With a live subscription, Stripe has moved it to the plan's prices for the next month: the plan waits until this month is billed. Without one it applies at once.
create function billing_plan_to(p_tenant uuid, p_plan uuid, p_moved boolean) returns plans language plpgsql security definer set search_path = public, pg_temp as $$ declare p plans; begin
  select * into p from plans where plans.id = p_plan and archived_at is null; if not found then raise exception 'plan % not found', p_plan using errcode = '22023'; end if;
  if p_moved then update tenants set pending_plan_id = case when plan_id = p.id then null else p.id end, sub_seat_price = p.stripe_seat_price, sub_number_price = p.stripe_number_price where tenants.id = p_tenant;
  else update tenants set plan_id = p.id, pending_plan_id = null where tenants.id = p_tenant; end if;
  return p; end $$;
-- Only the owner, and only a plan for sale.
create function billing_set_plan(p_by uuid, p_plan uuid, p_moved boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; p plans; begin
  if not exists (select from users where users.id = p_by and users.tenant_id = t and owner and active) then raise exception 'not the owner' using errcode = '42501'; end if;
  if billing_plan_for_sale(p_plan) is null then raise exception 'plan % is not for sale', p_plan using errcode = '22023'; end if;
  p := billing_plan_to(t, p_plan, p_moved);
  insert into audit_log (tenant_id, user_id, action, detail) values (t, p_by, 'plan_changed', jsonb_build_object('plan', p.name)); end $$;
-- After the draft for the month that ended is complete.
create function billing_plan_due(p_tenant uuid) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants set plan_id = pending_plan_id, pending_plan_id = null where tenants.id = p_tenant and pending_plan_id is not null $$;

-- What the operator's billing actions need of a company.
create function desk_billing(p_by uuid, p_tenant uuid) returns table (plan_id uuid, name text, subscription text, live boolean, owner_email text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select n.plan_id, n.name, n.stripe_subscription, n.stripe_subscription is not null and n.billing_state <> 'cancelled', (select u.email from users u where u.tenant_id = n.id and u.owner and u.active) from tenants n where n.id = p_tenant; end $$;
-- Without a subscription the company only gets the plan: it pays from the day it adds a card.
create function desk_set_plan(p_by uuid, p_tenant uuid, p_plan uuid, p_moved boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare p plans; begin perform desk_check(p_by);
  p := billing_plan_to(p_tenant, p_plan, p_moved); perform desk_log(p_by, p_tenant, 'plan_assigned', jsonb_build_object('plan', p.name)); end $$;
-- The usual ceilings, as the billing clock gives them; what the company chose itself stays unless it was at the newcomer ceiling.
create function billing_lift(p_tenant uuid) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants t set calls_ceiling = greatest(t.calls_ceiling, 5), spend_ceiling = greatest(t.spend_ceiling, 10), ai_ceiling = greatest(t.ai_ceiling, 10),
    max_calls = case when t.max_calls >= t.calls_ceiling then greatest(t.calls_ceiling, 5) else t.max_calls end, max_spend_per_day = case when t.max_spend_per_day >= t.spend_ceiling then greatest(t.spend_ceiling, 10) else t.max_spend_per_day end,
    ai_max_per_day = case when t.ai_max_per_day >= t.ai_ceiling then greatest(t.ai_max_per_day, 5) else t.ai_max_per_day end, max_people = null, max_numbers = null, new_until = null where t.id = p_tenant $$;
-- Back to free: a company without a plan is never charged or limited. Ceilings the operator set for a company that was not new stay; a pause by the operator stays.
create function desk_drop_plan(p_by uuid, p_tenant uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if (select new_until is not null from tenants where tenants.id = p_tenant) then perform billing_lift(p_tenant); end if;
  update tenants set plan_id = null, pending_plan_id = null, had_subscription = had_subscription or stripe_subscription is not null, billing_state = 'none', stripe_subscription = null, sub_seat_price = null, sub_number_price = null, period_start = null, period_end = null, sent_seats = null, sent_numbers = null, trial_days = null, warned_on = null,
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

-- A subscription that ended counts as unpaid from that moment: outgoing calls stop at once, and the clock pauses the company 30 days after
-- (an earlier failure that is still open keeps its date). A plan chosen for the next month takes over, so a new card is for that one.
create or replace function billing_subscription(p_tenant uuid, p_at timestamptz, p_state text, p_start timestamptz, p_end timestamptz) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ declare ended boolean; begin
  select coalesce(p_state = 'cancelled', false) and plan_id is not null and billing_state <> 'cancelled' into ended from tenants where tenants.id = p_tenant and (billing_seen_at is null or billing_seen_at <= p_at);
  if not found then return false; end if;
  update tenants set billing_state = coalesce(p_state, billing_state), failed_at = case when p_state = 'past_due' then coalesce(failed_at, now()) when ended then coalesce(failed_at, p_at) else failed_at end,
    billing_hold = billing_hold or ended, plan_id = case when ended then coalesce(pending_plan_id, plan_id) else plan_id end, pending_plan_id = case when ended then null else pending_plan_id end,
    period_start = coalesce(p_start, period_start), period_end = coalesce(p_end, period_end), billing_seen_at = p_at where tenants.id = p_tenant;
  if ended then insert into audit_log (tenant_id, action, detail) values (p_tenant, 'subscription_ended', '{"by":"stripe"}'); end if; return true; end $$;
-- Money on an ended subscription (its last invoice) lifts nothing: only a new subscription that is paid does.
create or replace function billing_paid(p_tenant uuid, p_at timestamptz, p_cents int) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if p_cents <= 0 then return false; end if;
  update tenants set billing_state = 'active', failed_at = null, billing_hold = false, suspended_at = case when billing_suspended then null else suspended_at end, billing_suspended = false, billing_seen_at = p_at
    where tenants.id = p_tenant and billing_state <> 'cancelled' and (billing_seen_at is null or billing_seen_at <= p_at); return found; end $$;
-- A new card after the subscription ended: paid at Checkout, it lifts what the end put on, as a payment does. Its invoice may reach us before this, when the company could not be found by it yet.
drop function billing_card(uuid, text, text);
create function billing_card(p_tenant uuid, p_customer text, p_subscription text, p_paid boolean) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare n tenants; p plans; begin
  select * into n from tenants where tenants.id = p_tenant for update;
  if not found then return 'duplicate'; end if;
  if n.stripe_subscription = p_subscription then return 'same'; end if;
  if n.plan_id is null or (n.stripe_subscription is not null and n.billing_state <> 'cancelled') then return 'duplicate'; end if;
  select * into p from plans where plans.id = n.plan_id;
  update tenants set stripe_customer = p_customer, stripe_subscription = p_subscription, sub_seat_price = p.stripe_seat_price, sub_number_price = p.stripe_number_price, had_subscription = true, trial_days = null,
    billing_state = case when p.trial_days > 0 and not n.had_subscription and n.stripe_subscription is null then 'trial' else 'active' end,
    failed_at = case when p_paid then null else failed_at end, billing_hold = billing_hold and not p_paid, suspended_at = case when p_paid and billing_suspended then null else suspended_at end, billing_suspended = billing_suspended and not p_paid
    where tenants.id = p_tenant;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'card_added', jsonb_build_object('plan', p.name, 'subscription', p_subscription, 'by', 'stripe')); return 'set'; end $$;
-- The clock treats an ended subscription like an unpaid one.
create or replace function billing_clock_hold(p_now timestamptz) returns table (tenant uuid, name text, email text, pause_on timestamptz) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  return query with h as (update tenants n set billing_hold = true where n.plan_id is not null and n.billing_state in ('past_due', 'cancelled') and n.failed_at <= p_now - interval '7 days' and not n.billing_hold returning n.id, n.name, n.failed_at),
    j as (insert into audit_log (tenant_id, action, detail) select h.id, 'billing_held', '{"by":"clock"}' from h)
  select h.id, h.name, (select u.email from users u where u.tenant_id = h.id and u.owner and u.active), h.failed_at + interval '30 days' from h; end $$;
create or replace function billing_clock_suspend(p_now timestamptz) returns table (tenant uuid, name text, email text) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  return query with s as (update tenants n set billing_suspended = true, suspended_at = p_now, billing_hold = true where n.plan_id is not null and n.billing_state in ('past_due', 'cancelled') and n.failed_at <= p_now - interval '30 days' and not n.billing_suspended and n.suspended_at is null returning n.id, n.name),
    d as (delete from sessions x using users u, s where x.user_id = u.id and u.tenant_id = s.id and u.role <> 'admin'),
    j as (insert into audit_log (tenant_id, action, detail) select s.id, 'billing_suspended', '{"by":"clock"}' from s)
  select s.id, s.name, (select u.email from users u where u.tenant_id = s.id and u.owner and u.active) from s; end $$;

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

revoke all on function billing_card, billing_plan_to, billing_plan_due, billing_last_paid, billing_mine, billing_plan_for_sale, billing_set_plan, billing_lift, desk_billing, desk_set_plan, desk_drop_plan, desk_trial, desk_graduate, desk_request_take, desk_request_done, desk_request_drop, desk_companies from public;
grant execute on function billing_card, billing_plan_due, billing_last_paid, billing_mine, billing_plan_for_sale, billing_set_plan, desk_billing, desk_set_plan, desk_drop_plan, desk_trial, desk_graduate, desk_request_take, desk_request_done, desk_request_drop, desk_companies to switchyard_app;
