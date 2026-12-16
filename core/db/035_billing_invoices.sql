-- Every Stripe invoice of a company, kept from the webhook so the platform owner can see money. No grant to the app role: companies cannot read it, and only the functions below touch it.
create table billing_invoices (
  stripe_id text primary key, tenant_id uuid not null references tenants, number text, amount_cents int not null default 0, paid_cents int not null default 0, remaining_cents int not null default 0,
  status text not null check (status in ('draft', 'open', 'paid', 'uncollectible', 'void')), period_start timestamptz, period_end timestamptz, hosted_url text,
  due_at timestamptz, paid_at timestamptz, seen_at timestamptz not null, -- when Stripe made the event applied last: an older event never overwrites a newer one
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create index billing_invoices_tenant on billing_invoices (tenant_id, created_at desc);
revoke all on billing_invoices from public;

-- One row per invoice. A redelivery or an event that arrives late changes nothing: the newest state wins, and at the same moment the later stage of the invoice does.
create function billing_invoice(p_tenant uuid, p_at timestamptz, p_id text, p_number text, p_amount int, p_paid int, p_remaining int, p_status text, p_start timestamptz, p_end timestamptz, p_url text, p_due timestamptz, p_paid_at timestamptz, p_created timestamptz)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare rank constant text[] := array['draft', 'open', 'uncollectible', 'void', 'paid']; begin
  insert into billing_invoices (stripe_id, tenant_id, number, amount_cents, paid_cents, remaining_cents, status, period_start, period_end, hosted_url, due_at, paid_at, seen_at, created_at)
    values (p_id, p_tenant, p_number, p_amount, p_paid, p_remaining, p_status, p_start, p_end, p_url, p_due, p_paid_at, p_at, coalesce(p_created, now()))
  on conflict (stripe_id) do update set number = coalesce(excluded.number, billing_invoices.number), amount_cents = excluded.amount_cents, paid_cents = excluded.paid_cents, remaining_cents = excluded.remaining_cents, status = excluded.status,
    period_start = excluded.period_start, period_end = excluded.period_end, hosted_url = coalesce(excluded.hosted_url, billing_invoices.hosted_url), due_at = excluded.due_at, paid_at = coalesce(excluded.paid_at, billing_invoices.paid_at),
    seen_at = excluded.seen_at, updated_at = now()
    where billing_invoices.tenant_id = excluded.tenant_id and (excluded.seen_at > billing_invoices.seen_at
      or (excluded.seen_at = billing_invoices.seen_at and array_position(rank, excluded.status) >= array_position(rank, billing_invoices.status))); end $$;

-- A charge refunded, in whole: the sum so far, from the first refund's time. Newest event wins.
create table billing_refunds (charge_id text primary key, tenant_id uuid not null references tenants, refunded_cents int not null, refunded_at timestamptz not null, seen_at timestamptz not null);
revoke all on billing_refunds from public;
create function billing_refund(p_tenant uuid, p_at timestamptz, p_charge text, p_cents int) returns void language sql security definer set search_path = public, pg_temp as $$
  insert into billing_refunds (charge_id, tenant_id, refunded_cents, refunded_at, seen_at) values (p_charge, p_tenant, p_cents, p_at, p_at)
  on conflict (charge_id) do update set refunded_cents = excluded.refunded_cents, seen_at = excluded.seen_at where billing_refunds.tenant_id = excluded.tenant_id and excluded.seen_at >= billing_refunds.seen_at $$;

-- The money of the platform: paid by month for the year up to p_to, and for [p_from, p_to) each company's payments, what it owes, the cost of its calls and AI, and the invoices. Cents and dollars as the tables hold them.
create function desk_money(p_by uuid, p_from date, p_to date) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare a timestamptz := p_from::timestamp at time zone 'UTC'; b timestamptz := p_to::timestamp at time zone 'UTC'; r jsonb; begin
  perform desk_check_role(p_by, '{owner,billing}');
  select jsonb_build_object(
    'months', coalesce((select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'cents', paid, 'refundedCents', refunded, 'netCents', paid - refunded) order by m) from (
      select m, sum(paid)::int paid, sum(refunded)::int refunded from (
        select date_trunc('month', i.paid_at at time zone 'UTC') m, i.paid_cents paid, 0 refunded from billing_invoices i where i.status = 'paid' and i.paid_at >= b - interval '12 months' and i.paid_at < b
        union all select date_trunc('month', r.refunded_at at time zone 'UTC'), 0, r.refunded_cents from billing_refunds r where r.refunded_at >= b - interval '12 months' and r.refunded_at < b) y group by m) x), '[]'),
    'companies', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'plan', p.name, 'state', t.billing_state, 'subscribed', t.plan_id is not null and t.stripe_subscription is not null and t.billing_state <> 'cancelled',
      'seats', (select count(*)::int from users u where u.tenant_id = t.id and u.active), 'paidCents', f.paid, 'refundedCents', f.refunded, 'netCents', f.paid - f.refunded, 'owedCents', f.owed,
      'overdueDays', case when t.failed_at is null and f.owed = 0 then 0 else greatest(0, floor(extract(epoch from now() - coalesce(t.failed_at, f.oldest)) / 86400))::int end,
      'carrierCost', c.carrier, 'aiCost', c.ai, 'margin', round((f.paid - f.refunded) / 100.0 - c.carrier - c.ai, 2)) order by t.name)
      from tenants t left join plans p on p.id = t.plan_id
      cross join lateral (select coalesce(sum(i.paid_cents) filter (where i.status = 'paid' and i.paid_at >= a and i.paid_at < b), 0)::int paid, coalesce(sum(i.remaining_cents) filter (where i.status = 'open'), 0)::int owed,
        (select coalesce(sum(r.refunded_cents), 0)::int from billing_refunds r where r.tenant_id = t.id and r.refunded_at >= a and r.refunded_at < b) refunded,
        min(coalesce(i.due_at, i.created_at)) filter (where i.status = 'open') oldest from billing_invoices i where i.tenant_id = t.id) f
      cross join lateral (select coalesce((select sum(k.cost_estimate) from calls k where k.tenant_id = t.id and k.started_at >= a and k.started_at < b), 0) carrier,
        coalesce((select sum(s.cost) from insights s where s.tenant_id = t.id and s.claimed_at >= a and s.claimed_at < b), 0) ai) c), '[]'),
    'invoices', coalesce((select jsonb_agg(jsonb_build_object('id', i.stripe_id, 'company', t.name, 'tenant', t.id, 'number', i.number, 'amountCents', i.amount_cents, 'paidCents', i.paid_cents, 'remainingCents', i.remaining_cents, 'status', i.status,
      'periodStart', i.period_start, 'periodEnd', i.period_end, 'url', i.hosted_url, 'createdAt', i.created_at, 'paidAt', i.paid_at) order by i.created_at desc, i.stripe_id)
      from (select * from billing_invoices where (created_at >= a and created_at < b) or status = 'open' order by created_at desc, stripe_id limit 500) i join tenants t on t.id = i.tenant_id), '[]'))
  into r; return r; end $$;
revoke all on function billing_invoice, billing_refund, desk_money from public;
grant execute on function billing_invoice, billing_refund, desk_money to switchyard_app;
