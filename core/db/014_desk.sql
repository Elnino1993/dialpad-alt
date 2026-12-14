-- Extensions, ringing in turn, skills, the rating after a call, and the board on a wall screen.
alter table users add column extension text check (extension ~ '^[1-9][0-9]{2,4}$'), add column skills text[] not null default '{}', add constraint users_extension unique (tenant_id, extension);
alter table departments add column extension text check (extension ~ '^[1-9][0-9]{2,4}$'), add constraint departments_extension unique (tenant_id, extension),
  drop constraint departments_ring_mode_check, add constraint departments_ring_mode_check check (ring_mode in ('all','idle','order','turn')), -- turn: strictly one after another
  -- How long a caller who needs a skill waits for the right people before anyone may answer. Empty: only the right people.
  add column skill_wait int default 30 check (skill_wait between 0 and 1800);
alter table numbers add column skill text; -- everyone who calls this number needs this skill, for example a Spanish ad
grant update (extension, skills) on users to switchyard_app;
grant update (extension, skill_wait) on departments to switchyard_app;
grant insert (skill), update (skill) on numbers to switchyard_app;

-- "Please rate us from 1 to 5"
alter table tenants add column survey_enabled boolean not null default false, add column survey_text text not null default '';
grant update (survey_enabled, survey_text) on tenants to switchyard_app;
alter table calls add column rating int check (rating between 1 and 5);
grant update (rating) on calls to switchyard_app;
alter table automations drop constraint automations_event_check, add constraint automations_event_check check (event in ('missed','voicemail','outcome','unhappy','low_score','not_returned','low_rating'));
create function automate_rating() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin if new.rating <= 2 then perform automate(new.id, 'low_rating', null, null); end if; return null; end $$;
create trigger automate_rating after update of rating on calls for each row when (new.rating is not null and old.rating is null) execute function automate_rating();
revoke all on function automate_rating from public;

-- A screen on the wall. It has its own link, which shows figures and nothing else: no customers, no numbers, no settings.
create table boards (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, token_hash text not null unique, department_id uuid, created_at timestamptz not null default now(), seen_at timestamptz,
  foreign key (tenant_id, department_id) references departments (tenant_id, id) on delete cascade);
alter table boards enable row level security;
create policy tenant on boards using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on boards to switchyard_app;
create function board_lookup(p_hash text) returns table (tenant_id uuid, department_id uuid) language sql security definer set search_path = public, pg_temp as
  $$ update boards set seen_at = now() where token_hash = p_hash returning boards.tenant_id, boards.department_id $$;
revoke all on function board_lookup from public;
grant execute on function board_lookup to switchyard_app;

drop function number_lookup(text);
create function number_lookup(p_e164 text) returns table (tenant_id uuid, department_id uuid, carrier text, user_id uuid, skill text) language sql security definer set search_path = public, pg_temp as
  $$ select n.tenant_id, n.department_id, n.carrier, u.id, n.skill from numbers n left join users u on u.id = n.user_id and u.active where n.e164 = p_e164 and n.active $$;
revoke all on function number_lookup from public;
grant execute on function number_lookup to switchyard_app;

create or replace function outbox_calls() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if tg_op = 'INSERT' then if new.direction = 'in' and new.ended_at is null then perform outbox_add(new.tenant_id, new.id, 'call.started'); end if;
  elsif new.ended_at is not null and old.ended_at is null then perform outbox_add(new.tenant_id, new.id, 'call.finished');
  elsif new.ended_at is not null and (new.outcome is distinct from old.outcome or new.note is distinct from old.note or new.rating is distinct from old.rating) then perform outbox_add(new.tenant_id, new.id, 'call.updated'); end if; return null; end $$;
