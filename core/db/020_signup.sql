-- Companies that sign up on their own. A link in the mail works for 24 hours; nothing is created before Checkout succeeds.
-- False when the address already belongs to somebody, or was mailed in the last 10 minutes or 5 times in a day: the caller answers the same either way.
create function signup_start(p_email text, p_company text, p_name text, p_token_hash text, p_ip text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if exists (select from users where lower(email) = lower(p_email)) then return false; end if;
  perform pg_advisory_xact_lock(hashtext('signup:' || lower(p_email)));
  if exists (select from signups where email = lower(p_email) and created_at > now() - interval '10 minutes')
    or (select count(*) from signups where email = lower(p_email) and created_at > now() - interval '24 hours') >= 5 then return false; end if;
  insert into signups (email, company, name, token_hash, ip) values (lower(p_email), p_company, p_name, p_token_hash, p_ip); return true; end $$;
-- A link counts until its company exists.
create function signup_lookup(p_hash text) returns table (id uuid, email text, expired boolean, confirmed boolean) language sql stable security definer set search_path = public, pg_temp as
  $$ select id, email, created_at < now() - interval '24 hours', confirmed_at is not null from signups where token_hash = p_hash and tenant_id is null $$;
create function signup_confirm(p_hash text, p_password text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update signups set confirmed_at = now(), password_hash = p_password where token_hash = p_hash and tenant_id is null and created_at >= now() - interval '24 hours'; return found; end $$;
-- The plan must be for sale. Returns the plan as Checkout needs it; the company gets the plan its Checkout session names, not the last one chosen here.
create function signup_choose(p_hash text, p_plan uuid) returns table (id uuid, email text, plan jsonb) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  return query update signups s set plan_id = p.id from plans p where s.token_hash = p_hash and s.tenant_id is null and s.confirmed_at is not null and s.created_at >= now() - interval '24 hours'
    and p.id = p_plan and p.public and p.archived_at is null and p.stripe_seat_price is not null and p.stripe_number_price is not null returning s.id, s.email, to_jsonb(p); end $$;

-- After Checkout, with the plan the session was paid for. 'same' for a repeated event. 'duplicate' when the sign-up already has a company from another payment,
-- or its address now belongs to somebody: no company is made, and the caller cancels and refunds that payment.
create function signup_company(p_signup uuid, p_plan uuid, p_customer text, p_subscription text) returns table (tenant uuid, outcome text) language plpgsql security definer set search_path = public, pg_temp as $$ declare s signups; p plans; t uuid; d uuid; u uuid; begin
  select * into s from signups where signups.id = p_signup for update;
  if not found or s.password_hash is null then raise exception 'sign-up % is not ready', p_signup; end if;
  if s.tenant_id is not null then
    if exists (select from tenants where tenants.id = s.tenant_id and stripe_subscription = p_subscription) then return query select s.tenant_id, 'same'; else return query select null::uuid, 'duplicate'; end if; return; end if;
  perform pg_advisory_xact_lock(hashtext('signup:' || lower(s.email)));
  if exists (select from users where lower(email) = lower(s.email)) then return query select null::uuid, 'duplicate'; return; end if;
  select * into p from plans where plans.id = p_plan; if not found then raise exception 'plan % not found', p_plan; end if;
  insert into tenants (name, plan_id, stripe_customer, stripe_subscription, sub_seat_price, sub_number_price, billing_state, new_until, calls_ceiling, max_calls, spend_ceiling, max_spend_per_day, ai_ceiling, ai_max_per_day, max_people, max_numbers)
    values (s.company, p.id, p_customer, p_subscription, p.stripe_seat_price, p.stripe_number_price, case when p.trial_days > 0 then 'trial' else 'active' end, now() + make_interval(days => p.new_days),
      p.new_calls, p.new_calls, p.new_spend, p.new_spend, 0, 0, p.new_people, p.new_numbers) returning tenants.id into t;
  insert into departments (tenant_id, name) values (t, 'Sales') returning departments.id into d;
  insert into users (tenant_id, email, name, role, password_hash, owner) values (t, s.email, s.name, 'admin', s.password_hash, true) returning users.id into u; insert into department_members (tenant_id, department_id, user_id) values (t, d, u);
  update signups set tenant_id = t, plan_id = p.id where signups.id = p_signup;
  insert into audit_log (tenant_id, action, detail) values (t, 'signed_up', jsonb_build_object('email', s.email, 'plan', p.name)); return query select t, 'created'; end $$;

-- The operator's journal also shows companies that signed up on their own.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, t.name, a.action, a.detail - 'operator' - 'by', coalesce(u.email, case a.action when 'signed_up' then 'self sign-up' else 'removed' end) from audit_log a join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' = 'service operator' or a.action = 'signed_up' order by a.id desc limit 500; end $$;

revoke all on function signup_start, signup_lookup, signup_confirm, signup_choose, signup_company from public;
grant execute on function signup_start, signup_lookup, signup_confirm, signup_choose, signup_company to switchyard_app;
