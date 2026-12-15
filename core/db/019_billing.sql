-- Plans and payment. Plans, billing events and sign-ups are for the operator and the server only: the app role gets no grant on them.
create table plans (
  id uuid primary key default gen_random_uuid(), name text not null, public boolean not null default false,
  seat_cents int not null check (seat_cents >= 0), minutes_per_seat int not null check (minutes_per_seat >= 0), overage_cents_per_min numeric(8,3) not null check (overage_cents_per_min >= 0),
  number_cents int not null check (number_cents >= 0), numbers_included int not null default 0 check (numbers_included >= 0),
  ai_cents_per_min numeric(8,3), sms_cents numeric(8,3), trial_days int not null default 0 check (trial_days >= 0), tax_percent numeric(5,2) not null default 0 check (tax_percent >= 0),
  new_days int not null default 14, new_calls int not null default 2, new_spend numeric(10,2) not null default 5, new_people int not null default 3, new_numbers int not null default 1, -- limits while a company is new
  stripe_product text, stripe_seat_price text, stripe_number_price text, archived_at timestamptz, created_at timestamptz not null default now()
);

-- None of these is in a grant to the app role: a company cannot change its own plan, hold or limits.
alter table tenants
  add column plan_id uuid references plans, add column stripe_customer text unique, add column stripe_subscription text unique,
  add column billing_state text not null default 'none' check (billing_state in ('none','trial','active','past_due','cancelled')),
  add column failed_at timestamptz, add column billing_hold boolean not null default false, add column billing_suspended boolean not null default false,
  add column new_until timestamptz, add column max_people int, add column max_numbers int, add column period_start timestamptz, add column period_end timestamptz,
  add column sub_seat_price text, add column sub_number_price text; -- the Stripe prices the subscription was last moved to; null = the plan's prices when it subscribed

create table billing_events (id text primary key, type text not null, tenant_id uuid, received_at timestamptz not null default now());

create table signups (
  id uuid primary key default gen_random_uuid(), email text not null, company text not null, name text not null, token_hash text not null unique, ip text,
  created_at timestamptz not null default now(), confirmed_at timestamptz, password_hash text, plan_id uuid references plans, tenant_id uuid
);

revoke all on plans, billing_events, signups from switchyard_app;
create function public_plans() returns table (id uuid, name text, seat_cents int, minutes_per_seat int, overage_cents_per_min numeric, number_cents int, numbers_included int, trial_days int) language sql stable security definer set search_path = public, pg_temp as $$
  select id, name, seat_cents, minutes_per_seat, overage_cents_per_min, number_cents, numbers_included, trial_days from plans where public and archived_at is null and stripe_seat_price is not null and stripe_number_price is not null order by seat_cents, name $$;
revoke all on function public_plans from public;
grant execute on function public_plans to switchyard_app;

-- The operator's plans. Saving takes the whole plan; the Stripe ids are stored after Stripe has them.
create function desk_plans(p_by uuid) returns setof plans language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  return query select * from plans order by archived_at nulls first, seat_cents, name; end $$;
create function desk_save_plan(p_by uuid, p_id uuid, p jsonb) returns setof plans language plpgsql security definer set search_path = public, pg_temp as $$ declare r plans := jsonb_populate_record(null::plans, p); begin perform desk_check(p_by);
  if p_id is null then return query insert into plans (name, public, seat_cents, minutes_per_seat, overage_cents_per_min, number_cents, numbers_included, ai_cents_per_min, sms_cents, trial_days, tax_percent, new_days, new_calls, new_spend, new_people, new_numbers)
    values (r.name, r.public, r.seat_cents, r.minutes_per_seat, r.overage_cents_per_min, r.number_cents, r.numbers_included, r.ai_cents_per_min, r.sms_cents, r.trial_days, r.tax_percent, r.new_days, r.new_calls, r.new_spend, r.new_people, r.new_numbers) returning *;
  else return query update plans set name = r.name, public = r.public, seat_cents = r.seat_cents, minutes_per_seat = r.minutes_per_seat, overage_cents_per_min = r.overage_cents_per_min, number_cents = r.number_cents, numbers_included = r.numbers_included, ai_cents_per_min = r.ai_cents_per_min,
    sms_cents = r.sms_cents, trial_days = r.trial_days, tax_percent = r.tax_percent, new_days = r.new_days, new_calls = r.new_calls, new_spend = r.new_spend, new_people = r.new_people, new_numbers = r.new_numbers where plans.id = p_id and archived_at is null returning *; end if; end $$;
create function desk_plan_stripe(p_by uuid, p_id uuid, p_product text, p_seat text, p_number text) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update plans set stripe_product = p_product, stripe_seat_price = p_seat, stripe_number_price = p_number where plans.id = p_id; end $$;
create function desk_archive_plan(p_by uuid, p_id uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update plans set archived_at = coalesce(archived_at, now()) where plans.id = p_id; return found; end $$;
-- Subscribed companies on a plan and whom to tell about a new price.
create function desk_plan_tenants(p_by uuid, p_id uuid) returns table (id uuid, subscription text, period_end timestamptz, email text, seat_price text, number_price text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  return query select t.id, t.stripe_subscription, t.period_end, u.email, t.sub_seat_price, t.sub_number_price from tenants t left join users u on u.tenant_id = t.id and u.owner and u.active where t.plan_id = p_id and t.stripe_subscription is not null order by t.name; end $$;
create function desk_tenant_prices(p_by uuid, p_tenant uuid, p_seat text, p_number text) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update tenants set sub_seat_price = p_seat, sub_number_price = p_number where tenants.id = p_tenant; end $$;
revoke all on function desk_plans, desk_save_plan, desk_plan_stripe, desk_archive_plan, desk_plan_tenants, desk_tenant_prices from public;
grant execute on function desk_plans, desk_save_plan, desk_plan_stripe, desk_archive_plan, desk_plan_tenants, desk_tenant_prices to switchyard_app;
