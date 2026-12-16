-- SIP capture, second part. The log file is found again by its inode after FreeSWITCH rolls it over.
-- Starting and stopping a capture goes to the operator journal: against the company that owns the number, or against no company.
alter table sip_captures add column log_ino text;
alter table audit_log alter column tenant_id drop not null; -- an operator step that belongs to no company; no company sees it

drop function sip_capture_start(uuid, text, text, int, bigint);
create function sip_capture_start(p_by uuid, p_e164 text, p_profile text, p_minutes int, p_log_from bigint, p_log_ino text) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$ declare i uuid; begin perform desk_check(p_by);
  if p_minutes not between 1 and 60 then raise exception 'at most one hour' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('sip_captures'));
  if exists (select from sip_captures where e164 = p_e164 and profile = p_profile and stopped_at is null and until > now()) then raise exception 'already captured' using errcode = '23505'; end if;
  if (select count(distinct e164) from sip_captures where stopped_at is null and until > now() and e164 <> p_e164) >= 3 then raise exception 'three numbers at most' using errcode = '54000'; end if;
  insert into sip_captures (e164, profile, started_by, until, log_from, log_ino) values (p_e164, p_profile, p_by, now() + make_interval(mins => p_minutes), p_log_from, p_log_ino) returning id into i;
  perform desk_log(p_by, (select tenant_id from numbers where e164 = p_e164), 'sip_capture_started', jsonb_build_object('number', p_e164, 'profile', p_profile, 'minutes', p_minutes)); return i; end $$;
create or replace function sip_capture_stop(p_by uuid, p_id uuid) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ declare s sip_captures; begin perform desk_check(p_by);
  update sip_captures set stopped_at = now() where id = p_id and stopped_at is null and until > now() returning * into s; if s.id is null then return false; end if;
  perform desk_log(p_by, (select tenant_id from numbers where e164 = s.e164), 'sip_capture_stopped', jsonb_build_object('number', s.e164, 'profile', s.profile)); return true; end $$;
drop function sip_captures_live();
create function sip_captures_live() returns table (id uuid, e164 text, profile text, started_at timestamptz, until timestamptz, log_from bigint, log_ino text) language sql security definer set search_path = public, pg_temp as
  $$ select id, e164, profile, started_at, until, log_from, log_ino from sip_captures where stopped_at is null and until > now() $$;

create or replace function desk_journal(p_by uuid) returns table (at timestamptz, company text, action text, detail jsonb, operator text) language plpgsql security definer set search_path = public, pg_temp as $$ begin perform desk_check(p_by); return query
  select a.at, coalesce(t.name, 'No company'), a.action, a.detail - 'operator' - 'by', coalesce(u.email, case when a.action = 'signed_up' then 'self sign-up' when a.detail->>'by' = 'stripe' then 'Stripe' when a.detail->>'by' = 'clock' then 'Billing clock' else 'removed' end)
  from audit_log a left join tenants t on t.id = a.tenant_id left join users u on u.id::text = a.detail->>'operator'
  where a.detail->>'by' in ('service operator', 'stripe', 'clock') or a.action = 'signed_up' order by a.id desc limit 500; end $$;

revoke all on function sip_capture_start, sip_captures_live from public;
grant execute on function sip_capture_start, sip_captures_live to switchyard_app;
