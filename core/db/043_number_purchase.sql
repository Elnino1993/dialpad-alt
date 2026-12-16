-- Buying numbers at the carrier. A number paid for but not added to the company, or an order whose outcome is unknown, goes to the operator's journal with the carrier's
-- own words (the company's log gets a fixed text), so somebody adds the number by hand or checks the carrier.
-- Only these two entries, with no company of their own: the company never reads them.
create function carrier_journal(p_tenant uuid, p_action text, p_detail jsonb) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if p_action not in ('number_purchase_unknown', 'number_paid_not_added') then raise exception 'not a number purchase entry'; end if;
  insert into audit_log (tenant_id, action, detail) values (null, p_action, p_detail || jsonb_build_object('by', 'carrier', 'id', p_tenant, 'company', (select t.name from tenants t where t.id = p_tenant))); end $$;
-- Whether any company on the platform has this number. Yes or no only: never which company.
create function number_taken(p_e164 text) returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select exists (select from numbers where e164 = p_e164) $$;
revoke all on function carrier_journal, number_taken from public;
grant execute on function carrier_journal, number_taken to switchyard_app;

-- As after 040, with 'carrier' among the entries shown.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, coalesce(t.name, a.detail->>'company', 'No company'), a.action, a.detail - 'operator' - 'by' - 'sounds' - 'texts', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' when a.detail->>'by' = 'deletion' then 'Deletion job' when a.detail->>'by' = 'carrier' then 'Number purchase' when a.detail->>'operator' = 'cli' then 'Server command' else 'removed' end)
  from audit_log a left join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock', 'deletion', 'carrier') or a.action = 'signed_up' order by a.id desc limit 500; end $$;
