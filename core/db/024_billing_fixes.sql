-- Fixes after the review of billing.
-- Payment events (paid, failed, disputed) are ordered among themselves, and subscription events among themselves: a late event of one kind never makes the other look out of date.
alter table tenants add column payment_seen_at timestamptz, -- when Stripe made the last payment event applied here
  add column terms jsonb; -- the usage terms of the billing month that runs: minutes per seat, overage, AI and tax as plan_terms gives them; null = the plan's

-- Usage terms as the bill counts them: thousandths of a cent a minute, tax in hundredths of a percent.
create function plan_terms(p plans) returns jsonb language sql immutable set search_path = public, pg_temp as $$
  select jsonb_build_object('package', p.minutes_per_seat, 'over_milli', round(p.overage_cents_per_min * 1000)::int, 'ai_milli', round(p.ai_cents_per_min * 1000)::int, 'tax_bp', round(p.tax_percent * 100)::int) $$;
revoke all on function plan_terms from public;
update tenants n set terms = plan_terms(p) from plans p where p.id = n.plan_id and n.stripe_subscription is not null;

-- A new subscription is billed on the terms of the day it starts, and Stripe has not been told its seats and numbers yet.
create function tenants_new_subscription() returns trigger language plpgsql set search_path = public, pg_temp as $$ begin
  if new.stripe_subscription is null then return new; end if;
  if tg_op = 'UPDATE' then if new.stripe_subscription is not distinct from old.stripe_subscription then return new; end if; end if;
  new.terms := (select plan_terms(p) from plans p where p.id = new.plan_id); new.sent_seats := null; new.sent_numbers := null; return new; end $$;
create trigger tenants_new_subscription before insert or update of stripe_subscription on tenants for each row execute function tenants_new_subscription();

-- The bill uses the terms of the month being billed, not the plan as it is now.
create or replace function billing_find(p_event text, p_customer text, p_subscription text) returns table (tenant uuid, name text, has_plan boolean, owner_email text, seat_prices text[], package int, over_milli int, ai_milli int, tax_bp int)
language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid; begin
  if p_subscription is not null then select n.id into t from tenants n where n.stripe_subscription = p_subscription;
  elsif p_customer is not null then select n.id into t from tenants n where n.stripe_customer = p_customer; end if;
  if t is null then return; end if;
  update billing_events set tenant_id = t where billing_events.id = p_event;
  return query select n.id, n.name, n.plan_id is not null, (select u.email from users u where u.tenant_id = n.id and u.owner and u.active limit 1), array_remove(array[n.sub_seat_price, p.stripe_seat_price], null),
    (x.j->>'package')::int, (x.j->>'over_milli')::int, (x.j->>'ai_milli')::int, (x.j->>'tax_bp')::int
    from tenants n left join plans p on p.id = n.plan_id cross join lateral (select coalesce(n.terms, plan_terms(p)) j) x where n.id = t; end $$;

-- After the draft for the month that ended is complete: a plan chosen during it takes over, and the new month keeps the terms of today.
create or replace function billing_plan_due(p_tenant uuid) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants n set plan_id = coalesce(n.pending_plan_id, n.plan_id), pending_plan_id = null, terms = (select plan_terms(p) from plans p where p.id = coalesce(n.pending_plan_id, n.plan_id)) where n.id = p_tenant $$;

-- The day the clock pauses the company when this change ended the subscription; null otherwise, and when the change is out of date.
drop function billing_subscription(uuid, timestamptz, text, timestamptz, timestamptz);
create function billing_subscription(p_tenant uuid, p_at timestamptz, p_state text, p_start timestamptz, p_end timestamptz) returns timestamptz language plpgsql security definer set search_path = public, pg_temp as $$ declare ended boolean; f timestamptz; begin
  select coalesce(p_state = 'cancelled', false) and plan_id is not null and billing_state <> 'cancelled' into ended from tenants where tenants.id = p_tenant and (billing_seen_at is null or billing_seen_at <= p_at);
  if not found then return null; end if;
  update tenants set billing_state = coalesce(p_state, billing_state), failed_at = case when p_state = 'past_due' then coalesce(failed_at, now()) when ended then coalesce(failed_at, p_at) else failed_at end,
    billing_hold = billing_hold or ended, plan_id = case when ended then coalesce(pending_plan_id, plan_id) else plan_id end, pending_plan_id = case when ended then null else pending_plan_id end,
    period_start = coalesce(p_start, period_start), period_end = coalesce(p_end, period_end), billing_seen_at = p_at where tenants.id = p_tenant returning failed_at into f;
  if not ended then return null; end if;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'subscription_ended', '{"by":"stripe"}'); return f + interval '30 days'; end $$;
-- Money lifts the hold and a pause for not paying. It sets the state only when no newer subscription event said otherwise.
create or replace function billing_paid(p_tenant uuid, p_at timestamptz, p_cents int) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if p_cents <= 0 then return false; end if;
  update tenants set billing_state = case when billing_seen_at > p_at then billing_state else 'active' end, failed_at = null, billing_hold = false,
    suspended_at = case when billing_suspended then null else suspended_at end, billing_suspended = false, payment_seen_at = p_at
    where tenants.id = p_tenant and billing_state <> 'cancelled' and (payment_seen_at is null or payment_seen_at <= p_at); return found; end $$;
-- A failed last invoice of an ended subscription leaves it cancelled, and the pause keeps the date of the end.
create or replace function billing_failed(p_tenant uuid, p_at timestamptz, p_invoice text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update tenants set billing_state = case when billing_state = 'cancelled' or billing_seen_at > p_at then billing_state else 'past_due' end,
    failed_at = case when billing_state = 'cancelled' then coalesce(failed_at, now()) else now() end, payment_seen_at = p_at
    where tenants.id = p_tenant and (payment_seen_at is null or payment_seen_at <= p_at);
  if not found then return false; end if;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'payment_failed', jsonb_build_object('invoice', p_invoice, 'by', 'stripe')); return true; end $$;
-- A company without a plan is never held: the dispute is only journaled.
create or replace function billing_dispute(p_tenant uuid, p_at timestamptz, p_detail jsonb) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update tenants set billing_hold = billing_hold or plan_id is not null, payment_seen_at = greatest(payment_seen_at, p_at) where tenants.id = p_tenant;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'dispute', p_detail || '{"by":"stripe"}'); end $$;

-- Graduation needs a payment that went through: a trial that just ended is active before its first charge.
create or replace function billing_clock_graduate(p_now timestamptz) returns int language plpgsql security definer set search_path = public, pg_temp as $$ declare n int; begin
  with g as (update tenants t set calls_ceiling = greatest(t.calls_ceiling, 5), spend_ceiling = greatest(t.spend_ceiling, 10), ai_ceiling = greatest(t.ai_ceiling, 10),
      max_calls = case when t.max_calls >= t.calls_ceiling then greatest(t.calls_ceiling, 5) else t.max_calls end, max_spend_per_day = case when t.max_spend_per_day >= t.spend_ceiling then greatest(t.spend_ceiling, 10) else t.max_spend_per_day end,
      ai_max_per_day = case when t.ai_max_per_day >= t.ai_ceiling then greatest(t.ai_max_per_day, 5) else t.ai_max_per_day end, max_people = null, max_numbers = null, new_until = null
    where t.plan_id is not null and t.new_until <= p_now and t.billing_state = 'active' and not t.billing_hold and t.paid_invoice is not null and not exists (select from audit_log a where a.tenant_id = t.id and a.action = 'dispute') returning t.id),
    j as (insert into audit_log (tenant_id, action, detail) select g.id, 'graduated', '{"by":"clock"}' from g)
  select count(*)::int into n from g; return n; end $$;

-- Subscribed companies whose next month is on this plan, and whom to tell about new prices or terms. A plan waiting for the next month counts; an ended subscription does not.
create or replace function desk_plan_tenants(p_by uuid, p_id uuid) returns table (id uuid, subscription text, period_end timestamptz, email text, seat_price text, number_price text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  return query select t.id, t.stripe_subscription, t.period_end, u.email, t.sub_seat_price, t.sub_number_price from tenants t left join users u on u.tenant_id = t.id and u.owner and u.active
    where coalesce(t.pending_plan_id, t.plan_id) = p_id and t.stripe_subscription is not null and t.billing_state <> 'cancelled' order by t.name; end $$;

-- The own company's bill, now with the terms of the month that runs.
drop function billing_mine();
create function billing_mine() returns table (plan jsonb, next_plan jsonb, state text, period_start timestamptz, period_end timestamptz, new_until timestamptz, failed_at timestamptz, customer text, subscription text, live boolean, trial_days int, people int, numbers int, owner_email text, terms jsonb)
language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(p), (select jsonb_build_object('id', x.id, 'name', x.name) from plans x where x.id = n.pending_plan_id), n.billing_state, n.period_start, n.period_end, n.new_until, n.failed_at, n.stripe_customer, n.stripe_subscription,
    n.stripe_subscription is not null and n.billing_state <> 'cancelled',
    -- A trial the operator gave counts; the plan's trial only for a company that never had a subscription.
    case when n.trial_days is not null then n.trial_days when n.had_subscription or n.stripe_subscription is not null then 0 else p.trial_days end,
    (select count(*)::int from users u where u.tenant_id = n.id and u.active), greatest(0, (select count(*)::int from numbers m where m.tenant_id = n.id and m.active) - coalesce(p.numbers_included, 0)),
    (select u.email from users u where u.tenant_id = n.id and u.owner and u.active), coalesce(n.terms, plan_terms(p))
  from tenants n left join plans p on p.id = n.plan_id where n.id = nullif(current_setting('app.tenant_id', true), '')::uuid $$;

revoke all on function billing_subscription, billing_mine from public;
grant execute on function billing_subscription, billing_mine to switchyard_app;
