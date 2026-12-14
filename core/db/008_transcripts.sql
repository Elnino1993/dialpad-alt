-- Text of recorded conversations, made on our own server by a separate low-priority program.
alter table tenants add column transcribe boolean not null default true, add column vocabulary text not null default '';
grant update (transcribe, vocabulary) on tenants to switchyard_app;

-- Belongs to the recording: when the recording is deleted, so is its text.
create table transcripts (call_id uuid primary key references recordings on delete cascade, tenant_id uuid not null references tenants,
  status text not null default 'waiting' check (status in ('waiting','running','done','failed')), attempts int not null default 0, claimed_at timestamptz, done_at timestamptz,
  lines jsonb not null default '[]',   -- [{"who":"customer","at":1.2,"text":"..."}]
  body text not null default '', search tsvector generated always as (to_tsvector('english', body)) stored);
create index transcripts_search on transcripts using gin (search);
create index transcripts_open on transcripts (status) where status in ('waiting','running');
alter table transcripts enable row level security;
create policy tenant on transcripts using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, update on transcripts to switchyard_app;

create function transcript_queue() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin
  if (select transcribe from tenants where id = new.tenant_id) then insert into transcripts (call_id, tenant_id) values (new.call_id, new.tenant_id) on conflict do nothing; end if; return new; end $$;
create trigger transcript_queue after insert on recordings for each row execute function transcript_queue();

-- Voicemails first, then the newest calls: those are the ones people are waiting to read. A job whose program died is taken again after half an hour.
create function transcript_claim() returns table (call_id uuid, tenant_id uuid, path text, kind text, vocabulary text) language sql security definer set search_path = public, pg_temp as $$
  with next as (select t.call_id from transcripts t join recordings r on r.call_id = t.call_id join tenants n on n.id = t.tenant_id
      where n.transcribe and t.attempts < 3 and (t.status = 'waiting' or (t.status = 'running' and t.claimed_at < now() - interval '30 minutes'))
      order by r.kind = 'voicemail' desc, r.created_at desc limit 1 for update of t skip locked),
    took as (update transcripts t set status = 'running', attempts = attempts + 1, claimed_at = now() from next where t.call_id = next.call_id returning t.call_id)
  select r.call_id, r.tenant_id, r.path, r.kind, n.vocabulary from took join recordings r on r.call_id = took.call_id join tenants n on n.id = r.tenant_id $$;
-- For the watcher.
create function transcript_backlog() returns table (waiting int, oldest_hours float, failed int) language sql security definer set search_path = public, pg_temp as $$
  select count(*) filter (where t.status in ('waiting','running') and n.transcribe)::int, coalesce(extract(epoch from now() - min(r.created_at) filter (where t.status in ('waiting','running') and n.transcribe)) / 3600, 0)::float,
    count(*) filter (where t.status = 'failed' and t.claimed_at > now() - interval '1 day')::int from transcripts t join recordings r on r.call_id = t.call_id join tenants n on n.id = t.tenant_id $$;
revoke all on function transcript_queue, transcript_claim, transcript_backlog from public;
grant execute on function transcript_claim, transcript_backlog to switchyard_app;
