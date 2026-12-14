-- Contacts, notes, callbacks and call lists behind the main interface.
alter table contacts add column email text not null default '', add column city text not null default '', add column state text not null default '',
  add column move_from text not null default '', add column move_to text not null default '', add column move_date date, add column size text not null default '',
  add column stage text not null default 'New' check (stage in ('New','Quoted','Booked','Lost')), add column source text not null default '',
  add column owner_id uuid, add column notes text not null default '', add column created_at timestamptz not null default now(),
  add constraint contacts_tenant_id unique (tenant_id, id), add constraint contacts_owner foreign key (tenant_id, owner_id) references users (tenant_id, id);
create table contact_notes (id uuid primary key default gen_random_uuid(), tenant_id uuid not null, contact_id uuid not null, user_id uuid, body text not null, at timestamptz not null default now(),
  foreign key (tenant_id, contact_id) references contacts (tenant_id, id) on delete cascade);
create index contact_notes_at on contact_notes (tenant_id, at desc);
create table callbacks (id uuid primary key default gen_random_uuid(), tenant_id uuid not null, contact_id uuid not null, department_id uuid, reason text not null check (reason in ('missed','abandoned','voicemail')),
  at timestamptz not null default now(), owner_id uuid, attempts int not null default 0, done_at timestamptz,
  foreign key (tenant_id, contact_id) references contacts (tenant_id, id) on delete cascade, foreign key (tenant_id, owner_id) references users (tenant_id, id));
-- One open callback per customer, however many times they tried.
create unique index callbacks_open on callbacks (tenant_id, contact_id) where done_at is null;
create table call_lists (id uuid primary key default gen_random_uuid(), tenant_id uuid not null references tenants, name text not null, script text not null default '', created_at timestamptz not null default now(), unique (tenant_id, id));
create table call_list_items (tenant_id uuid not null, list_id uuid not null, contact_id uuid not null, position int not null, done boolean not null default false, primary key (list_id, contact_id),
  foreign key (tenant_id, list_id) references call_lists (tenant_id, id) on delete cascade, foreign key (tenant_id, contact_id) references contacts (tenant_id, id) on delete cascade);

do $$ declare t text; begin
  foreach t in array array['contact_notes','callbacks','call_lists','call_list_items'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  end loop;
end $$;
grant select, insert on contact_notes, call_lists to switchyard_app;
grant select, insert, update on callbacks, call_list_items to switchyard_app;
grant delete on dnc_entries to switchyard_app;

-- Give every number that already called a contact card.
insert into contacts (tenant_id, name, phone) select distinct tenant_id, case customer when 'anonymous' then 'Hidden number' else regexp_replace(customer, '^\+1(\d{3})(\d{3})(\d{4})$', '(\1) \2-\3') end, customer from calls on conflict do nothing;
