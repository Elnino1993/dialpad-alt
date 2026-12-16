-- Dialing into rooms. The number lookup also says whether a number is a rooms line and whether its company is paused: a paused company's rooms line refuses calls.
drop function number_lookup(text);
create function number_lookup(p_e164 text) returns table (tenant_id uuid, department_id uuid, carrier text, user_id uuid, skill text, rooms boolean, paused boolean) language sql security definer set search_path = public, pg_temp as
  $$ select n.tenant_id, n.department_id, n.carrier, u.id, n.skill, n.rooms, t.suspended_at is not null from numbers n join tenants t on t.id = n.tenant_id and t.closed_at is null left join users u on u.id = n.user_id and u.active where n.e164 = p_e164 and n.active $$;
revoke all on function number_lookup from public;
grant execute on function number_lookup to switchyard_app;

-- Every caller on a rooms line is an incoming call; once let in, the call names its room. A deleted room leaves its calls.
alter table calls add column room_id uuid, add constraint calls_room foreign key (tenant_id, room_id) references conference_rooms (tenant_id, id) on delete set null (room_id);

-- Wrong PINs per room: ten within an hour lock dial-in to the room for an hour.
create table room_pin_failures (tenant_id uuid not null, room_id uuid not null, at timestamptz not null default now(), foreign key (tenant_id, room_id) references conference_rooms (tenant_id, id) on delete cascade);
create index room_pin_failures_room on room_pin_failures (room_id, at);
alter table room_pin_failures enable row level security;
create policy tenant on room_pin_failures using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on room_pin_failures to switchyard_app;

-- Failed tries per calling number (anonymous callers share one): past six within an hour every try fails without counting against any room.
create table room_caller_failures (tenant_id uuid not null references tenants, caller text not null, at timestamptz not null default now());
create index room_caller_failures_caller on room_caller_failures (tenant_id, caller, at);
alter table room_caller_failures enable row level security;
create policy tenant on room_caller_failures using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on room_caller_failures to switchyard_app;

-- One recording per meeting, from the first person in the room to the last. Kept apart from call recordings, so it never shows on a customer's history,
-- in webhooks or in transcription; removed by the company's retention like call recordings. A deleted room leaves its recordings until then.
create table room_recordings (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, room_id uuid, path text not null,
  started_at timestamptz not null, ended_at timestamptz not null default now(), created_at timestamptz not null default now(),
  foreign key (tenant_id, room_id) references conference_rooms (tenant_id, id) on delete set null (room_id));
create index room_recordings_room on room_recordings (room_id, started_at);
alter table room_recordings enable row level security;
create policy tenant on room_recordings using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on room_recordings to switchyard_app;

-- Rooms change only in the columns the service writes; tenant, id and creation time never.
revoke update on conference_rooms from switchyard_app;
grant update (name, owner_id, code, guest_pin_hash, host_pin_hash, wait_for_host, record, size, locked_until) on conference_rooms to switchyard_app;
