-- 911 addresses: one per place or person, and the owner's acceptance that 911 calls do not work yet. Nothing is sent to a carrier here.
create table e911_addresses (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, label text not null check (length(label) between 1 and 80), line1 text not null check (length(line1) between 1 and 100), line2 text not null default '' check (length(line2) <= 60),
  city text not null check (length(city) between 1 and 60),
  state char(2) not null check (state in ('AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','PR')),
  zip text not null check (zip ~ '^\d{5}(-\d{4})?$'), created_at timestamptz not null default now(), unique (tenant_id, id));
alter table e911_addresses enable row level security;
create policy tenant on e911_addresses using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on e911_addresses to switchyard_app;

-- Same company only, by the foreign key itself. Deleting an address leaves the place or person without one.
alter table offices add column e911_address_id uuid, add constraint offices_e911 foreign key (tenant_id, e911_address_id) references e911_addresses (tenant_id, id) on delete set null (e911_address_id);
alter table users add column e911_address_id uuid, add constraint users_e911 foreign key (tenant_id, e911_address_id) references e911_addresses (tenant_id, id) on delete set null (e911_address_id);
alter table devices add column e911_address_id uuid, add constraint devices_e911 foreign key (tenant_id, e911_address_id) references e911_addresses (tenant_id, id) on delete set null (e911_address_id);
grant update (e911_address_id) on users to switchyard_app;

alter table tenants add column e911_ack_at timestamptz, add column e911_ack_by uuid references users on delete set null, add column e911_ack_version int, add column e911_ack_ip text;
grant update (e911_ack_at, e911_ack_by, e911_ack_version, e911_ack_ip) on tenants to switchyard_app;

-- For the operator: per company, the version accepted and how many active people have no address of their own or from their office.
create function desk_e911(p_by uuid, p_tenant uuid default null) returns table (tenant_id uuid, ack_at timestamptz, ack_version int, missing int) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); return query
  select t.id, t.e911_ack_at, t.e911_ack_version, (select count(*)::int from users u left join offices o on o.id = u.office_id where u.tenant_id = t.id and u.active and u.e911_address_id is null and o.e911_address_id is null)
  from tenants t where p_tenant is null or t.id = p_tenant; end $$;
revoke all on function desk_e911 from public;
grant execute on function desk_e911 to switchyard_app;
