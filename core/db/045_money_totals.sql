-- The period's paid and refunded totals, read from the invoices and refunds themselves like the months are, so a deleted company's money still counts.
create or replace function pg_temp.patch(f regprocedure, old text, new text) returns void language plpgsql as $$ declare d text := pg_get_functiondef(f); begin
  if position(old in d) = 0 then raise exception '% has changed: %', f, old; end if; execute replace(d, old, new); end $$;
select pg_temp.patch('desk_money(uuid,date,date)', $x$'months', coalesce((select jsonb_agg(jsonb_build_object('month',$x$,
  $x$'paidCents', (select coalesce(sum(i.paid_cents), 0)::int from billing_invoices i where i.status = 'paid' and i.paid_at >= a and i.paid_at < b),
    'refundedCents', (select coalesce(sum(r.refunded_cents), 0)::int from billing_refunds r where r.refunded_at >= a and r.refunded_at < b),
    'months', coalesce((select jsonb_agg(jsonb_build_object('month',$x$);
drop function pg_temp.patch;
