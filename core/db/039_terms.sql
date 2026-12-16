-- Terms the service publishes, in versions, and the company owner's acceptance of each. The text of a version never changes: a new text is a new version.
-- Only the desk function below adds one, and only for an owner of the service; the app's role can read them (sign-up shows them before anyone has an account) and nothing else.
create table documents (id uuid primary key default gen_random_uuid(), kind text not null check (kind in ('terms', 'dpa', 'recording', 'e911')), version int not null check (version > 0),
  title text not null check (length(title) between 1 and 120), body text not null check (length(body) between 1 and 200000), published_at timestamptz not null default now(), published_by uuid references users on delete set null, unique (kind, version));
grant select on documents to switchyard_app;

-- Who accepted which version, with the time and the address they came from. A company accepts terms, dpa and recording; the 911 notice has its own record on the company.
create table acceptances (tenant_id uuid not null references tenants, kind text not null check (kind in ('terms', 'dpa', 'recording')), version int not null, user_id uuid references users on delete set null, at timestamptz not null default now(), ip text,
  primary key (tenant_id, kind, version), foreign key (kind, version) references documents (kind, version));
alter table acceptances enable row level security;
create policy tenant on acceptances using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on acceptances to switchyard_app;

create function desk_publish_document(p_by uuid, p_kind text, p_title text, p_body text) returns int language plpgsql security definer set search_path = public, pg_temp as $$ declare v int; begin
  perform desk_check_role(p_by, '{owner}'); perform pg_advisory_xact_lock(hashtext('documents:' || p_kind));
  select coalesce(max(version), 0) + 1 into v from documents where kind = p_kind;
  insert into documents (kind, version, title, body, published_by) values (p_kind, v, p_title, p_body, p_by);
  perform desk_log(p_by, null, 'document_published', jsonb_build_object('kind', p_kind, 'version', v, 'title', p_title)); return v; end $$;

create function desk_documents(p_by uuid) returns table (id uuid, kind text, version int, title text, published_at timestamptz, published_by text) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); return query
  select d.id, d.kind, d.version, d.title, d.published_at, u.email from documents d left join users u on u.id = d.published_by order by d.kind, d.version desc; end $$;

-- For each company and each kind that has a published text: the newest version accepted, by whom, when and from where. Nothing for a kind nobody published.
create function desk_terms(p_by uuid, p_tenant uuid default null) returns table (tenant_id uuid, kind text, current_version int, accepted_version int, at timestamptz, by_name text, ip text) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); return query
  select t.id, d.kind, d.v, a.version, a.at, u.name, a.ip from tenants t cross join (select x.kind, max(x.version) v from documents x where x.kind <> 'e911' group by x.kind) d
    left join lateral (select * from acceptances c where c.tenant_id = t.id and c.kind = d.kind order by c.version desc limit 1) a on true left join users u on u.id = a.user_id
  where p_tenant is null or t.id = p_tenant order by t.id, d.kind; end $$;
revoke all on function desk_publish_document, desk_documents, desk_terms from public;
grant execute on function desk_publish_document, desk_documents, desk_terms to switchyard_app;

-- Sign-up: the person accepts at the password step, before any company exists. The acceptance waits on the sign-up and moves to the company when it is made.
alter table signups add column accepted jsonb not null default '[]', add column accepted_at timestamptz, add column accepted_ip text;
drop function signup_confirm(text, text);
create function signup_confirm(p_hash text, p_password text, p_accepted jsonb, p_ip text) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$ begin
  update signups set confirmed_at = now(), password_hash = p_password, accepted = p_accepted, accepted_at = now(), accepted_ip = p_ip where token_hash = p_hash and tenant_id is null and created_at >= now() - interval '24 hours'; return found; end $$;
revoke all on function signup_confirm from public;
grant execute on function signup_confirm to switchyard_app;

-- signup_company as it was in 020, with one line more: the acceptance goes to the company in the same step. Only texts that exist are copied, so a bad entry can never stop a paid company from being made.
do $$ declare d text; old text := 'update signups set tenant_id = t, plan_id = p.id where signups.id = p_signup;'; begin
  d := pg_get_functiondef('signup_company(uuid,uuid,text,text)'::regprocedure);
  if position(old in d) = 0 then raise exception 'signup_company has changed'; end if;
  execute replace(d, old, old || ' insert into acceptances (tenant_id, kind, version, user_id, at, ip) select t, a->>''kind'', (a->>''version'')::int, u, coalesce(s.accepted_at, now()), s.accepted_ip from jsonb_array_elements(s.accepted) a'
    || ' where a->>''kind'' in (''terms'', ''dpa'', ''recording'') and exists (select from documents x where x.kind = a->>''kind'' and x.version = (a->>''version'')::int) on conflict do nothing;'); end $$;
