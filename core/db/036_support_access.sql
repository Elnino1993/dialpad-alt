-- Support sees a company's settings only while the company's owner allows it: 1, 24 or 72 hours, ended early by revoking.
-- The company reads and writes its own rows; the operator side goes through the function below, which checks the role and the window.
create table support_grants (id bigint generated always as identity primary key, tenant_id uuid not null references tenants, granted_by uuid not null references users on delete cascade, until timestamptz not null, revoked_at timestamptz, created_at timestamptz not null default now(), check (until <= created_at + interval '72 hours'));
create index support_grants_tenant on support_grants (tenant_id, created_at desc);
alter table support_grants enable row level security;
create policy tenant on support_grants using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on support_grants to switchyard_app;
grant update (revoked_at) on support_grants to switchyard_app;

-- True when this operator (owner or support role) may read the company's settings now, and writes the view to the journals of both sides. False and nothing written when no window is open.
create function desk_settings_access(p_by uuid, p_tenant uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}');
  if not exists (select from support_grants where tenant_id = p_tenant and revoked_at is null and until > now()) then return false; end if;
  perform desk_log(p_by, p_tenant, 'support_viewed', '{}'); return true; end $$;
revoke all on function desk_settings_access from public;
grant execute on function desk_settings_access to switchyard_app;

-- Until when the window is open, for the operator's button. Null: closed.
create function desk_support_until(p_by uuid, p_tenant uuid) returns timestamptz language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}');
  return (select max(until) from support_grants where tenant_id = p_tenant and revoked_at is null and until > now()); end $$;
revoke all on function desk_support_until from public;
grant execute on function desk_support_until to switchyard_app;
