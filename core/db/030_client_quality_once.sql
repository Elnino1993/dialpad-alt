-- The browser reports its own view of a call once.
create unique index call_quality_client_once on call_quality (call_id) where side = 'client';
