-- Stripe events. Each is handled once; changes of the subscription's state are applied in the order Stripe made them.
-- The app role has no grant on the billing columns, so the webhook works only through these functions.
alter table tenants add column billing_seen_at timestamptz; -- when Stripe made the last state change applied here
alter table billing_events add column handled_at timestamptz;

-- 'take': handle it now. 'done': handled before. 'busy': another delivery is handling it; one left unfinished for 5 minutes (the process died) is taken again.
create function billing_event_take(p_id text, p_type text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin
  insert into billing_events (id, type) values (p_id, p_type) on conflict do nothing; if found then return 'take'; end if;
  update billing_events set received_at = now() where id = p_id and handled_at is null and received_at < now() - interval '5 minutes'; if found then return 'take'; end if;
  return case when (select handled_at from billing_events where id = p_id) is null then 'busy' else 'done' end; end $$;
create function billing_event_done(p_id text) returns void language sql security definer set search_path = public, pg_temp as $$ update billing_events set handled_at = now() where id = p_id $$;
-- Handling failed: forgotten, so Stripe's next try is taken at once.
create function billing_event_drop(p_id text) returns void language sql security definer set search_path = public, pg_temp as $$ delete from billing_events where id = p_id and handled_at is null $$;

-- The company of a subscription, or of a customer when there is no subscription to go by, with what the bill needs. Notes the company on the event.
create function billing_find(p_event text, p_customer text, p_subscription text) returns table (tenant uuid, name text, has_plan boolean, owner_email text, seat_prices text[], package int, over_milli int, ai_milli int, tax_bp int)
language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid; begin
  if p_subscription is not null then select n.id into t from tenants n where n.stripe_subscription = p_subscription;
  elsif p_customer is not null then select n.id into t from tenants n where n.stripe_customer = p_customer; end if;
  if t is null then return; end if;
  update billing_events set tenant_id = t where billing_events.id = p_event;
  return query select n.id, n.name, n.plan_id is not null, (select u.email from users u where u.tenant_id = n.id and u.owner and u.active limit 1), array_remove(array[n.sub_seat_price, p.stripe_seat_price], null),
    p.minutes_per_seat, round(p.overage_cents_per_min * 1000)::int, round(p.ai_cents_per_min * 1000)::int, round(p.tax_percent * 100)::int
    from tenants n left join plans p on p.id = n.plan_id where n.id = t; end $$;

-- A company the operator put on a plan added its card. 'duplicate': it has a live subscription already, or no plan any more, so the caller cancels and refunds this one.
create function billing_card(p_tenant uuid, p_customer text, p_subscription text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare n tenants; p plans; begin
  select * into n from tenants where tenants.id = p_tenant for update;
  if not found then return 'duplicate'; end if;
  if n.stripe_subscription = p_subscription then return 'same'; end if;
  if n.plan_id is null or (n.stripe_subscription is not null and n.billing_state <> 'cancelled') then return 'duplicate'; end if;
  select * into p from plans where plans.id = n.plan_id;
  update tenants set stripe_customer = p_customer, stripe_subscription = p_subscription, sub_seat_price = p.stripe_seat_price, sub_number_price = p.stripe_number_price,
    billing_state = case when p.trial_days > 0 then 'trial' else 'active' end where tenants.id = p_tenant;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'card_added', jsonb_build_object('plan', p.name, 'subscription', p_subscription, 'by', 'stripe')); return 'set'; end $$;

-- Each returns false when Stripe made the change before the last one applied: then it is out of date.
-- Overdue starts the clock of the hold and the pause, as a failed payment does.
create function billing_subscription(p_tenant uuid, p_at timestamptz, p_state text, p_start timestamptz, p_end timestamptz) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update tenants set billing_state = coalesce(p_state, billing_state), failed_at = case when p_state = 'past_due' then coalesce(failed_at, now()) else failed_at end, period_start = coalesce(p_start, period_start), period_end = coalesce(p_end, period_end), billing_seen_at = p_at
    where tenants.id = p_tenant and (billing_seen_at is null or billing_seen_at <= p_at); return found; end $$;
-- Only money lifts anything: a zero invoice (a trial, a credit) changes nothing. A final invoice after cancelling leaves it cancelled. A pause lifts only when it was for not paying.
create function billing_paid(p_tenant uuid, p_at timestamptz, p_cents int) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if p_cents <= 0 then return false; end if;
  update tenants set billing_state = case when billing_state = 'cancelled' then billing_state else 'active' end, failed_at = null, billing_hold = false,
    suspended_at = case when billing_suspended then null else suspended_at end, billing_suspended = false, billing_seen_at = p_at
    where tenants.id = p_tenant and (billing_seen_at is null or billing_seen_at <= p_at); return found; end $$;
create function billing_failed(p_tenant uuid, p_at timestamptz, p_invoice text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update tenants set billing_state = 'past_due', failed_at = now(), billing_seen_at = p_at where tenants.id = p_tenant and (billing_seen_at is null or billing_seen_at <= p_at);
  if not found then return false; end if;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'payment_failed', jsonb_build_object('invoice', p_invoice, 'by', 'stripe')); return true; end $$;
-- Outgoing calls stop at once; only a later payment or the operator lifts it, so an older payment retried now does not.
create function billing_dispute(p_tenant uuid, p_at timestamptz, p_detail jsonb) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update tenants set billing_hold = true, billing_seen_at = greatest(billing_seen_at, p_at) where tenants.id = p_tenant;
  insert into audit_log (tenant_id, action, detail) values (p_tenant, 'dispute', p_detail || '{"by":"stripe"}'); end $$;
-- A payment that was cancelled and refunded, journaled on the company it duplicates: the sign-up's, or the one its address belongs to.
create function billing_refunded(p_tenant uuid, p_signup uuid, p_detail jsonb) returns void language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid := p_tenant; begin
  if t is null then select coalesce(s.tenant_id, (select u.tenant_id from users u where lower(u.email) = lower(s.email))) into t from signups s where s.id = p_signup; end if;
  insert into audit_log (tenant_id, action, detail) select t, 'payment_refunded', p_detail || '{"by":"stripe"}' where exists (select from tenants where tenants.id = t); end $$;

-- The operator's journal also shows what Stripe changed.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, t.name, a.action, a.detail - 'operator' - 'by', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' else 'removed' end)
  from audit_log a join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe') or a.action = 'signed_up' order by a.id desc limit 500; end $$;

revoke all on function billing_event_take, billing_event_done, billing_event_drop, billing_find, billing_card, billing_subscription, billing_paid, billing_failed, billing_dispute, billing_refunded from public;
grant execute on function billing_event_take, billing_event_done, billing_event_drop, billing_find, billing_card, billing_subscription, billing_paid, billing_failed, billing_dispute, billing_refunded to switchyard_app;
