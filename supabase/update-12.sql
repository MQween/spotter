-- Gym locations, and a gym type for each person. Run after update-11.sql on an older database.
begin;

-- A gym's name can have a second part, its location. Whoever added the gym can change both.
alter table public.gyms add column location text check (char_length(btrim(location)) between 1 and 60);
drop index public.gym_names;
create unique index gym_names on public.gyms (lower(btrim(name)), lower(btrim(coalesce(location, ''))));

-- Everyone sets their own type for a gym. No row means it isn't set, and the app then goes by the
-- other person: their home gym is away for you. The names and drawings are in app.js.
create table public.gym_types (
  gym_id uuid not null references public.gyms(id) on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  type text check (type ~ '^[a-z]{1,20}$'),
  primary key (gym_id, user_id)
);
insert into public.gym_types (gym_id, user_id, type)
  select id, created_by, icon from public.gyms where icon is not null and created_by is not null;
alter table public.gyms drop column icon;
alter policy "change own symbol" on public.gyms rename to "edit own";
grant insert (location), update (name, location) on public.gyms to authenticated;

alter table public.gym_types enable row level security;
revoke all on public.gym_types from public, anon, authenticated;
grant select, insert (gym_id, type), update (gym_id, type) on public.gym_types to authenticated;
create policy "members read" on public.gym_types for select to authenticated using (private.is_approved());
create policy "set own" on public.gym_types for insert to authenticated
  with check (user_id = auth.uid() and private.is_approved());
create policy "change own" on public.gym_types for update to authenticated
  using (user_id = auth.uid() and private.is_approved()) with check (user_id = auth.uid());

commit;
