-- All customer data carries tenant_id and is isolated by row-level security.
-- The service connects as switchyard_app, which does not own the tables.
create table tenants (id uuid primary key default gen_random_uuid(), name text not null, created_at timestamptz not null default now(),
  max_calls int not null default 5 check (max_calls between 1 and 500), max_calls_per_minute int not null default 10 check (max_calls_per_minute between 1 and 60),
  max_spend_per_day numeric(10,2) not null default 10 check (max_spend_per_day >= 0), calling_enabled boolean not null default true);
create table users (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, email text not null, name text not null, role text not null default 'agent' check (role in ('agent','supervisor','admin')),
  password_hash text not null, active boolean not null default true, unique (tenant_id, id));
create unique index users_email on users (lower(email));
create table sessions (token_hash text primary key, user_id uuid not null references users on delete cascade, expires_at timestamptz not null);
create table departments (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, ring_seconds int not null default 25 check (ring_seconds between 10 and 60), unique (tenant_id, id));
create table department_members (tenant_id uuid not null, department_id uuid not null, user_id uuid not null, primary key (department_id, user_id),
  foreign key (tenant_id, department_id) references departments (tenant_id, id) on delete cascade, foreign key (tenant_id, user_id) references users (tenant_id, id) on delete cascade);
create table numbers (e164 text primary key check (e164 ~ '^\+1[2-9][0-9]{9}$'), tenant_id uuid not null references tenants, carrier text not null check (carrier in ('bulkvs','telnyx')),
  department_id uuid, local_pool boolean not null default false, active boolean not null default true, foreign key (tenant_id, department_id) references departments (tenant_id, id));
create table contacts (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, phone text not null, tz text, unique (tenant_id, phone));
create table dnc_entries (tenant_id uuid not null references tenants, phone text not null, reason text not null, created_by uuid, created_at timestamptz not null default now(), primary key (tenant_id, phone));
create table calls (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, direction text not null check (direction in ('in','out')), customer text not null, line text not null, carrier text not null,
  user_id uuid, department_id uuid, started_at timestamptz not null default now(), answered_at timestamptz, ended_at timestamptz,
  status text not null default 'active' check (status in ('active','answered','missed','abandoned','voicemail','no-answer','busy','failed','cancelled','interrupted')),
  hangup_cause text, outcome text, note text, cost_estimate numeric(10,4) not null default 0, unique (tenant_id, id));
create index calls_by_time on calls (tenant_id, started_at desc);
create index calls_active on calls (tenant_id) where ended_at is null;
create table call_events (id bigint generated always as identity primary key, tenant_id uuid not null, call_id uuid not null, at timestamptz not null default now(), event text not null, detail jsonb not null default '{}', foreign key (tenant_id, call_id) references calls (tenant_id, id));
create table recordings (call_id uuid primary key, tenant_id uuid not null, kind text not null check (kind in ('call','voicemail')), path text not null, created_at timestamptz not null default now(), foreign key (tenant_id, call_id) references calls (tenant_id, id));
create table audit_log (id bigint generated always as identity primary key, tenant_id uuid not null references tenants, at timestamptz not null default now(), user_id uuid, action text not null, detail jsonb not null default '{}');

do $$ declare t text; begin
  foreach t in array array['users','departments','department_members','numbers','contacts','dnc_entries','calls','call_events','recordings','audit_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  end loop;
  alter table tenants enable row level security;
  create policy tenant on tenants using (id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  if not exists (select from pg_roles where rolname = 'switchyard_app') then create role switchyard_app login; end if;
end $$;

-- The few lookups needed before the tenant is known. Each returns only what that step needs.
create function login_lookup(p_email text) returns table (user_id uuid, password_hash text) language sql security definer set search_path = public, pg_temp as
  $$ select id, password_hash from users where lower(email) = lower(p_email) and active $$;
create function session_create(p_hash text, p_user uuid, p_expires timestamptz) returns void language sql security definer set search_path = public, pg_temp as
  $$ delete from sessions where expires_at < now(); insert into sessions values (p_hash, p_user, p_expires) $$;
create function session_delete(p_hash text) returns void language sql security definer set search_path = public, pg_temp as $$ delete from sessions where token_hash = p_hash $$;
create function session_lookup(p_hash text) returns table (user_id uuid, tenant_id uuid, name text, email text, role text) language sql security definer set search_path = public, pg_temp as
  $$ select u.id, u.tenant_id, u.name, u.email, u.role from sessions s join users u on u.id = s.user_id where s.token_hash = p_hash and s.expires_at > now() and u.active $$;
create function number_lookup(p_e164 text) returns table (tenant_id uuid, department_id uuid, carrier text) language sql security definer set search_path = public, pg_temp as
  $$ select tenant_id, department_id, carrier from numbers where e164 = p_e164 and active $$;
create function close_stale_calls() returns int language sql security definer set search_path = public, pg_temp as
  $$ with x as (update calls set ended_at = now(), status = 'interrupted' where ended_at is null returning 1) select count(*)::int from x $$;
revoke all on function login_lookup, session_create, session_delete, session_lookup, number_lookup, close_stale_calls from public;
grant execute on function login_lookup, session_create, session_delete, session_lookup, number_lookup, close_stale_calls to switchyard_app;
grant select on tenants, users, departments, department_members, numbers to switchyard_app;
grant select, insert, update on contacts, calls, recordings to switchyard_app;
grant select, insert on dnc_entries, call_events, audit_log to switchyard_app;
