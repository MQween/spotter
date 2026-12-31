-- Adds At home and Park. Run after update-12.sql on an older database.
begin;

-- Places that are always there for everyone. Nobody made them, so nobody can rename or delete them.
-- The value picks the symbol in app.js.
alter table public.gyms add column builtin text check (builtin ~ '^[a-z]{1,20}$');
insert into public.gyms (name, builtin, created_by) values ('At home', 'bed', null), ('Park', 'tree', null);

commit;
