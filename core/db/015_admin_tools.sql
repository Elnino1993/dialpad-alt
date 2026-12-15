-- Rules for calling customers, the pause after a call, supervisors of their own departments only, and the desk of whoever runs this service.
alter table tenants add column call_from int not null default 8 check (call_from between 8 and 20), add column call_to int not null default 21 check (call_to between 9 and 21), add constraint call_hours check (call_from < call_to), -- may be stricter than the federal 8 to 21, never wider
  add column max_attempts int check (max_attempts between 1 and 20), add column wrap_seconds int not null default 180 check (wrap_seconds between 0 and 600),
  -- A paused company cannot sign in or place calls. Its callers still get voicemail, and nothing is deleted.
  add column suspended_at timestamptz;
grant update (call_from, call_to, max_attempts, wrap_seconds) on tenants to switchyard_app;
alter table users add column team_only boolean not null default false, -- a supervisor who sees only people of their own departments
  add column operator boolean not null default false;                  -- runs the service; set only with cli.ts
grant update (team_only) on users to switchyard_app;
create index calls_by_customer on calls (tenant_id, customer, started_at desc);

drop function session_lookup(text);
create function session_lookup(p_hash text) returns table (user_id uuid, tenant_id uuid, name text, email text, role text, totp boolean, must_enroll boolean, operator boolean, team uuid[]) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.tenant_id, u.name, u.email, u.role, coalesce(t.confirmed, false), (n.require_totp or u.operator) and not coalesce(t.confirmed, false), u.operator,
       case when u.role = 'supervisor' and u.team_only then array(select b.user_id from department_members a join department_members b on b.department_id = a.department_id where a.user_id = u.id union select u.id) end
     from sessions s join users u on u.id = s.user_id join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id where s.token_hash = p_hash and s.expires_at > now() and u.active and n.suspended_at is null $$;
drop function login_lookup(text);
create function login_lookup(p_email text) returns table (user_id uuid, password_hash text, totp boolean, suspended boolean) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.password_hash, coalesce(t.confirmed, false), n.suspended_at is not null from users u join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id where lower(u.email) = lower(p_email) and u.active $$;
create or replace function api_key_lookup(p_hash text) returns table (id uuid, tenant_id uuid, can_write boolean) language sql security definer set search_path = public, pg_temp as $$
  update api_keys k set used_at = now() from tenants n where n.id = k.tenant_id and n.suspended_at is null and k.hash = p_hash returning k.id, k.tenant_id, k.can_write $$;
create or replace function board_lookup(p_hash text) returns table (tenant_id uuid, department_id uuid) language sql security definer set search_path = public, pg_temp as
  $$ update boards b set seen_at = now() from tenants n where n.id = b.tenant_id and n.suspended_at is null and b.token_hash = p_hash returning b.tenant_id, b.department_id $$;

-- Every function of the desk checks again who is asking. They return figures and settings of companies, never their customers, calls or recordings.
create function desk_check(p_by uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if not exists (select from users u join user_totp t on t.user_id = u.id and t.confirmed where u.id = p_by and u.operator and u.active) then raise exception 'not an operator' using errcode = '42501'; end if; end $$;
create function desk_log(p_by uuid, p_tenant uuid, p_action text, p_detail jsonb) returns void language sql security definer set search_path = public, pg_temp as
  $$ insert into audit_log (tenant_id, action, detail) values (p_tenant, p_action, p_detail || jsonb_build_object('by', 'service operator', 'operator', p_by)) $$;
create function desk_companies(p_by uuid) returns table (id uuid, name text, created_at timestamptz, suspended_at timestamptz, people int, numbers int, calls_ceiling int, spend_ceiling float, ai_ceiling float, can_add_numbers boolean, live int, calls int, minutes int, spent float, spent_today float, ai float, last_call timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select t.id, t.name, t.created_at, t.suspended_at, (select count(*)::int from users u where u.tenant_id = t.id and u.active), (select count(*)::int from numbers n where n.tenant_id = t.id and n.active), t.calls_ceiling, t.spend_ceiling::float, t.ai_ceiling::float, t.can_add_numbers,
    c.live, c.calls, c.minutes, c.spent, c.today, (select coalesce(sum(i.cost), 0)::float from insights i where i.tenant_id = t.id and i.claimed_at > now() - interval '30 days'), c.last
  from tenants t cross join lateral (select count(*) filter (where k.ended_at is null)::int live, count(*)::int calls, coalesce(sum(least(240, ceil(extract(epoch from k.ended_at - case k.direction when 'in' then k.started_at else k.answered_at end) / 60))), 0)::int minutes,
    coalesce(sum(k.cost_estimate), 0)::float spent, coalesce(sum(k.cost_estimate) filter (where k.started_at > now() - interval '24 hours'), 0)::float today, max(k.started_at) last from calls k where k.tenant_id = t.id and k.started_at > now() - interval '30 days') c order by t.name; end $$;
create function desk_company(p_by uuid, p_tenant uuid) returns table (admins jsonb, numbers jsonb) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select coalesce((select jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email) order by u.name) from users u where u.tenant_id = p_tenant and u.role = 'admin' and u.active), '[]'),
    coalesce((select jsonb_agg(jsonb_build_object('e164', n.e164, 'carrier', n.carrier, 'pool', n.local_pool, 'active', n.active) order by n.e164) from numbers n where n.tenant_id = p_tenant), '[]'); end $$;
create function desk_add_company(p_by uuid, p_name text, p_admin text, p_email text, p_password text, p_invite text, p_expires timestamptz) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid; d uuid; u uuid; begin perform desk_check(p_by);
  insert into tenants (name) values (p_name) returning tenants.id into t; insert into departments (tenant_id, name) values (t, 'Sales') returning departments.id into d;
  insert into users (tenant_id, email, name, role, password_hash) values (t, p_email, p_admin, 'admin', p_password) returning users.id into u; insert into department_members (tenant_id, department_id, user_id) values (t, d, u);
  insert into invites values (p_invite, u, p_expires); perform desk_log(p_by, t, 'company_created', jsonb_build_object('email', p_email)); return t; end $$;
-- Lowering a ceiling also lowers what the company has chosen for itself.
create function desk_limits(p_by uuid, p_tenant uuid, p_calls int, p_spend numeric, p_ai numeric, p_own_numbers boolean) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update tenants set calls_ceiling = p_calls, max_calls = least(max_calls, p_calls), spend_ceiling = p_spend, max_spend_per_day = least(max_spend_per_day, p_spend), ai_ceiling = p_ai, ai_max_per_day = least(ai_max_per_day, p_ai), can_add_numbers = p_own_numbers where tenants.id = p_tenant;
  if not found then return false; end if; perform desk_log(p_by, p_tenant, 'limits_changed', jsonb_build_object('maxCalls', p_calls, 'maxSpend', p_spend, 'maxPerDay', p_ai)); return true; end $$;
create function desk_suspend(p_by uuid, p_tenant uuid, p_on boolean) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if exists (select from users where users.id = p_by and users.tenant_id = p_tenant) then return false; end if;
  update tenants set suspended_at = case when p_on then coalesce(suspended_at, now()) end where tenants.id = p_tenant; if not found then return false; end if;
  perform desk_log(p_by, p_tenant, case when p_on then 'company_paused' else 'company_resumed' end, '{}'); return true; end $$;
create function desk_number(p_by uuid, p_tenant uuid, p_e164 text, p_carrier text, p_pool boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  insert into numbers (e164, tenant_id, carrier, local_pool, department_id) values (p_e164, p_tenant, p_carrier, p_pool, (select d.id from departments d where d.tenant_id = p_tenant order by d.name limit 1)); perform desk_log(p_by, p_tenant, 'number_added', jsonb_build_object('number', p_e164, 'carrier', p_carrier)); end $$;
create function desk_drop_number(p_by uuid, p_tenant uuid, p_e164 text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  delete from numbers where e164 = p_e164 and numbers.tenant_id = p_tenant; if not found then return false; end if; perform desk_log(p_by, p_tenant, 'number_removed', jsonb_build_object('number', p_e164)); return true; end $$;
-- For an admin whose first link ran out. The second sign-in step stays in force.
create function desk_invite(p_by uuid, p_tenant uuid, p_user uuid, p_invite text, p_expires timestamptz) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  if not exists (select from users where users.id = p_user and users.tenant_id = p_tenant and role = 'admin' and active) then return false; end if;
  insert into invites values (p_invite, p_user, p_expires) on conflict (user_id) do update set token_hash = excluded.token_hash, expires_at = excluded.expires_at; perform desk_log(p_by, p_tenant, 'password_link_created', jsonb_build_object('id', p_user)); return true; end $$;
revoke all on function session_lookup, login_lookup, desk_check, desk_log, desk_companies, desk_company, desk_add_company, desk_limits, desk_suspend, desk_number, desk_drop_number, desk_invite from public;
grant execute on function session_lookup, login_lookup, desk_companies, desk_company, desk_add_company, desk_limits, desk_suspend, desk_number, desk_drop_number, desk_invite to switchyard_app;
