-- Moving numbers in: the company fills a request, signs the letter of authorisation, uploads its latest bill and sends it; staff of the service work the queue.
-- The company reads and writes its own rows, and only while the request is a draft; after that it can only cancel. Staff go through the functions below.
create table port_requests (
  id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants,
  numbers text[] not null default '{}' check (cardinality(numbers) <= 100 and (cardinality(numbers) = 0 or array_to_string(numbers, ',') ~ '^\+1[2-9][0-9]{9}(,\+1[2-9][0-9]{9})*$')),
  carrier text not null default '', account_number text not null default '', pin_encrypted text, -- sealed with the server's key; never sent in a list
  authorized_name text not null default '', service_address jsonb not null default '{}',
  loa_name text, loa_signed_at timestamptz, loa_ip text,
  bill_file text, bill_type text check (bill_type in ('application/pdf', 'image/png', 'image/jpeg')), -- the path under the recordings root: porting/<company>/<random>.<ext>
  status text not null default 'draft' check (status in ('draft', 'submitted', 'sent', 'scheduled', 'done', 'rejected', 'cancelled')),
  foc_date date, reason text, notes text not null default '',
  created_by uuid references users on delete set null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (status <> 'rejected' or reason is not null), check (status <> 'scheduled' or foc_date is not null));
create index port_requests_tenant on port_requests (tenant_id, created_at desc);
create index port_requests_status on port_requests (status, updated_at desc);
alter table port_requests enable row level security;
create policy tenant on port_requests using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on port_requests to switchyard_app;
grant update (numbers, carrier, account_number, pin_encrypted, authorized_name, service_address, loa_name, loa_signed_at, loa_ip, bill_file, bill_type, notes, status) on port_requests to switchyard_app;

-- The app's role edits a draft and moves it to submitted or cancelled, and cancels a submitted one; everything else is for staff. Runs as the caller, so the desk functions below pass.
create function port_requests_guard() returns trigger language plpgsql set search_path = public, pg_temp as $$ begin
  if current_user = 'switchyard_app' then
    if tg_op = 'INSERT' and new.status <> 'draft' then raise exception 'a new request starts as a draft' using errcode = '42501'; end if;
    if tg_op = 'UPDATE' and new.status is distinct from old.status and not (old.status = 'draft' and new.status in ('submitted', 'cancelled') or old.status = 'submitted' and new.status = 'cancelled') then raise exception 'not for the company' using errcode = '42501'; end if;
    if tg_op = 'UPDATE' and old.status <> 'draft' and (new.numbers, new.carrier, new.account_number, new.pin_encrypted, new.authorized_name, new.service_address, new.loa_name, new.loa_signed_at, new.loa_ip, new.bill_file, new.bill_type, new.notes)
      is distinct from (old.numbers, old.carrier, old.account_number, old.pin_encrypted, old.authorized_name, old.service_address, old.loa_name, old.loa_signed_at, old.loa_ip, old.bill_file, old.bill_type, old.notes) then raise exception 'only a draft can be changed' using errcode = '42501'; end if;
  end if;
  new.updated_at := now(); return new; end $$;
create trigger port_requests_guard before insert or update on port_requests for each row execute function port_requests_guard();

-- What happened to a request, in order: every status, by whom, with the note staff wrote. The company adds its own steps; staff steps come from the functions below.
create table port_events (id bigint generated always as identity primary key, tenant_id uuid not null references tenants, request_id uuid not null references port_requests, status text not null, note text,
  by_user uuid references users on delete set null, by_operator boolean not null default false, at timestamptz not null default now());
create index port_events_request on port_events (request_id, id);
alter table port_events enable row level security;
create policy tenant on port_events using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select on port_events to switchyard_app;
grant insert (tenant_id, request_id, status, note, by_user) on port_events to switchyard_app;

-- Leaving: the number the company gives its next carrier, made once, and the PIN the owner sets for that, sealed.
-- From a sequence, so two companies never get the same one and a sign-up never fails on it; multiplied by a number that shares no factor with 10^8, so the numbers do not count up visibly.
create sequence tenant_account_seq;
create function tenant_account_number() returns text language sql security definer set search_path = public, pg_temp as
  $$ select 'SY' || lpad(((nextval('tenant_account_seq') * 48271) % 100000000)::text, 8, '0') $$;
revoke all on function tenant_account_number from public;
grant execute on function tenant_account_number to switchyard_app;
alter table tenants add column account_number text not null default tenant_account_number(), add column portout_pin text;
alter table tenants add constraint tenants_account_number unique (account_number);
grant update (portout_pin) on tenants to switchyard_app;

-- The queue for staff (owner, support): every request a company has sent, never drafts, never the PIN.
create function desk_ports(p_by uuid, p_status text) returns table (id uuid, tenant_id uuid, company text, numbers text[], carrier text, status text, foc_date text, created_at timestamptz, updated_at timestamptz, submitted_at timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); return query
  select r.id, r.tenant_id, t.name, r.numbers, r.carrier, r.status, to_char(r.foc_date, 'YYYY-MM-DD'), r.created_at, r.updated_at, (select max(e.at) from port_events e where e.request_id = r.id and e.status = 'submitted')
  from port_requests r join tenants t on t.id = r.tenant_id where r.status <> 'draft' and (p_status is null or r.status = p_status)
  order by r.status in ('submitted', 'sent', 'scheduled') desc, r.updated_at desc limit 500; end $$;

-- One request with everything staff need to send it on, except the PIN, and its history.
create function desk_port(p_by uuid, p_id uuid) returns table (id uuid, tenant_id uuid, company text, numbers text[], carrier text, account_number text, authorized_name text, service_address jsonb, loa_name text, loa_signed_at timestamptz, loa_ip text,
  bill_type text, status text, foc_date text, reason text, notes text, created_at timestamptz, updated_at timestamptz, has_pin boolean, has_bill boolean, events jsonb)
  language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); return query
  select r.id, r.tenant_id, t.name, r.numbers, r.carrier, r.account_number, r.authorized_name, r.service_address, r.loa_name, r.loa_signed_at, r.loa_ip, r.bill_type, r.status, to_char(r.foc_date, 'YYYY-MM-DD'), r.reason, r.notes, r.created_at, r.updated_at,
    r.pin_encrypted is not null, r.bill_file is not null,
    coalesce((select jsonb_agg(jsonb_build_object('status', e.status, 'note', e.note, 'at', e.at, 'who', case when e.by_operator then coalesce(u.email, 'Staff') else coalesce(u.name, 'Removed person') end, 'staff', e.by_operator) order by e.id)
      from port_events e left join users u on u.id = e.by_user where e.request_id = r.id), '[]')
  from port_requests r join tenants t on t.id = r.tenant_id where r.id = p_id and r.status <> 'draft'; end $$;

-- The sealed PIN, for a person of staff who asked for it on purpose. The look is written to both journals.
create function desk_port_pin(p_by uuid, p_id uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare r port_requests; begin
  perform desk_check_role(p_by, '{owner,support}');
  select * into r from port_requests where id = p_id and status <> 'draft'; if not found then return null; end if;
  perform desk_log(p_by, r.tenant_id, 'port_pin_shown', jsonb_build_object('request', r.id)); return coalesce(r.pin_encrypted, ''); end $$;

-- Where the bill lies, for staff. Written to both journals.
create function desk_port_bill(p_by uuid, p_id uuid) returns table (bill_file text, bill_type text) language plpgsql security definer set search_path = public, pg_temp as $$ declare r port_requests; begin
  perform desk_check_role(p_by, '{owner,support}');
  select * into r from port_requests where port_requests.id = p_id and status <> 'draft' and port_requests.bill_file is not null; if not found then return; end if;
  perform desk_log(p_by, r.tenant_id, 'port_bill_opened', jsonb_build_object('request', r.id)); return query select r.bill_file, r.bill_type; end $$;

-- Staff move a sent request on. A date is needed to schedule and a reason to reject; the same status again only adds a note or a new date. Done, rejected and cancelled are final.
-- Answers 'missing', 'final', 'date', 'reason' or 'same' (nothing new), or 'ok' with what the mail needs.
create function desk_port_status(p_by uuid, p_id uuid, p_status text, p_foc date, p_reason text, p_note text) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$ declare r port_requests; begin
  perform desk_check_role(p_by, '{owner,support}');
  if p_status not in ('sent', 'scheduled', 'done', 'rejected', 'cancelled') then raise exception 'not a status staff set' using errcode = '22023'; end if;
  select * into r from port_requests where id = p_id and status <> 'draft' for update; if not found then return jsonb_build_object('outcome', 'missing'); end if;
  if r.status in ('done', 'rejected', 'cancelled') then return jsonb_build_object('outcome', 'final'); end if;
  if p_status = 'scheduled' and coalesce(p_foc, r.foc_date) is null then return jsonb_build_object('outcome', 'date'); end if;
  if p_status = 'rejected' and nullif(trim(p_reason), '') is null then return jsonb_build_object('outcome', 'reason'); end if;
  if p_status = r.status and (p_foc is null or p_foc = r.foc_date) and nullif(trim(p_note), '') is null then return jsonb_build_object('outcome', 'same'); end if;
  update port_requests set status = p_status, foc_date = coalesce(p_foc, foc_date), reason = case when p_status = 'rejected' then trim(p_reason) else reason end where id = p_id;
  insert into port_events (tenant_id, request_id, status, note, by_user, by_operator) values (r.tenant_id, r.id, p_status, nullif(trim(p_note), ''), p_by, true);
  perform desk_log(p_by, r.tenant_id, 'port_status_changed', jsonb_strip_nulls(jsonb_build_object('request', r.id, 'status', p_status, 'was', r.status, 'focDate', p_foc, 'reason', case when p_status = 'rejected' then trim(p_reason) end)));
  return jsonb_build_object('outcome', 'ok', 'tenant', r.tenant_id, 'was', r.status, 'numbers', r.numbers); end $$;

-- Another carrier asks to take a company's numbers: staff check the account number and get the sealed PIN to compare; desk_port_out_result then writes whether it matched to both journals.
-- After 5 wrong PINs for one company within an hour no PIN is handed out (locked), and that refusal is written too.
create function desk_port_out(p_by uuid, p_account text) returns table (tenant_id uuid, company text, pin text, locked boolean) language plpgsql security definer set search_path = public, pg_temp as $$ declare t tenants; begin
  perform desk_check_role(p_by, '{owner,support}');
  select * into t from tenants where upper(account_number) = upper(trim(p_account)); if not found then return; end if;
  if (select count(*) from audit_log a where a.tenant_id = t.id and a.action = 'port_out_checked' and a.detail->>'match' = 'false' and a.at > now() - interval '1 hour') >= 5 then
    perform desk_log(p_by, t.id, 'port_out_locked', '{}'); return query select t.id, t.name, null::text, true; return; end if;
  return query select t.id, t.name, t.portout_pin, false; end $$;
create function desk_port_out_result(p_by uuid, p_tenant uuid, p_match boolean) returns void language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform desk_check_role(p_by, '{owner,support}'); perform desk_log(p_by, p_tenant, 'port_out_checked', jsonb_build_object('match', p_match)); end $$;

revoke all on function port_requests_guard, desk_ports, desk_port, desk_port_pin, desk_port_bill, desk_port_status, desk_port_out, desk_port_out_result from public;
grant execute on function desk_ports, desk_port, desk_port_pin, desk_port_bill, desk_port_status, desk_port_out, desk_port_out_result to switchyard_app;
