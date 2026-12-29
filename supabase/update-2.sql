-- Adds gyms, trained together, intensity, a shared streak badge and profile pictures.
-- Run after update-1.sql on an older database. New projects only need setup.sql.
begin;

-- Gyms: one shared list that either of you can add to.
create table public.gyms (
  id uuid primary key default gen_random_uuid(),
  created_by uuid default auth.uid() references public.profiles(id) on delete set null,
  name text not null check (char_length(btrim(name)) between 1 and 40),
  created_at timestamptz not null default now()
);
create unique index gym_names on public.gyms (lower(btrim(name)));

alter table public.workouts
  add column gym_id uuid references public.gyms(id) on delete set null,
  add column intensity text check (intensity in ('CHILLING', 'maintenance', 'light weight baby')),
  add column together boolean not null default false;

-- The streak badge: the newest approved one is in use. Whoever didn't upload it decides.
create table public.badges (
  id uuid primary key default gen_random_uuid(),
  created_by uuid default auth.uid() references public.profiles(id) on delete set null,
  image_path text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references public.profiles(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index one_pending_badge on public.badges (status) where status = 'pending';

create function public.review_badge(target uuid, approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  if approve is null then raise exception 'Choose approve or reject.'; end if;
  update public.badges
    set status = case when approve then 'approved' else 'rejected' end, reviewed_by = auth.uid(), decided_at = now()
    where id = target and status = 'pending' and created_by is distinct from auth.uid();
  if not found then raise exception 'That badge is already reviewed, or it is your own.'; end if;
end $$;

alter table public.profiles
  add column avatar_path text,
  add constraint own_avatar check (avatar_path is null or starts_with(avatar_path, id::text || '/')),
  add constraint real_name check (char_length(btrim(display_name)) > 0);

alter table public.gyms enable row level security;
alter table public.badges enable row level security;
revoke all on public.gyms, public.badges from public, anon, authenticated;
grant select, delete on public.gyms, public.badges to authenticated;
grant insert (name) on public.gyms to authenticated;
grant insert (image_path) on public.badges to authenticated;
grant insert (gym_id, intensity, together), update (gym_id, intensity, together) on public.workouts to authenticated;
grant update (display_name, avatar_path) on public.profiles to authenticated;

create policy "members read" on public.gyms for select to authenticated using (private.is_approved());
create policy "members add" on public.gyms for insert to authenticated
  with check (created_by = auth.uid() and private.is_approved());
create policy "delete own" on public.gyms for delete to authenticated
  using (created_by = auth.uid() and private.is_approved());

create policy "members read" on public.badges for select to authenticated using (private.is_approved());
create policy "suggest" on public.badges for insert to authenticated
  with check (created_by = auth.uid() and private.is_approved() and starts_with(image_path, auth.uid()::text || '/'));
create policy "withdraw own" on public.badges for delete to authenticated
  using (created_by = auth.uid() and status = 'pending' and private.is_approved());

create policy "edit own" on public.profiles for update to authenticated
  using (id = auth.uid() and private.is_approved()) with check (id = auth.uid());

revoke execute on function public.review_badge(uuid, boolean) from public, anon;
grant execute on function public.review_badge(uuid, boolean) to authenticated;

commit;
