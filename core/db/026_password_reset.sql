-- Forgotten passwords. A row stays a day after use, so the cap of three mails per address in an hour counts used links too.
-- The service has no grants on the table: only the functions below read or change it.
create table password_resets (token_hash text primary key, user_id uuid not null references users on delete cascade, ip text not null, created_at timestamptz not null default now(), used boolean not null default false);
create index password_resets_user on password_resets (user_id, created_at);
create index password_resets_age on password_resets (created_at);

-- The address to mail, or null for an unknown or inactive address and past the cap. The answer to the browser is the same either way.
create function reset_start(p_email text, p_hash text, p_ip text) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare u uuid; m text; begin
  delete from password_resets where created_at < now() - interval '1 day';
  -- Locked, so parallel requests cannot pass the cap together.
  select id, email into u, m from users where lower(email) = lower(p_email) and active for update;
  if u is null then return null; end if;
  if (select count(*) from password_resets where user_id = u and created_at > now() - interval '1 hour') >= 3 then return null; end if;
  insert into password_resets (token_hash, user_id, ip) values (p_hash, u, p_ip); return m; end $$;
-- A cheap check before the slow hashing of the new password. The person is whom to sign out of the phone and the event stream afterwards.
create function reset_check(p_hash text) returns uuid language sql security definer set search_path = public, pg_temp as $$
  select user_id from password_resets where token_hash = p_hash and not used and created_at > now() - interval '1 hour' $$;
-- One use only, within the hour, for an active person. The link is spent even when refused. Every other link of the person is spent and every session ends.
create function reset_use(p_hash text, p_password text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ declare u uuid; begin
  update password_resets set used = true where token_hash = p_hash and not used and created_at > now() - interval '1 hour' returning user_id into u;
  if u is null then return false; end if;
  update users set password_hash = p_password where id = u and active; if not found then return false; end if;
  update password_resets set used = true where user_id = u and not used;
  delete from sessions where user_id = u; return true; end $$;
revoke all on table password_resets from public;
revoke all on function reset_start, reset_check, reset_use from public;
grant execute on function reset_start, reset_check, reset_use to switchyard_app;
