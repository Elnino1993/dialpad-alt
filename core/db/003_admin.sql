-- Company administration. Ceilings and the right to add numbers belong to the operator of the system (cli.ts), not to a company's own admin.
alter table tenants add column calls_ceiling int not null default 5 check (calls_ceiling between 1 and 500), add column spend_ceiling numeric(10,2) not null default 10 check (spend_ceiling >= 0), add column can_add_numbers boolean not null default false;
update tenants set calls_ceiling = greatest(calls_ceiling, max_calls), spend_ceiling = greatest(spend_ceiling, max_spend_per_day);
alter table tenants add constraint within_calls_ceiling check (max_calls <= calls_ceiling), add constraint within_spend_ceiling check (max_spend_per_day <= spend_ceiling);

create table invites (token_hash text primary key, user_id uuid not null unique references users on delete cascade, expires_at timestamptz not null);

grant insert (tenant_id, email, name, role, password_hash), update (email, name, role, active) on users to switchyard_app;
grant insert (tenant_id, name, ring_seconds), update (name, ring_seconds), delete on departments to switchyard_app;
grant insert, delete on department_members to switchyard_app;
grant insert (e164, tenant_id, carrier, department_id, local_pool), update (department_id, local_pool, active) on numbers to switchyard_app;
grant update (max_calls, max_calls_per_minute, max_spend_per_day, calling_enabled) on tenants to switchyard_app;

-- These touch secrets, so the service can use them only through narrow functions. The first two work only inside the caller's own company.
create function invite_create(p_hash text, p_user uuid, p_expires timestamptz) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if not exists (select from users where id = p_user and active and tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) then return false; end if;
  insert into invites values (p_hash, p_user, p_expires) on conflict (user_id) do update set token_hash = excluded.token_hash, expires_at = excluded.expires_at;
  return true; end $$;
create function sign_out_user(p_user uuid) returns void language sql security definer set search_path = public, pg_temp as $$
  delete from sessions s using users u where u.id = s.user_id and s.user_id = p_user and u.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid $$;
create function invite_lookup(p_hash text) returns table (email text, name text) language sql security definer set search_path = public, pg_temp as $$
  select u.email, u.name from invites i join users u on u.id = i.user_id where i.token_hash = p_hash and i.expires_at > now() and u.active $$;
-- One use only. Signs the person out everywhere, because the same link is used to reset a lost password.
create function invite_use(p_hash text, p_password text) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$ declare u uuid; begin
  delete from invites where token_hash = p_hash and expires_at > now() returning user_id into u;
  if u is null then return null; end if;
  update users set password_hash = p_password where id = u and active; if not found then return null; end if;
  delete from sessions where user_id = u; return u; end $$;
revoke all on function invite_create, sign_out_user, invite_lookup, invite_use from public;
grant execute on function invite_create, sign_out_user, invite_lookup, invite_use to switchyard_app;
