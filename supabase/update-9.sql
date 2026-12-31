-- The flame as a badge, and titles with a look and an unlock length. Run after update-8.sql on an older database.
begin;

-- A badge without a picture is the flame, so you can agree to go back to it.
alter table public.badges alter column image_path drop not null;
drop policy "suggest" on public.badges;
create policy "suggest" on public.badges for insert to authenticated
  with check (created_by = auth.uid() and private.is_approved() and (image_path is null or starts_with(image_path, auth.uid()::text || '/')));

-- Titles can have their own look (a class in style.css) and unlock at a streak length.
-- Once your best streak has reached it, the title stays yours.
alter table public.titles
  add column look text check (look ~ '^[a-z]+$'),
  add column min_days integer not null default 0 check (min_days >= 0);
create function private.check_title() returns trigger
language plpgsql security definer set search_path = '' as $$
declare need integer;
begin
  if new.title_id is not null and new.title_id is distinct from old.title_id then
    select min_days into need from public.titles where id = new.title_id;
    if need > 0 and (private.streak(new.id) ->> 'best')::int < need then
      raise exception 'That title unlocks at a %-day streak.', need;
    end if;
  end if;
  return new;
end $$;
create trigger check_title before update of title_id on public.profiles
  for each row execute function private.check_title();
insert into public.titles (name, look) values ('Locked In', 'locked');
revoke execute on function private.check_title() from public, anon, authenticated;

commit;
