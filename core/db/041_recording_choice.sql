-- Recording is chosen per department and per office. Default on, so nothing changes until someone switches it off.
alter table departments add column record boolean not null default true;
alter table offices add column record boolean not null default true;
-- What was decided for each call, so the call card can say "Not recorded" and not look like a lost recording.
alter table calls add column record boolean not null default true;
grant update (record) on departments, calls to switchyard_app;
