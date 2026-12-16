-- A capture that runs out of time ends in the journal too, against the operator who started it, so the company sees its start and its end.
create function sip_capture_expire() returns int language plpgsql security definer set search_path = public, pg_temp as $$ declare s sip_captures; n int := 0; begin
  for s in update sip_captures set stopped_at = until where stopped_at is null and until <= now() returning * loop
    perform desk_log(s.started_by, (select tenant_id from numbers where e164 = s.e164), 'sip_capture_stopped', jsonb_build_object('number', s.e164, 'profile', s.profile, 'ended', 'time')); n := n + 1;
  end loop; return n; end $$;
revoke all on function sip_capture_expire from public;
grant execute on function sip_capture_expire to switchyard_app;
