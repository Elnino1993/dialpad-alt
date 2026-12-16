-- Conference rooms: outside people call a number marked as the rooms line and type the room code and the PIN; people of the company join from the app.
-- PINs are kept only as salted scrypt hashes. locked_until: dial-in to the room is refused until then, after too many wrong PINs.
create table conference_rooms (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null check (length(name) between 1 and 80),
  owner_id uuid not null, code text not null check (code ~ '^[0-9]{6}$'), guest_pin_hash text not null, host_pin_hash text, wait_for_host boolean not null default false, record boolean not null default false,
  size int not null default 10 check (size between 2 and 25), locked_until timestamptz, created_at timestamptz not null default now(),
  unique (tenant_id, id), foreign key (tenant_id, owner_id) references users (tenant_id, id));
create unique index conference_rooms_code on conference_rooms (tenant_id, code);
alter table conference_rooms enable row level security;
create policy tenant on conference_rooms using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on conference_rooms to switchyard_app;

-- A rooms line asks for the room code and the PIN, so it rings no department or person and is not shown to customers as a caller number.
alter table numbers add column rooms boolean not null default false, add constraint numbers_rooms check (not rooms or (department_id is null and user_id is null and not local_pool));
grant insert (rooms), update (rooms) on numbers to switchyard_app;
