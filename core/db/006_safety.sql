-- Second sign-in step and how long recordings are kept.
alter table tenants add column require_totp boolean not null default false, add column keep_recordings_days int not null default 365 check (keep_recordings_days between 30 and 3650);
grant update (require_totp, keep_recordings_days) on tenants to switchyard_app;
grant delete on recordings to switchyard_app;

-- The secret is encrypted by the service; recovery codes are stored as hashes. The table itself is not readable by the service role.
create table user_totp (user_id uuid primary key references users on delete cascade, secret text not null, confirmed boolean not null default false, last_step bigint not null default 0, recovery text[] not null default '{}');

create function totp_get(p_user uuid) returns table (secret text, confirmed boolean, recovery_left int) language sql security definer set search_path = public, pg_temp as $$ select secret, confirmed, cardinality(recovery) from user_totp where user_id = p_user $$;
-- Starting over is possible only until the first code was confirmed.
create function totp_begin(p_user uuid, p_secret text) returns boolean language sql security definer set search_path = public, pg_temp as $$
  insert into user_totp (user_id, secret) values (p_user, p_secret) on conflict (user_id) do update set secret = excluded.secret, last_step = 0 where not user_totp.confirmed returning true $$;
create function totp_confirm(p_user uuid, p_step bigint, p_recovery text[]) returns boolean language sql security definer set search_path = public, pg_temp as $$
  update user_totp set confirmed = true, last_step = p_step, recovery = p_recovery where user_id = p_user and not confirmed returning true $$;
-- Each code works once, even if someone saw it being typed.
create function totp_spend(p_user uuid, p_step bigint) returns boolean language sql security definer set search_path = public, pg_temp as $$
  update user_totp set last_step = p_step where user_id = p_user and confirmed and last_step < p_step returning true $$;
create function recovery_spend(p_user uuid, p_hash text) returns boolean language sql security definer set search_path = public, pg_temp as $$
  update user_totp set recovery = array_remove(recovery, p_hash) where user_id = p_user and confirmed and p_hash = any(recovery) returning true $$;
create function totp_clear(p_user uuid) returns boolean language sql security definer set search_path = public, pg_temp as $$
  delete from user_totp t using users u where u.id = t.user_id and t.user_id = p_user and u.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid returning true $$;

drop function login_lookup(text);
create function login_lookup(p_email text) returns table (user_id uuid, password_hash text, totp boolean) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.password_hash, coalesce(t.confirmed, false) from users u left join user_totp t on t.user_id = u.id where lower(u.email) = lower(p_email) and u.active $$;
drop function session_lookup(text);
create function session_lookup(p_hash text) returns table (user_id uuid, tenant_id uuid, name text, email text, role text, totp boolean, must_enroll boolean) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.tenant_id, u.name, u.email, u.role, coalesce(t.confirmed, false), n.require_totp and not coalesce(t.confirmed, false)
     from sessions s join users u on u.id = s.user_id join tenants n on n.id = u.tenant_id left join user_totp t on t.user_id = u.id where s.token_hash = p_hash and s.expires_at > now() and u.active $$;
-- For housekeeping that runs over all companies.
create function tenant_ids() returns setof uuid language sql security definer set search_path = public, pg_temp as $$ select id from tenants $$;

revoke all on function totp_get, totp_begin, totp_confirm, totp_spend, recovery_spend, totp_clear, login_lookup, session_lookup, tenant_ids from public;
grant execute on function totp_get, totp_begin, totp_confirm, totp_spend, recovery_spend, totp_clear, login_lookup, session_lookup, tenant_ids to switchyard_app;
