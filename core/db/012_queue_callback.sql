-- Keep the place in line without staying on the phone, send area codes to their own department, and show the company's name and logo.
alter table departments add column offer_callback boolean not null default true, add column areas jsonb not null default '[]'; -- [{"codes":["305","786"],"deptId":"..."}]
grant update (offer_callback, areas) on departments to switchyard_app;
alter table calls drop constraint calls_status_check, add constraint calls_status_check check (status in ('active','answered','missed','abandoned','voicemail','callback','no-answer','busy','failed','cancelled','interrupted'));
alter table callbacks drop constraint callbacks_reason_check, add constraint callbacks_reason_check check (reason in ('missed','abandoned','voicemail','callback'));
alter table tenants add column logo bytea check (octet_length(logo) <= 150000);
grant update (name, logo) on tenants to switchyard_app;
