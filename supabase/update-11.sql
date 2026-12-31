-- Adds symbols to gyms. Run after update-10.sql on an older database.
begin;

-- An optional symbol before a gym's name. The drawings are in app.js; unknown ones just don't show.
alter table public.gyms add column icon text check (icon ~ '^[a-z]{1,20}$');
grant insert (icon), update (icon) on public.gyms to authenticated;
create policy "change own symbol" on public.gyms for update to authenticated
  using (created_by = auth.uid() and private.is_approved()) with check (created_by = auth.uid());

commit;
