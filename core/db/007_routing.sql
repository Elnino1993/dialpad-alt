-- Waiting in line, the order in which people ring, and personal numbers.
alter table departments
  add column ring_mode text not null default 'all' check (ring_mode in ('all','idle','order')), -- everyone at once; whoever has been free longest; always the same order
  add column wait_seconds int not null default 0 check (wait_seconds between 0 and 1800),        -- how long callers may wait while everyone is busy
  add column wait_text text not null default '';
alter table department_members add column position int not null default 0;
alter table users
  add column line_ring_seconds int not null default 25 check (line_ring_seconds between 10 and 45), add column line_hours jsonb, add column line_greeting text not null default '',
  add column line_missed_to uuid, add column mobile text check (mobile ~ '^\+1[2-9][0-9]{9}$'), add column mobile_mode text not null default 'off' check (mobile_mode in ('off','missed','both')),
  add constraint users_missed_to foreign key (tenant_id, line_missed_to) references departments (tenant_id, id) on delete set null (line_missed_to);
alter table numbers add column user_id uuid, add constraint numbers_person foreign key (tenant_id, user_id) references users (tenant_id, id),
  add constraint numbers_one_use check (user_id is null or (department_id is null and not local_pool));
-- The person a call was meant for. Their voicemail is not shown to other agents.
alter table calls add column direct_user_id uuid, add constraint calls_direct foreign key (tenant_id, direct_user_id) references users (tenant_id, id);

grant update (ring_mode, wait_seconds, wait_text) on departments to switchyard_app;
grant update (line_ring_seconds, line_hours, line_greeting, line_missed_to, mobile, mobile_mode) on users to switchyard_app;
grant insert (user_id), update (user_id) on numbers to switchyard_app;

drop function number_lookup(text);
create function number_lookup(p_e164 text) returns table (tenant_id uuid, department_id uuid, carrier text, user_id uuid) language sql security definer set search_path = public, pg_temp as
  $$ select n.tenant_id, n.department_id, n.carrier, u.id from numbers n left join users u on u.id = n.user_id and u.active where n.e164 = p_e164 and n.active $$;
revoke all on function number_lookup from public;
grant execute on function number_lookup to switchyard_app;
