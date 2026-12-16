-- A caller on the rooms line is marked from the first moment, also while still at the prompts. These calls are no customer's: they do not count toward the company's
-- open calls or daily spend check, make no webhook or CRM news and no automation. Their minutes still count as incoming minutes.
alter table calls add column room_line boolean not null default false;
-- Patched in place, so everything else the triggers do stays as it is.
create or replace function pg_temp.patch(f regprocedure, old text, new text) returns void language plpgsql as $$ declare d text := pg_get_functiondef(f); begin
  if position(old in d) = 0 then raise exception '% has changed: %', f, old; end if; execute replace(d, old, new); end $$;
select pg_temp.patch('outbox_calls()', $x$if tg_op = 'INSERT' then if new.direction = 'in'$x$, $x$if new.room_line then return null; end if;
  if tg_op = 'INSERT' then if new.direction = 'in'$x$);
select pg_temp.patch('automate_calls()', $x$if new.ended_at is not null and old.ended_at is null and new.direction = 'in' then$x$, $x$if new.room_line then return null; end if;
  if new.ended_at is not null and old.ended_at is null and new.direction = 'in' then$x$);
drop function pg_temp.patch;

-- A meeting's recording is listed from its start: ended_at stays empty until it ends, so a restart leaves a row that housekeeping closes and retention removes.
alter table room_recordings alter column ended_at drop not null, alter column ended_at drop default;
grant update (ended_at) on room_recordings to switchyard_app;
