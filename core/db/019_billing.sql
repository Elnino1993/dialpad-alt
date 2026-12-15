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
  add column new_until timestamptz, add column max_people int, add column max_numbers int, add column period_start timestamptz, add column period_end timestamptz;

create table billing_events (id text primary key, type text not null, tenant_id uuid, received_at timestamptz not null default now());

create table signups (
  id uuid primary key default gen_random_uuid(), email text not null, company text not null, name text not null, token_hash text not null unique, ip text,
  created_at timestamptz not null default now(), confirmed_at timestamptz, password_hash text, plan_id uuid references plans, tenant_id uuid
);

revoke all on plans, billing_events, signups from switchyard_app;
create function public_plans() returns table (id uuid, name text, seat_cents int, minutes_per_seat int, overage_cents_per_min numeric, number_cents int, numbers_included int, trial_days int) language sql stable security definer set search_path = public, pg_temp as $$
  select id, name, seat_cents, minutes_per_seat, overage_cents_per_min, number_cents, numbers_included, trial_days from plans where public and archived_at is null order by seat_cents, name $$;
revoke all on function public_plans from public;
grant execute on function public_plans to switchyard_app;
