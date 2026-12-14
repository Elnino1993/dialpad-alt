-- Transfers: the second part of a call is its own row, so each person keeps their own history, outcome and statistics.
alter table calls add column transferred_from uuid, add constraint calls_transferred foreign key (tenant_id, transferred_from) references calls (tenant_id, id);
alter table tenants add column drop_text text not null default '';
grant update (drop_text) on tenants to switchyard_app;
