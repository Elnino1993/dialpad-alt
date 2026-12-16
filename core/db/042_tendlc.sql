-- Text messaging registration (10DLC): the company fills its brand and its campaigns and sends them; staff of the service (owner, support) mark the answer. Nothing is sent to a carrier here.
-- The company reads and writes its own rows, and only while a form is a draft or was rejected; after sending it can change nothing. Staff go through the functions below.
create table tendlc_brands (
  tenant_id uuid primary key references tenants,
  legal_name text not null default '' check (length(legal_name) <= 120),
  ein text not null default '' check (ein = '' or ein ~ '^\d{2}-\d{7}$'), -- stored as NN-NNNNNNN; business data, shown to the company's admins and to staff only
  entity_type text check (entity_type in ('private', 'public', 'nonprofit', 'government', 'sole_proprietor')),
  vertical text not null default '' check (length(vertical) <= 60), website text not null default '' check (length(website) <= 200),
  address jsonb not null default '{}', contact_name text not null default '' check (length(contact_name) <= 120), contact_email text not null default '' check (length(contact_email) <= 200), contact_phone text not null default '' check (contact_phone = '' or contact_phone ~ '^\+1[2-9][0-9]{9}$'),
  status text not null default 'draft' check (status in ('draft', 'submitted', 'approved', 'rejected')), reason text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (status <> 'rejected' or reason is not null));
create table tendlc_campaigns (
  id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants,
  use_case text not null check (use_case in ('customer_care', 'account_notification', 'marketing', 'mixed', 'low_volume')),
  description text not null default '' check (length(description) <= 1000),
  sample_messages text[] not null default '{}' check (cardinality(sample_messages) <= 5), -- each at most 320 characters, checked by the trigger
  opt_in text not null default '' check (length(opt_in) <= 1000), opt_out_keywords text[] not null default '{STOP}' check (cardinality(opt_out_keywords) between 1 and 10), help_message text not null default '' check (length(help_message) <= 320),
  numbers text[] not null default '{}' check (cardinality(numbers) <= 100 and (cardinality(numbers) = 0 or array_to_string(numbers, ',') ~ '^\+1[2-9][0-9]{9}(,\+1[2-9][0-9]{9})*$')),
  status text not null default 'draft' check (status in ('draft', 'submitted', 'approved', 'rejected')), reason text,
  created_by uuid references users on delete set null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (status <> 'rejected' or reason is not null));
create index tendlc_campaigns_tenant on tendlc_campaigns (tenant_id, created_at);
create index tendlc_campaigns_status on tendlc_campaigns (status, updated_at desc);

-- What happened to a brand (campaign_id null) or a campaign, in order. The company adds its own steps; staff steps come from the function below.
create table tendlc_events (id bigint generated always as identity primary key, tenant_id uuid not null references tenants, campaign_id uuid references tendlc_campaigns on delete cascade, status text not null, note text,
  by_user uuid references users on delete set null, by_operator boolean not null default false, at timestamptz not null default now());
create index tendlc_events_item on tendlc_events (tenant_id, campaign_id, id);

alter table tendlc_brands enable row level security; alter table tendlc_campaigns enable row level security; alter table tendlc_events enable row level security;
create policy tenant on tendlc_brands using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy tenant on tendlc_campaigns using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy tenant on tendlc_events using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on tendlc_brands, tendlc_campaigns to switchyard_app;
grant update (legal_name, ein, entity_type, vertical, website, address, contact_name, contact_email, contact_phone, status) on tendlc_brands to switchyard_app;
grant update (use_case, description, sample_messages, opt_in, opt_out_keywords, help_message, numbers, status) on tendlc_campaigns to switchyard_app;
grant delete on tendlc_campaigns to switchyard_app;
grant select on tendlc_events to switchyard_app;
grant insert (tenant_id, campaign_id, status, note, by_user) on tendlc_events to switchyard_app;

-- The app's role edits a draft or rejected form and sends it; the answer and the reason are for staff. A sent or approved campaign is not deleted.
create function tendlc_guard() returns trigger language plpgsql set search_path = public, pg_temp as $$ begin
  if tg_op = 'DELETE' then
    if current_user = 'switchyard_app' and old.status not in ('draft', 'rejected') then raise exception 'only a draft can be deleted' using errcode = '42501'; end if; return old; end if;
  if exists (select from jsonb_array_elements_text(to_jsonb(new) -> 'sample_messages') s where length(s) > 320) then raise exception 'a sample message is longer than 320 characters' using errcode = '23514'; end if;
  if current_user = 'switchyard_app' then
    if tg_op = 'INSERT' and new.status <> 'draft' then raise exception 'a new form starts as a draft' using errcode = '42501'; end if;
    if tg_op = 'UPDATE' and new.status is distinct from old.status and not (old.status in ('draft', 'rejected') and new.status = 'submitted') then raise exception 'not for the company' using errcode = '42501'; end if;
    if tg_op = 'UPDATE' and old.status not in ('draft', 'rejected') and to_jsonb(new) - 'updated_at' is distinct from to_jsonb(old) - 'updated_at' then raise exception 'only a draft can be changed' using errcode = '42501'; end if;
  end if;
  new.updated_at := now(); return new; end $$;
create trigger tendlc_guard before insert or update on tendlc_brands for each row execute function tendlc_guard();
create trigger tendlc_guard before insert or update or delete on tendlc_campaigns for each row execute function tendlc_guard();

-- The queue for staff (owner, support): every form a company has sent, never drafts. A brand is listed under its company's id.
create function desk_tendlc(p_by uuid, p_status text) returns table (kind text, id uuid, tenant_id uuid, company text, label text, status text, submitted_at timestamptz, updated_at timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); return query
  select * from (
    select 'brand'::text, b.tenant_id, b.tenant_id, t.name, b.legal_name, b.status, (select max(e.at) from tendlc_events e where e.tenant_id = b.tenant_id and e.campaign_id is null and e.status = 'submitted'), b.updated_at from tendlc_brands b join tenants t on t.id = b.tenant_id
    union all
    select 'campaign', c.id, c.tenant_id, t.name, c.use_case, c.status, (select max(e.at) from tendlc_events e where e.campaign_id = c.id and e.status = 'submitted'), c.updated_at from tendlc_campaigns c join tenants t on t.id = c.tenant_id) x(kind, id, tenant_id, company, label, status, submitted_at, updated_at)
  where x.status <> 'draft' and (p_status is null or x.status = p_status) order by x.status = 'submitted' desc, x.updated_at desc limit 500; end $$;

create function tendlc_history(p_tenant uuid, p_campaign uuid) returns jsonb language sql stable set search_path = public, pg_temp as
  $$ select coalesce(jsonb_agg(jsonb_build_object('status', e.status, 'note', e.note, 'at', e.at, 'who', case when e.by_operator then coalesce(u.email, 'Staff') else coalesce(u.name, 'Removed person') end, 'staff', e.by_operator) order by e.id), '[]')
     from tendlc_events e left join users u on u.id = e.by_user where e.tenant_id = p_tenant and e.campaign_id is not distinct from p_campaign $$;

-- One company's brand and campaigns, as sent, with the history of each. Drafts are the company's own.
create function desk_tendlc_company(p_by uuid, p_tenant uuid) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$ declare t tenants; begin
  perform desk_check_role(p_by, '{owner,support}'); select * into t from tenants where id = p_tenant; if not found then return null; end if;
  return jsonb_build_object('tenantId', t.id, 'company', t.name,
    'brand', (select to_jsonb(b) || jsonb_build_object('events', tendlc_history(b.tenant_id, null)) from tendlc_brands b where b.tenant_id = t.id and b.status <> 'draft'),
    'campaigns', coalesce((select jsonb_agg(to_jsonb(c) || jsonb_build_object('events', tendlc_history(c.tenant_id, c.id)) order by c.created_at) from tendlc_campaigns c where c.tenant_id = t.id and c.status <> 'draft'), '[]')); end $$;

-- Staff answer a sent form: approved, or rejected with a reason the company sees. Only a sent form can be answered, and a campaign is approved only once its brand is. Answers 'missing', 'sent' (not waiting for an answer), 'reason' or 'brand', or 'ok' with what the mail needs.
create function desk_tendlc_status(p_by uuid, p_tenant uuid, p_kind text, p_id uuid, p_status text, p_reason text, p_note text) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$ declare was text; begin
  perform desk_check_role(p_by, '{owner,support}');
  if p_status not in ('approved', 'rejected') or p_kind not in ('brand', 'campaign') then raise exception 'not a status staff set' using errcode = '22023'; end if;
  if p_status = 'rejected' and nullif(trim(p_reason), '') is null then return jsonb_build_object('outcome', 'reason'); end if;
  if p_kind = 'brand' then select status into was from tendlc_brands where tenant_id = p_tenant for update;
  else select status into was from tendlc_campaigns where id = p_id and tenant_id = p_tenant for update; end if;
  if was is null or was = 'draft' then return jsonb_build_object('outcome', 'missing'); end if;
  if was <> 'submitted' then return jsonb_build_object('outcome', 'sent'); end if;
  if p_kind = 'campaign' and p_status = 'approved' and not exists (select from tendlc_brands where tenant_id = p_tenant and status = 'approved') then return jsonb_build_object('outcome', 'brand'); end if;
  if p_kind = 'brand' then update tendlc_brands set status = p_status, reason = case when p_status = 'rejected' then trim(p_reason) end where tenant_id = p_tenant;
  else update tendlc_campaigns set status = p_status, reason = case when p_status = 'rejected' then trim(p_reason) end where id = p_id; end if;
  insert into tendlc_events (tenant_id, campaign_id, status, note, by_user, by_operator) values (p_tenant, case when p_kind = 'campaign' then p_id end, p_status, nullif(trim(p_note), ''), p_by, true);
  perform desk_log(p_by, p_tenant, 'tendlc_status_changed', jsonb_strip_nulls(jsonb_build_object('kind', p_kind, 'id', p_id, 'status', p_status, 'was', was, 'reason', case when p_status = 'rejected' then trim(p_reason) end)));
  return jsonb_build_object('outcome', 'ok'); end $$;

revoke all on function tendlc_guard, tendlc_history, desk_tendlc, desk_tendlc_company, desk_tendlc_status from public;
grant execute on function desk_tendlc, desk_tendlc_company, desk_tendlc_status to switchyard_app;
