-- Back to free. The plan goes before Stripe is asked to cancel, so the end of the subscription bills, holds and tells nothing.
-- The subscription stays, so a cancel that failed can be asked again; the plan as it was is returned, to be put back then.
create function desk_plan_off(p_by uuid, p_tenant uuid) returns table (plan_id uuid, pending_plan_id uuid) language plpgsql security definer set search_path = public, pg_temp as $$ declare p uuid; n uuid; begin perform desk_check(p_by);
  select t.plan_id, t.pending_plan_id into p, n from tenants t where t.id = p_tenant for update;
  update tenants t set plan_id = null, pending_plan_id = null where t.id = p_tenant; return query select p, n; end $$;
-- Stripe refused or did not answer: the plan comes back, unless the end of the subscription was handled meanwhile.
create function desk_plan_back(p_by uuid, p_tenant uuid, p_subscription text, p_plan uuid, p_pending uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update tenants t set plan_id = p_plan, pending_plan_id = p_pending where t.id = p_tenant and t.stripe_subscription = p_subscription and t.plan_id is null; end $$;
-- The clearing itself, for the operator and for Stripe's event of a subscription the operator ended. Ceilings the operator set for a company that was not new stay; a pause by the operator stays.
create function billing_drop(p_tenant uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if (select new_until is not null from tenants where tenants.id = p_tenant) then perform billing_lift(p_tenant); end if;
  update tenants set plan_id = null, pending_plan_id = null, had_subscription = had_subscription or stripe_subscription is not null, billing_state = 'none', stripe_subscription = null, sub_seat_price = null, sub_number_price = null, period_start = null, period_end = null, sent_seats = null, sent_numbers = null, trial_days = null, warned_on = null,
    billing_hold = false, suspended_at = case when billing_suspended then null else suspended_at end, billing_suspended = false, failed_at = null, new_until = null, max_people = null, max_numbers = null where tenants.id = p_tenant; end $$;
create or replace function desk_drop_plan(p_by uuid, p_tenant uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  perform billing_drop(p_tenant); perform desk_log(p_by, p_tenant, 'plan_removed', '{}'); end $$;
revoke all on function desk_plan_off, desk_plan_back, billing_drop from public;
grant execute on function desk_plan_off, desk_plan_back, billing_drop to switchyard_app;
