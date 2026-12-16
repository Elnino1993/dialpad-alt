-- Mail about missed calls and voicemails. Everyone switches it for themselves in My settings; the cap of 20 an hour is kept in the service's memory.
alter table users add column mail_missed boolean not null default true;
grant update (mail_missed) on users to switchyard_app;
