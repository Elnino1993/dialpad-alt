-- Suggested answers belong to a call, so the usage page can count them with it. Only the call's id, never its text.
alter table ai_spend add column call_id uuid;
create index ai_spend_call on ai_spend (call_id) where call_id is not null;
-- The operator's AI cost of a company (30 days) and of the Money period count suggested answers too. Patched in place, so the role and reach checks stay as they are.
create or replace function pg_temp.patch(f regprocedure, old text, new text) returns void language plpgsql as $$ declare d text := pg_get_functiondef(f); begin
  if position(old in d) = 0 then raise exception '% has changed: %', f, old; end if; execute replace(d, old, new); end $$;
select pg_temp.patch('desk_companies(uuid)', $x$(select coalesce(sum(i.cost), 0)::float from insights i where i.tenant_id = t.id and i.claimed_at > now() - interval '30 days')$x$,
  $x$((select coalesce(sum(i.cost), 0)::float from insights i where i.tenant_id = t.id and i.claimed_at > now() - interval '30 days') + (select coalesce(sum(s.cost), 0)::float from ai_spend s where s.tenant_id = t.id and s.at > now() - interval '30 days'))$x$);
select pg_temp.patch('desk_money(uuid,date,date)', $x$coalesce((select sum(s.cost) from insights s where s.tenant_id = t.id and s.claimed_at >= a and s.claimed_at < b), 0) ai)$x$,
  $x$coalesce((select sum(s.cost) from insights s where s.tenant_id = t.id and s.claimed_at >= a and s.claimed_at < b), 0) + coalesce((select sum(s.cost) from ai_spend s where s.tenant_id = t.id and s.at >= a and s.at < b), 0) ai)$x$);
drop function pg_temp.patch;
