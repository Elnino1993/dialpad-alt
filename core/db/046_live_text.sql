-- Live text during calls: each company switches it on. Off by default, and the server must allow it too (LIVE_TEXT=1).
alter table tenants add column live_text boolean not null default false;
grant update (live_text) on tenants to switchyard_app;
