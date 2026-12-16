-- Staff of the service, each with a role: owner (everything), support (companies, journal, server, SIP capture; no money) and billing (plans, money, trials; no SIP capture, no pause).
-- `operator` stays, computed from the role, so whatever read it before reads the same and nobody can set one without the other.
alter table users add column operator_role text check (operator_role in ('owner', 'support', 'billing'));
update users set operator_role = 'owner' where operator;
alter table users drop column operator;
alter table users add column operator boolean not null generated always as (operator_role is not null) stored;

create function desk_check_role(p_by uuid, p_roles text[]) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check(p_by);
  if not exists (select from users where id = p_by and operator_role = any(p_roles)) then raise exception 'not for this operator role' using errcode = '42501'; end if; end $$;

-- A lower role never acts against a higher one: only an owner pauses a company where staff work, or makes a password link for a staff member.
create function desk_check_reach(p_by uuid, p_tenant uuid, p_user uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if exists (select from users where id = p_by and operator_role = 'owner') then return; end if;
  if exists (select from users where active and operator_role is not null and (tenant_id = p_tenant or id = p_user)) then raise exception 'only an owner of the service may do this to staff' using errcode = '42501'; end if; end $$;

-- The desk functions keep their bodies; only the check at their start names the roles. Reading companies and the journal stays open to every role.
do $$ declare f record; d text; n int := 0; begin
  for f in select p.oid, p.proname, case when p.proname like 'sip\_%' or p.proname in ('desk_add_company', 'desk_limits', 'desk_suspend', 'desk_number', 'desk_drop_number', 'desk_invite') then 'owner,support' else 'owner,billing' end roles
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
    where p.proname in ('desk_add_company', 'desk_limits', 'desk_suspend', 'desk_number', 'desk_drop_number', 'desk_invite', 'sip_capture_start', 'sip_capture_stop', 'sip_capture_list', 'sip_calls', 'sip_text',
      'desk_plans', 'desk_save_plan', 'desk_plan_stripe', 'desk_archive_plan', 'desk_plan_tenants', 'desk_tenant_prices', 'desk_billing', 'desk_set_plan', 'desk_drop_plan', 'desk_plan_off', 'desk_plan_back', 'desk_trial', 'desk_graduate', 'desk_request_take', 'desk_request_done', 'desk_request_drop') loop
    d := pg_get_functiondef(f.oid);
    if position('perform desk_check(p_by);' in d) = 0 then raise exception '% does not check the operator', f.proname; end if;
    execute replace(d, 'perform desk_check(p_by);', format('perform desk_check_role(p_by, %L);', '{' || f.roles || '}') || case f.proname when 'desk_suspend' then ' perform desk_check_reach(p_by, p_tenant, null);' when 'desk_invite' then ' perform desk_check_reach(p_by, null, p_user);' else '' end);
    n := n + 1;
  end loop;
  if n <> 27 then raise exception 'expected 27 desk functions to restrict, found %', n; end if; end $$;

-- Support sees plans and the state of payment, not money: the cost figures are empty for it.
drop function desk_companies(uuid);
create function desk_companies(p_by uuid) returns table (id uuid, name text, created_at timestamptz, suspended_at timestamptz, people int, numbers int, calls_ceiling int, spend_ceiling float, ai_ceiling float, can_add_numbers boolean, live int, calls int, minutes int, spent float, spent_today float, ai float, last_call timestamptz,
  plan_id uuid, plan text, billing_state text, failed_at timestamptz, new_until timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$ declare m boolean; begin perform desk_check(p_by);
  m := exists (select from users u where u.id = p_by and u.operator_role in ('owner', 'billing')); return query
  select t.id, t.name, t.created_at, t.suspended_at, (select count(*)::int from users u where u.tenant_id = t.id and u.active), (select count(*)::int from numbers n where n.tenant_id = t.id and n.active), t.calls_ceiling, t.spend_ceiling::float, t.ai_ceiling::float, t.can_add_numbers,
    c.live, c.calls, c.minutes, case when m then c.spent end, case when m then c.today end, case when m then (select coalesce(sum(i.cost), 0)::float from insights i where i.tenant_id = t.id and i.claimed_at > now() - interval '30 days') end, c.last,
    t.plan_id, p.name, t.billing_state, t.failed_at, t.new_until
  from tenants t left join plans p on p.id = t.plan_id cross join lateral (select count(*) filter (where k.ended_at is null)::int live, count(*)::int calls, coalesce(sum(least(240, ceil(extract(epoch from k.ended_at - case k.direction when 'in' then k.started_at else k.answered_at end) / 60))), 0)::int minutes,
    coalesce(sum(k.cost_estimate), 0)::float spent, coalesce(sum(k.cost_estimate) filter (where k.started_at > now() - interval '24 hours'), 0)::float today, max(k.started_at) last from calls k where k.tenant_id = t.id and k.started_at > now() - interval '30 days') c order by t.name; end $$;
revoke all on function desk_companies, desk_check_reach from public;
grant execute on function desk_companies to switchyard_app;

-- The session tells the app the role, so it shows each person only their part of the desk.
drop function session_lookup(text);
create function session_lookup(p_hash text) returns table (user_id uuid, tenant_id uuid, name text, email text, role text, totp boolean, must_enroll boolean, operator boolean, team uuid[], billing_suspended boolean, operator_role text) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.tenant_id, u.name, u.email, u.role, coalesce(t.confirmed, false), (n.require_totp or u.operator) and not coalesce(t.confirmed, false), u.operator,
       case when u.role = 'supervisor' and u.team_only then array(select b.user_id from department_members a join department_members b on b.department_id = a.department_id where a.user_id = u.id union select u.id) end,
       n.suspended_at is not null, u.operator_role
     from sessions s join users u on u.id = s.user_id join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id
     where s.token_hash = p_hash and s.expires_at > now() and u.active and (n.suspended_at is null or (n.billing_suspended and u.role = 'admin')) $$;

-- Staff, managed by an owner. A person joins by the email of an existing account and sets up the second step before the desk opens.
create function desk_staff(p_by uuid) returns table (id uuid, name text, email text, company text, role text, totp boolean) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner}'); return query
  select u.id, u.name, u.email, t.name, u.operator_role, coalesce(x.confirmed, false) from users u join tenants t on t.id = u.tenant_id left join user_totp x on x.user_id = u.id
  where u.operator_role is not null and u.active order by u.operator_role, lower(u.email); end $$;
-- 'missing': no active person with that email; 'staff': already staff.
create function desk_staff_add(p_by uuid, p_email text, p_role text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare u users; begin
  perform desk_check_role(p_by, '{owner}'); perform pg_advisory_xact_lock(hashtext('operator_staff'));
  select * into u from users where lower(email) = lower(p_email) and active for update; if not found then return 'missing'; end if;
  if u.operator_role is not null then return 'staff'; end if;
  update users set operator_role = p_role where users.id = u.id; delete from sessions where user_id = u.id;
  perform desk_log(p_by, null, 'staff_added', jsonb_build_object('email', u.email, 'role', p_role)); return 'ok'; end $$;
-- A null role removes. 'self': nobody removes themselves; 'last': the last owner stays an owner.
create function desk_staff_role(p_by uuid, p_user uuid, p_role text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare u users; begin
  perform desk_check_role(p_by, '{owner}'); perform pg_advisory_xact_lock(hashtext('operator_staff'));
  if p_role is null and p_user = p_by then return 'self'; end if;
  select * into u from users where users.id = p_user and operator_role is not null for update; if not found then return 'missing'; end if;
  if u.operator_role is not distinct from p_role then return 'ok'; end if;
  if u.operator_role = 'owner' and (select count(*) from users where operator_role = 'owner' and active) <= 1 then return 'last'; end if;
  update users set operator_role = p_role where users.id = p_user; if p_role is null then delete from sessions where user_id = p_user; end if;
  perform desk_log(p_by, null, case when p_role is null then 'staff_removed' else 'staff_role_changed' end, jsonb_build_object('email', u.email, 'role', p_role, 'was', u.operator_role)); return 'ok'; end $$;
revoke all on function desk_check_role, session_lookup, desk_staff, desk_staff_add, desk_staff_role from public;
grant execute on function session_lookup, desk_staff, desk_staff_add, desk_staff_role to switchyard_app;
-- Staff changed with the server command (cli.ts operator) show as such.
create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, coalesce(t.name, 'No company'), a.action, a.detail - 'operator' - 'by', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' when a.detail->>'operator' = 'cli' then 'Server command' else 'removed' end)
  from audit_log a left join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock') or a.action = 'signed_up' order by a.id desc limit 500; end $$;
