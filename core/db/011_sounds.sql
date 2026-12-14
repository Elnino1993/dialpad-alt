-- Own recordings. Wherever a spoken text is stored, "sound:<id>" plays a recording instead. The audio lives in the database, so it is part of every backup.
create table sounds (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, seconds real not null check (seconds between 0.5 and 55), says_recorded boolean not null, -- the person confirmed that it tells callers about the recording
  pcm bytea not null check (octet_length(pcm) <= 900000), created_by uuid, created_at timestamptz not null default now());
-- Callers nobody wants to hear from again. They are refused before the call is answered, so they cost nothing and ring nobody.
create table blocked_callers (tenant_id uuid not null references tenants, phone text not null, created_by uuid, created_at timestamptz not null default now(), hits int not null default 0, last_at timestamptz, primary key (tenant_id, phone));
alter table tenants add column hidden_callers text not null default 'ring' check (hidden_callers in ('ring','voicemail','refuse'));
do $$ declare t text; begin foreach t in array array['sounds','blocked_callers'] loop
  execute format('alter table %I enable row level security', t);
  execute format('create policy tenant on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t); end loop; end $$;
grant select, insert, delete on sounds to switchyard_app;
grant select, insert, update, delete on blocked_callers to switchyard_app;
grant update (hidden_callers) on tenants to switchyard_app;
-- A call plays a sound by its id alone. The id was checked against the company when the setting was saved.
create function sound_get(p_id uuid) returns bytea language sql security definer set search_path = public, pg_temp as $$ select pcm from sounds where id = p_id $$;
revoke all on function sound_get from public; grant execute on function sound_get to switchyard_app;
