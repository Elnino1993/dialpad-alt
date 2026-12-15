-- Back to free, first step: the plan goes before Stripe is asked to cancel, so the end of the subscription bills, holds and tells nothing.
-- The subscription stays, so a cancel that failed can be asked again.
create function desk_plan_off(p_by uuid, p_tenant uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update tenants set plan_id = null, pending_plan_id = null where tenants.id = p_tenant; end $$;
revoke all on function desk_plan_off from public;
grant execute on function desk_plan_off to switchyard_app;
