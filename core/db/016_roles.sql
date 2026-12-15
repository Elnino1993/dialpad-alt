-- The owner of a company, working hours of each person, and the journal of the service operator.
-- One owner per company. The owner is an admin whom other admins cannot remove or demote; only the owner hands the company over.
alter table users add column owner boolean not null default false, add constraint owner_is_admin check (not owner or role = 'admin'),
  -- Outside these hours department calls skip the person, as if they were off shift. Empty: no schedule.
  add column shift_hours jsonb;
create unique index one_owner on users (tenant_id) where owner;
grant update (shift_hours) on users to switchyard_app;
-- Companies that exist already: their first admin owns them.
update users u set owner = true where u.id = (select x.id from users x where x.tenant_id = u.tenant_id and x.role = 'admin' and x.active order by x.id limit 1) and not exists (select from users o where o.tenant_id = u.tenant_id and o.owner);

-- Handing over runs as one step, so a company is never without an owner, nor with two.
create function owner_hand_over(p_from uuid, p_to uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; begin
  if not exists (select from users where id = p_from and tenant_id = t and owner and active) or not exists (select from users where id = p_to and tenant_id = t and active and id <> p_from) then return false; end if;
  update users set owner = false where id = p_from; update users set owner = true, role = 'admin' where id = p_to; return true; end $$;
revoke all on function owner_hand_over from public;
grant execute on function owner_hand_over to switchyard_app;

create or replace function desk_add_company(p_by uuid, p_name text, p_admin text, p_email text, p_password text, p_invite text, p_expires timestamptz) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$ declare t uuid; d uuid; u uuid; begin perform desk_check(p_by);
  insert into tenants (name) values (p_name) returning tenants.id into t; insert into departments (tenant_id, name) values (t, 'Sales') returning departments.id into d;
  insert into users (tenant_id, email, name, role, password_hash, owner) values (t, p_email, p_admin, 'admin', p_password, true) returning users.id into u; insert into department_members (tenant_id, department_id, user_id) values (t, d, u);
  insert into invites values (p_invite, u, p_expires); perform desk_log(p_by, t, 'company_created', jsonb_build_object('email', p_email)); return t; end $$;
drop function desk_company(uuid, uuid);
create function desk_company(p_by uuid, p_tenant uuid) returns table (admins jsonb, numbers jsonb) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select coalesce((select jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email, 'owner', u.owner) order by u.owner desc, u.name) from users u where u.tenant_id = p_tenant and u.role = 'admin' and u.active), '[]'),
    coalesce((select jsonb_agg(jsonb_build_object('e164', n.e164, 'carrier', n.carrier, 'pool', n.local_pool, 'active', n.active) order by n.e164) from numbers n where n.tenant_id = p_tenant), '[]'); end $$;
-- What operators did, in every company. Their own steps only, not what companies did themselves.
create function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, t.name, a.action, a.detail - 'operator' - 'by', coalesce(u.email, 'removed') from audit_log a join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' = 'service operator' order by a.id desc limit 500; end $$;
revoke all on function desk_company, desk_journal from public;
grant execute on function desk_company, desk_journal to switchyard_app;
