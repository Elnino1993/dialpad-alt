-- Companies without a plan are never charged or limited, so every rule here skips them.
-- The billing clock runs every hour: it holds and pauses companies that do not pay, ends the newcomer limits of paying ones, warns the operator about
-- newcomers that look wrong, and keeps the seats and numbers of each subscription in step. Times come from the caller, so tests can move the clock.
alter table tenants add column sent_seats int, add column sent_numbers int, -- what Stripe was last told
  add column warned_on date; -- the day the operator was last warned about this newcomer

-- Only a company that is overdue now: an old failed_at can remain on a company that pays.
create function billing_clock_hold(p_now timestamptz) returns table (tenant uuid, name text, email text, pause_on timestamptz) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  return query with h as (update tenants n set billing_hold = true where n.plan_id is not null and n.billing_state = 'past_due' and n.failed_at <= p_now - interval '7 days' and not n.billing_hold returning n.id, n.name, n.failed_at),
    j as (insert into audit_log (tenant_id, action, detail) select h.id, 'billing_held', '{"by":"clock"}' from h)
  select h.id, h.name, (select u.email from users u where u.tenant_id = h.id and u.owner and u.active), h.failed_at + interval '30 days' from h; end $$;
-- A pause by the operator is left alone. Everyone but admins is signed out; admins may still sign in to pay.
create function billing_clock_suspend(p_now timestamptz) returns table (tenant uuid, name text, email text) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  return query with s as (update tenants n set billing_suspended = true, suspended_at = p_now, billing_hold = true where n.plan_id is not null and n.billing_state = 'past_due' and n.failed_at <= p_now - interval '30 days' and not n.billing_suspended and n.suspended_at is null returning n.id, n.name),
    d as (delete from sessions x using users u, s where x.user_id = u.id and u.tenant_id = s.id and u.role <> 'admin'),
    j as (insert into audit_log (tenant_id, action, detail) select s.id, 'billing_suspended', '{"by":"clock"}' from s)
  select s.id, s.name, (select u.email from users u where u.tenant_id = s.id and u.owner and u.active) from s; end $$;
-- After the newcomer days, a company that has paid and never disputed a payment gets the usual ceilings. What it chose itself stays unless it was at the newcomer ceiling.
create function billing_clock_graduate(p_now timestamptz) returns int language plpgsql security definer set search_path = public, pg_temp as $$ declare n int; begin
  with g as (update tenants t set calls_ceiling = greatest(t.calls_ceiling, 5), spend_ceiling = greatest(t.spend_ceiling, 10), ai_ceiling = greatest(t.ai_ceiling, 10),
      max_calls = case when t.max_calls >= t.calls_ceiling then greatest(t.calls_ceiling, 5) else t.max_calls end, max_spend_per_day = case when t.max_spend_per_day >= t.spend_ceiling then greatest(t.spend_ceiling, 10) else t.max_spend_per_day end,
      ai_max_per_day = case when t.ai_max_per_day >= t.ai_ceiling then greatest(t.ai_max_per_day, 5) else t.ai_max_per_day end, max_people = null, max_numbers = null, new_until = null
    where t.plan_id is not null and t.new_until <= p_now and t.billing_state = 'active' and not t.billing_hold and not exists (select from audit_log a where a.tenant_id = t.id and a.action = 'dispute') returning t.id),
    j as (insert into audit_log (tenant_id, action, detail) select g.id, 'graduated', '{"by":"clock"}' from g)
  select count(*)::int into n from g; return n; end $$;
-- Newcomers that look wrong, at most once a day each: a run of short outgoing calls, or spending up to the ceiling.
create function billing_clock_suspicious(p_now timestamptz) returns table (tenant uuid, name text, short_calls int, spent numeric) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  return query with c as (select t.id, t.name, k.short, k.spent, t.spend_ceiling from tenants t cross join lateral (select count(*) filter (where c.direction = 'out' and c.started_at > p_now - interval '1 hour' and c.ended_at < c.started_at + interval '10 seconds')::int short,
        coalesce(sum(c.cost_estimate), 0) spent from calls c where c.tenant_id = t.id and c.started_at > p_now - interval '24 hours') k
      where t.plan_id is not null and t.new_until > p_now and (t.warned_on is null or t.warned_on < (p_now at time zone 'UTC')::date)),
    w as (update tenants t set warned_on = (p_now at time zone 'UTC')::date from c where t.id = c.id and (c.short > 30 or (c.spent > 0 and c.spent >= c.spend_ceiling)) returning c.*),
    j as (insert into audit_log (tenant_id, action, detail) select w.id, 'suspicious', jsonb_build_object('shortCalls', w.short, 'spentToday', w.spent, 'by', 'clock') from w)
  select w.id, w.name, w.short, w.spent from w; end $$;
-- Seats are active people; numbers are active ones over what the plan includes. Only those that differ from what Stripe was last told.
create function billing_quantities() returns table (tenant uuid, subscription text, seats int, numbers int) language sql stable security definer set search_path = public, pg_temp as $$
  select q.id, q.stripe_subscription, q.seats, q.numbers from (select t.id, t.stripe_subscription, t.sent_seats, t.sent_numbers, (select count(*)::int from users u where u.tenant_id = t.id and u.active) seats,
    greatest(0, (select count(*)::int from numbers m where m.tenant_id = t.id and m.active) - coalesce(p.numbers_included, 0)) numbers from tenants t left join plans p on p.id = t.plan_id
    where t.plan_id is not null and t.stripe_subscription is not null and t.billing_state <> 'cancelled') q where q.sent_seats is distinct from q.seats or q.sent_numbers is distinct from q.numbers $$;
create function billing_quantities_sent(p_tenant uuid, p_seats int, p_numbers int) returns void language sql security definer set search_path = public, pg_temp as $$
  update tenants set sent_seats = p_seats, sent_numbers = p_numbers where tenants.id = p_tenant $$;

-- A pause for not paying lets the owner and admins in, to pay. Any other pause lets nobody in.
drop function login_lookup(text);
create function login_lookup(p_email text) returns table (user_id uuid, password_hash text, totp boolean, suspended boolean, billing_suspended boolean, admin boolean) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.password_hash, coalesce(t.confirmed, false), n.suspended_at is not null, n.suspended_at is not null and n.billing_suspended, u.role = 'admin'
     from users u join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id where lower(u.email) = lower(p_email) and u.active $$;
drop function session_lookup(text);
create function session_lookup(p_hash text) returns table (user_id uuid, tenant_id uuid, name text, email text, role text, totp boolean, must_enroll boolean, operator boolean, team uuid[], billing_suspended boolean) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.tenant_id, u.name, u.email, u.role, coalesce(t.confirmed, false), (n.require_totp or u.operator) and not coalesce(t.confirmed, false), u.operator,
       case when u.role = 'supervisor' and u.team_only then array(select b.user_id from department_members a join department_members b on b.department_id = a.department_id where a.user_id = u.id union select u.id) end,
       n.suspended_at is not null
     from sessions s join users u on u.id = s.user_id join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id
     where s.token_hash = p_hash and s.expires_at > now() and u.active and (n.suspended_at is null or (n.billing_suspended and u.role = 'admin')) $$;
-- A pause by the operator takes over from a pause for not paying, so a later payment does not lift it and admins are let in no longer.
create or replace function desk_suspend(p_by uuid, p_tenant uuid, p_on boolean) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if exists (select from users where users.id = p_by and users.tenant_id = p_tenant) then return false; end if;
  update tenants set suspended_at = case when p_on then coalesce(suspended_at, now()) end, billing_suspended = billing_suspended and not p_on where tenants.id = p_tenant; if not found then return false; end if;
  perform desk_log(p_by, p_tenant, case when p_on then 'company_paused' else 'company_resumed' end, '{}'); return true; end $$;

-- The operator's journal also shows what the billing clock did.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, t.name, a.action, a.detail - 'operator' - 'by', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' else 'removed' end)
  from audit_log a join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock') or a.action = 'signed_up' order by a.id desc limit 500; end $$;

revoke all on function billing_clock_hold, billing_clock_suspend, billing_clock_graduate, billing_clock_suspicious, billing_quantities, billing_quantities_sent, login_lookup, session_lookup from public;
grant execute on function billing_clock_hold, billing_clock_suspend, billing_clock_graduate, billing_clock_suspicious, billing_quantities, billing_quantities_sent, login_lookup, session_lookup to switchyard_app;
