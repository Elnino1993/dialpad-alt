-- SIP capture for the operator: FreeSWITCH traces one profile for an hour at most, and calls with a captured number keep their own messages.
-- Companies never see any of it: the app role has no grant on these tables, only on the functions below, which check the operator once more.
create table sip_captures (id uuid primary key default gen_random_uuid(), e164 text not null check (e164 ~ '^\+1[2-9][0-9]{9}$'), profile text not null check (profile in ('carrier','phones')),
  started_by uuid not null references users, started_at timestamptz not null default now(), until timestamptz not null, stopped_at timestamptz,
  log_from bigint not null default 0 check (log_from >= 0)); -- where the FreeSWITCH log ended when the capture began
create table call_sip (call_id uuid primary key, tenant_id uuid not null, text text not null, size int not null, at timestamptz not null default now(),
  foreign key (tenant_id, call_id) references calls (tenant_id, id) on delete cascade);
alter table sip_captures enable row level security; alter table call_sip enable row level security;

create function sip_capture_start(p_by uuid, p_e164 text, p_profile text, p_minutes int, p_log_from bigint) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$ declare i uuid; begin perform desk_check(p_by);
  if p_minutes not between 1 and 60 then raise exception 'at most one hour' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('sip_captures'));
  if exists (select from sip_captures where e164 = p_e164 and profile = p_profile and stopped_at is null and until > now()) then raise exception 'already captured' using errcode = '23505'; end if;
  if (select count(distinct e164) from sip_captures where stopped_at is null and until > now() and e164 <> p_e164) >= 3 then raise exception 'three numbers at most' using errcode = '54000'; end if;
  insert into sip_captures (e164, profile, started_by, until, log_from) values (p_e164, p_profile, p_by, now() + make_interval(mins => p_minutes), p_log_from) returning id into i; return i; end $$;
create function sip_capture_stop(p_by uuid, p_id uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by);
  update sip_captures set stopped_at = now() where id = p_id and stopped_at is null and until > now(); return found; end $$;
create function sip_capture_list(p_by uuid) returns table (id uuid, e164 text, profile text, started_at timestamptz, until timestamptz, started_by text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select s.id, s.e164, s.profile, s.started_at, s.until, coalesce(u.email, 'removed') from sip_captures s left join users u on u.id = s.started_by where s.stopped_at is null and s.until > now() order by s.until; end $$;
create function sip_calls(p_by uuid) returns table (call_id uuid, at timestamptz, customer text, line text, size int) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select s.call_id, c.started_at, c.customer, c.line, s.size from call_sip s join calls c on c.id = s.call_id order by c.started_at desc limit 200; end $$;
create function sip_text(p_by uuid, p_call uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return (select text from call_sip where call_id = p_call); end $$;

-- For the call service itself, without a person: which captures run, and keeping a call's messages.
create function sip_captures_live() returns table (id uuid, e164 text, profile text, until timestamptz, log_from bigint) language sql security definer set search_path = public, pg_temp as
  $$ select id, e164, profile, until, log_from from sip_captures where stopped_at is null and until > now() $$;
create function sip_keep(p_tenant uuid, p_call uuid, p_text text, p_max int) returns int language plpgsql security definer set search_path = public, pg_temp as $$ declare have int; t text := p_text; begin
  insert into call_sip (call_id, tenant_id, text, size) values (p_call, p_tenant, '', 0) on conflict (call_id) do nothing;
  select size into have from call_sip where call_id = p_call and tenant_id = p_tenant for update; if have is null or have >= p_max then return coalesce(have, 0); end if;
  -- a character has at most 4 bytes, so this never cuts more than needed
  while octet_length(t) > p_max - have loop t := left(t, length(t) - (octet_length(t) - (p_max - have) + 3) / 4); end loop;
  update call_sip set text = text || t, size = size + octet_length(t) where call_id = p_call; return have + octet_length(t); end $$;
-- After 14 days, or earlier with the call.
create function sip_expire() returns int language plpgsql security definer set search_path = public, pg_temp as $$ declare n int; begin
  delete from call_sip where at < now() - interval '14 days'; get diagnostics n = row_count;
  delete from sip_captures where until < now() - interval '14 days'; return n; end $$;

revoke all on function sip_capture_start, sip_capture_stop, sip_capture_list, sip_calls, sip_text, sip_captures_live, sip_keep, sip_expire from public;
grant execute on function sip_capture_start, sip_capture_stop, sip_capture_list, sip_calls, sip_text, sip_captures_live, sip_keep, sip_expire to switchyard_app;
