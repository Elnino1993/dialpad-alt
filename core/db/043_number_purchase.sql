-- Buying numbers at the carrier. A number paid for but not added to the company, or an order whose outcome is unknown, is written to the company's log with by = 'carrier',
-- and the operator's journal shows those entries, so somebody adds the number by hand or checks the carrier.
-- As after 040, with 'carrier' among the entries shown.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, coalesce(t.name, a.detail->>'company', 'No company'), a.action, a.detail - 'operator' - 'by' - 'sounds' - 'texts', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' when a.detail->>'by' = 'deletion' then 'Deletion job' when a.detail->>'by' = 'carrier' then 'Number purchase' when a.detail->>'operator' = 'cli' then 'Server command' else 'removed' end)
  from audit_log a left join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock', 'deletion', 'carrier') or a.action = 'signed_up' order by a.id desc limit 500; end $$;
