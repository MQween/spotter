-- Spotter: full database setup.
-- Paste into Supabase > SQL Editor and run once on a new project.
-- It runs as one transaction: if anything fails, nothing is changed.

begin;

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- ---------- Settings ----------

-- Raise this number to let more people in later.
create function private.max_members() returns int
language sql immutable set search_path = '' as $$ select 2 $$;

-- Every date rule uses UK time, so a phone's clock can't change it.
create function private.today() returns date
language sql stable set search_path = '' as $$ select (now() at time zone 'Europe/London')::date $$;

-- Night owls: until 2:30 am UK time the day before yesterday is still open.
create function private.is_late_night() returns boolean
language sql stable set search_path = '' as $$ select (now() at time zone 'Europe/London')::time <= time '02:30' $$;

-- The oldest day that can be logged right now.
create function private.earliest_log() returns date
language sql stable set search_path = '' as $$
  select private.today() - case when private.is_late_night() then 2 else 1 end
$$;
-- Seconds until that extra day closes, or null when it isn't open. Drives the countdown.
create function private.log_closes_in() returns integer
language sql stable set search_path = '' as $$
  select case when private.is_late_night() then greatest(0, ceil(extract(epoch from time '02:30' - (now() at time zone 'Europe/London')::time)))::int end
$$;

-- ---------- Tables ----------

-- One row per login (primary key), so nobody can be approved twice.
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 30),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  is_owner boolean not null default false,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create unique index only_one_owner on public.profiles (is_owner) where is_owner;

create table public.workouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  workout_date date not null,
  title text not null check (char_length(btrim(title)) between 1 and 80),
  category text not null check (category in
    ('Push', 'Pull', 'Legs', 'Upper Body', 'Lower Body', 'Full Body', 'Arms', 'Other')),
  note text check (char_length(note) <= 500),
  photos text[] not null default '{}' check (cardinality(photos) <= 4),
  created_at timestamptz not null default now()
);
create index workouts_by_day on public.workouts (user_id, workout_date);

create table public.stickers (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 24),
  image_path text not null,
  created_at timestamptz not null default now()
);

create table public.reactions (
  id uuid primary key default gen_random_uuid(),
  workout_id uuid not null references public.workouts(id) on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  sticker_id uuid not null references public.stickers(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (workout_id, user_id, sticker_id)
);

create table public.revivals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  last_active date not null,          -- last active day before the streak died
  revive_date date not null,          -- the day the push-ups were done
  proof_path text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index one_pending_revival on public.revivals (user_id) where status = 'pending';

-- ---------- Accounts and approval ----------

create function private.is_approved() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and status = 'approved')
$$;

create function private.is_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and is_owner)
$$;

-- The first account ever made becomes the owner. Everyone after waits for approval.
create function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare first_user boolean;
begin
  perform pg_advisory_xact_lock(720001);
  first_user := not exists (select 1 from public.profiles);
  insert into public.profiles (id, display_name, status, is_owner, decided_at)
  values (
    new.id,
    coalesce(nullif(left(btrim(new.raw_user_meta_data ->> 'display_name'), 30), ''), 'No name'),
    case when first_user then 'approved' else 'pending' end,
    first_user,
    case when first_user then now() end
  );
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
for each row execute function private.handle_new_user();

-- Owner only: everyone else's account, with the email so the owner can tell who it is.
create function public.list_accounts()
returns table (id uuid, display_name text, email text, verified boolean, status text, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'Only the owner can see accounts.'; end if;
  return query
    select p.id, p.display_name, u.email::text, u.email_confirmed_at is not null, p.status, p.created_at
    from public.profiles p join auth.users u on u.id = p.id
    where not p.is_owner order by p.created_at;
end $$;

-- Safe to call twice: the second call changes nothing.
create function public.decide_account(target uuid, approve boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare
  current_status text;
  wanted text := case when approve then 'approved' else 'rejected' end;
begin
  if not private.is_owner() then raise exception 'Only the owner can approve people.'; end if;
  if approve is null then raise exception 'Choose approve or reject.'; end if;
  if target = auth.uid() then raise exception 'You cannot change your own access.'; end if;
  perform pg_advisory_xact_lock(720001);
  select status into current_status from public.profiles where id = target;
  if not found then raise exception 'That account no longer exists.'; end if;
  if current_status = wanted then return wanted; end if;
  if approve and (select count(*) from public.profiles where status = 'approved') >= private.max_members() then
    raise exception 'The group is full. Remove someone before approving another person.';
  end if;
  update public.profiles set status = wanted, decided_at = now() where id = target;
  return wanted;
end $$;

-- ---------- Workout rules ----------

create function private.check_workout() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.workout_date > private.today() or new.workout_date < private.earliest_log() then
      raise exception 'You can only log today or yesterday. The day before that closes at 2:30 am.';
    end if;
    new.created_at := now();
  end if;
  if exists (select 1 from unnest(new.photos) p where p is null or not starts_with(p, new.user_id::text || '/')) then
    raise exception 'A photo does not belong to this account.';
  end if;
  return new;
end $$;

create trigger check_workout before insert or update on public.workouts
for each row execute function private.check_workout();

-- ---------- Streaks ----------
-- Two rest days in a row are fine and count towards the streak. Three kill it.
-- An approved revival counts as an active day and bridges the gap; only the two
-- allowed rest days inside that gap are counted.

create function private.active_days(member uuid) returns setof date
language sql stable security definer set search_path = '' as $$
  select workout_date from public.workouts where user_id = member
  union
  select revive_date from public.revivals where user_id = member and status = 'approved'
  order by 1
$$;

create function private.streak(member uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  t date := private.today();
  d date; prev date;
  run int := 0; best int := 0; missed int; cur int := 0;
  state text := 'none';
  lost_day date; lost_len int; pending boolean;
  early boolean := false; late boolean := false; spent boolean := false; -- recoveries this streak has used
begin
  for d in select * from private.active_days(member) loop
    if prev is not null and (d - prev <= 3 or exists (
      select 1 from public.revivals r
      where r.user_id = member and r.status = 'approved' and r.last_active = prev and r.revive_date >= d - 3
    )) then
      -- Longer gaps were bridged by push-ups. One of those before the streak reaches 5, and one after.
      if d - prev > 3 then
        if run + 2 < 5 then early := true; else late := true; end if;
      end if;
      run := run + least(d - prev, 3);
    else
      if prev is not null then best := greatest(best, run + 2); end if; -- the two rest days before it died counted
      run := 1; early := false; late := false;
    end if;
    best := greatest(best, run);
    -- Died within the last 48 hours: today is the first or second day after the third miss.
    if d in (t - 4, t - 5) then
      lost_day := d; lost_len := run + 2;
      spent := case when lost_len < 5 then early else late end;
    end if;
    prev := d;
  end loop;

  if prev is not null then
    missed := t - 1 - prev;
    if missed >= 3 then
      state := 'broken';
      best := greatest(best, run + 2);
    else
      state := case when prev = t then 'done' else 'alive' end;
      cur := run + greatest(missed, 0);
      best := greatest(best, cur);
    end if;
  end if;

  if lost_day is not null and exists (
    select 1 from private.active_days(member) a where a > lost_day and a <= lost_day + 3
  ) then lost_day := null; end if;

  select exists (select 1 from public.revivals where user_id = member and status = 'pending') into pending;

  return jsonb_build_object(
    'state', state, 'current', cur, 'best', best,
    'rest_used', case when state = 'alive' then greatest(missed, 0) else 0 end,
    'train_by', case when state in ('alive', 'done') then prev + 3 end,
    'pending', pending,
    'can_revive', lost_day is not null and not pending and not spent,
    'recovery_used', lost_day is not null and spent,
    'lost_day', lost_day, 'lost_length', lost_len,
    'revive_by', lost_day + 5
  );
end $$;

create function public.get_board() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t date := private.today();
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  return jsonb_build_object('today', t, 'earliest', private.earliest_log(), 'closes_in', private.log_closes_in(), 'members', (
    select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.display_name, 'streak', private.streak(p.id),
      'days', (
        select jsonb_agg(jsonb_build_object(
          'date', g.d::date,
          'category', (select w.category from public.workouts w
                       where w.user_id = p.id and w.workout_date = g.d::date order by w.created_at desc limit 1),
          'revived', exists (select 1 from public.revivals r
                       where r.user_id = p.id and r.status = 'approved' and r.revive_date = g.d::date)
        ) order by g.d)
        from generate_series(t - 13, t, interval '1 day') g(d))
    ) order by (p.id = auth.uid()) desc, p.created_at)
    from public.profiles p where p.status = 'approved'));
end $$;

create function public.submit_revival(proof text) returns void
language plpgsql security definer set search_path = '' as $$
declare s jsonb;
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  perform pg_advisory_xact_lock(720002, hashtext(auth.uid()::text));
  s := private.streak(auth.uid());
  if (s ->> 'pending')::boolean then raise exception 'Your last push-up proof is still waiting for review.'; end if;
  if not (s ->> 'can_revive')::boolean then
    raise exception 'There is no streak to revive. You get 48 hours after it dies, once before the streak reaches 5 days and once after.';
  end if;
  if proof is null or not starts_with(proof, auth.uid()::text || '/') or not exists (
    select 1 from storage.objects where bucket_id = 'media' and name = proof
  ) then raise exception 'Upload a photo or video first.'; end if;
  insert into public.revivals (user_id, last_active, revive_date, proof_path)
  values (auth.uid(), (s ->> 'lost_day')::date, private.today(), proof);
end $$;

create function public.review_revival(target uuid, approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  if approve is null then raise exception 'Choose approve or reject.'; end if;
  update public.revivals
    set status = case when approve then 'approved' else 'rejected' end, reviewed_by = auth.uid()
    where id = target and status = 'pending' and user_id <> auth.uid();
  if not found then raise exception 'That one is already reviewed, or it is your own.'; end if;
end $$;

-- ---------- Who can do what ----------

alter table public.profiles enable row level security;
alter table public.workouts enable row level security;
alter table public.stickers enable row level security;
alter table public.reactions enable row level security;
alter table public.revivals enable row level security;

revoke all on public.profiles, public.workouts, public.stickers, public.reactions, public.revivals
  from public, anon, authenticated;
grant select on public.profiles, public.workouts, public.stickers, public.reactions, public.revivals to authenticated;
grant insert (id, workout_date, title, category, note, photos) on public.workouts to authenticated;
grant update (title, category, note) on public.workouts to authenticated;
grant insert (name, image_path) on public.stickers to authenticated;
grant insert (workout_id, sticker_id) on public.reactions to authenticated;
grant delete on public.workouts, public.stickers, public.reactions to authenticated;

create policy "own profile, or approved members" on public.profiles for select to authenticated
  using (id = auth.uid() or (status = 'approved' and private.is_approved()));

create policy "members read" on public.workouts for select to authenticated using (private.is_approved());
create policy "add own" on public.workouts for insert to authenticated
  with check (user_id = auth.uid() and private.is_approved());
create policy "edit own" on public.workouts for update to authenticated
  using (user_id = auth.uid() and private.is_approved()) with check (user_id = auth.uid());
create policy "delete own" on public.workouts for delete to authenticated
  using (user_id = auth.uid() and private.is_approved());

create policy "members read" on public.stickers for select to authenticated using (private.is_approved());
create policy "add own" on public.stickers for insert to authenticated
  with check (created_by = auth.uid() and private.is_approved() and starts_with(image_path, auth.uid()::text || '/'));
create policy "delete own" on public.stickers for delete to authenticated
  using (created_by = auth.uid() and private.is_approved());

create policy "members read" on public.reactions for select to authenticated using (private.is_approved());
create policy "react to others" on public.reactions for insert to authenticated
  with check (user_id = auth.uid() and private.is_approved()
    and exists (select 1 from public.workouts w where w.id = workout_id and w.user_id <> auth.uid()));
create policy "delete own" on public.reactions for delete to authenticated
  using (user_id = auth.uid() and private.is_approved());

create policy "members read" on public.revivals for select to authenticated using (private.is_approved());

revoke execute on all functions in schema private from public, anon, authenticated;
grant execute on function private.is_approved(), private.is_owner() to authenticated;
revoke execute on function public.list_accounts(), public.decide_account(uuid, boolean), public.get_board(),
  public.submit_revival(text), public.review_revival(uuid, boolean) from public, anon;
grant execute on function public.list_accounts(), public.decide_account(uuid, boolean), public.get_board(),
  public.submit_revival(text), public.review_revival(uuid, boolean) to authenticated;

-- ---------- Photo storage (private) ----------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 52428800, array[
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime', 'video/webm']);

create policy "spotter members read" on storage.objects for select to authenticated
  using (bucket_id = 'media' and private.is_approved());
create policy "spotter upload own" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and private.is_approved() and (storage.foldername(name))[1] = auth.uid()::text);
create policy "spotter delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and private.is_approved() and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------- Gyms, intensity, streak badge and profile pictures ----------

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
  add column intensity text check (intensity in ('Chilling!!', 'Maintenance', 'Light Weight Baby')),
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

-- A song from Spotify or SoundCloud. The app looks up its title and cover; the links can only point at those two.
alter table public.workouts
  add column song_url text check (char_length(song_url) <= 300 and song_url ~ '^https://(open\.spotify\.com|((www|m|on)\.)?soundcloud\.com)/[^\s]+$'),
  add column song_title text check (char_length(btrim(song_title)) between 1 and 200),
  add column song_image text check (char_length(song_image) <= 500 and song_image ~ '^https://([a-z0-9-]+\.)*(spotifycdn\.com|scdn\.co|sndcdn\.com)/[^\s]+$'),
  add constraint whole_song check ((song_url is null) = (song_title is null) and (song_image is null or song_url is not null));
grant insert (song_url, song_title, song_image), update (song_url, song_title, song_image) on public.workouts to authenticated;

-- The song's artist.
alter table public.workouts
  add column song_artist text check (char_length(btrim(song_artist)) between 1 and 200),
  add constraint artist_needs_song check (song_artist is null or song_url is not null);
grant insert (song_artist), update (song_artist) on public.workouts to authenticated;

-- Titles: a fixed list, only changed here in the SQL Editor. Everyone picks their own.
create table public.titles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 40),
  created_at timestamptz not null default now()
);
create unique index title_names on public.titles (lower(btrim(name)));
alter table public.titles enable row level security;
revoke all on public.titles from public, anon, authenticated;
grant select on public.titles to authenticated;
create policy "members read" on public.titles for select to authenticated using (private.is_approved());

alter table public.profiles add column title_id uuid references public.titles(id) on delete set null;
grant update (title_id) on public.profiles to authenticated;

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
insert into public.titles (name, look, min_days) values ('Locked In', 'locked', 0), ('The Lion Sin of Pride', 'lion', 60);
revoke execute on function private.check_title() from public, anon, authenticated;

-- An optional symbol before a gym's name. The drawings are in app.js; unknown ones just don't show.
alter table public.gyms add column icon text check (icon ~ '^[a-z]{1,20}$');
grant insert (icon), update (icon) on public.gyms to authenticated;
create policy "change own symbol" on public.gyms for update to authenticated
  using (created_by = auth.uid() and private.is_approved()) with check (created_by = auth.uid());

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

-- Places that are always there for everyone. Nobody made them, so nobody can rename or delete them.
-- The value picks the symbol in app.js.
alter table public.gyms add column builtin text check (builtin ~ '^[a-z]{1,20}$');
insert into public.gyms (name, builtin, created_by) values ('At home', 'bed', null), ('Park', 'tree', null);

-- Bugs and ideas. You see your own, the owner sees them all and ticks them off.
create table public.feedback (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('Bug', 'Idea')),
  body text not null check (char_length(btrim(body)) between 1 and 1000),
  done boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.feedback enable row level security;
revoke all on public.feedback from public, anon, authenticated;
grant select, delete, insert (kind, body), update (done) on public.feedback to authenticated;
create policy "own or owner reads" on public.feedback for select to authenticated
  using (private.is_approved() and (user_id = auth.uid() or private.is_owner()));
create policy "members send" on public.feedback for insert to authenticated
  with check (user_id = auth.uid() and private.is_approved());
create policy "owner ticks off" on public.feedback for update to authenticated
  using (private.is_owner()) with check (private.is_owner());
create policy "own or owner deletes" on public.feedback for delete to authenticated
  using (private.is_approved() and (user_id = auth.uid() or private.is_owner()));

-- How much space the app takes up. Owner only.
create function public.app_health() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'Only the owner can see app health.'; end if;
  return (
    with files as (
      select (storage.foldername(name))[1] as person, coalesce((metadata->>'size')::bigint, 0) as bytes from storage.objects
    )
    select jsonb_build_object(
      'file_bytes', (select coalesce(sum(bytes), 0) from files),
      'files', (select count(*) from files),
      'db_bytes', pg_database_size(current_database()),
      'photo_workouts', (select count(*) from public.workouts where cardinality(photos) > 0),
      'people', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name,
          'bytes', (select coalesce(sum(bytes), 0) from files where person = p.id::text)) order by p.is_owner desc, p.display_name), '[]')
        from public.profiles p where p.status = 'approved')));
end $$;
revoke execute on function public.app_health() from public, anon;
grant execute on function public.app_health() to authenticated;

-- Three people, who don't all see each other. The owner sees everyone and everyone sees the owner.
-- Anyone else only sees each other once the owner links them.
create or replace function private.max_members() returns int
language sql immutable set search_path = '' as $$ select 3 $$;

create table public.links (
  a uuid not null references public.profiles(id) on delete cascade,
  b uuid not null references public.profiles(id) on delete cascade,
  primary key (a, b), check (a < b)
);

-- Two people approve each other's push-ups. Anyone added later needs no approval.
alter table public.profiles add column checks_pushups boolean not null default false;
update public.profiles set checks_pushups = true where status = 'approved';

create function private.can_see(person uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.is_approved() and (person = auth.uid() or private.is_owner() or exists (
    select 1 from public.profiles p where p.id = person and p.status = 'approved' and (p.is_owner or exists (
      select 1 from public.links l where l.a = least(person, auth.uid()) and l.b = greatest(person, auth.uid())))))
$$;
create function private.checks_pushups() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and status = 'approved' and checks_pushups)
$$;
-- Files of people you can see, and every reaction picture, because reactions are shared by everyone.
create function private.can_open(file text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles p where p.id::text = split_part(file, '/', 1) and private.can_see(p.id))
    or (private.is_approved() and exists (select 1 from public.stickers where image_path = file))
$$;
revoke execute on function private.can_see(uuid), private.checks_pushups(), private.can_open(text) from public, anon;
grant execute on function private.can_see(uuid), private.checks_pushups(), private.can_open(text) to authenticated;

alter table public.links enable row level security;
revoke all on public.links from public, anon, authenticated;
grant select, insert (a, b), delete on public.links to authenticated;
create policy "owner reads" on public.links for select to authenticated using (private.is_owner());
create policy "owner links" on public.links for insert to authenticated with check (private.is_owner());
create policy "owner unlinks" on public.links for delete to authenticated using (private.is_owner());

drop policy "own profile, or approved members" on public.profiles;
create policy "own profile, or people you see" on public.profiles for select to authenticated
  using (id = auth.uid() or (status = 'approved' and private.can_see(id)));
alter policy "members read" on public.workouts using (private.can_see(user_id));
-- Workouts you can't see are already left out of this, so their reactions are too.
alter policy "members read" on public.reactions using (exists (select 1 from public.workouts w where w.id = workout_id));
alter policy "members read" on public.revivals
  using (private.can_see(user_id) and (status = 'approved' or user_id = auth.uid() or private.checks_pushups()));
alter policy "members read" on public.gym_types using (private.can_see(user_id));
alter policy "members read" on public.gyms using (private.is_approved() and (created_by is null or private.can_see(created_by)
  or exists (select 1 from public.workouts w where w.gym_id = gyms.id)));
alter policy "spotter members read" on storage.objects using (bucket_id = 'media' and private.can_open(name));

-- Someone you can't see may have a gym with the same name, so names only clash among gyms you see.
drop index public.gym_names;
create function private.check_gym() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.gyms g where g.id <> new.id
    and lower(btrim(g.name)) = lower(btrim(new.name)) and lower(btrim(coalesce(g.location, ''))) = lower(btrim(coalesce(new.location, '')))
    and (auth.uid() is null or g.created_by is null or private.can_see(g.created_by))) then
    raise unique_violation using message = 'That gym is already on the list.';
  end if;
  return new;
end $$;
create trigger check_gym before insert or update of name, location on public.gyms
  for each row execute function private.check_gym();

-- Who you trained with: people in the app, and names you typed.
alter table public.workouts
  add column with_people uuid[] not null default '{}' check (cardinality(with_people) <= 10),
  add column with_names text[] not null default '{}' check (cardinality(with_names) <= 10);
update public.workouts w set with_people = array(select p.id from public.profiles p
  where p.status = 'approved' and p.id <> w.user_id order by p.is_owner desc, p.created_at limit 1) where together;
grant insert (with_people, with_names), update (with_people, with_names) on public.workouts to authenticated;
create function private.check_partners() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from unnest(new.with_names) n where n is null or char_length(btrim(n)) not between 1 and 30) then
    raise exception 'Names can be up to 30 characters.';
  end if;
  if auth.uid() is not null and exists (select 1 from unnest(new.with_people) p
    where p is null or p = new.user_id or ((tg_op = 'INSERT' or not p = any (old.with_people)) and not private.can_see(p))) then
    raise exception 'You can only pick people you can see.';
  end if;
  return new;
end $$;
create trigger check_partners before insert or update of with_people, with_names on public.workouts
  for each row execute function private.check_partners();

-- Extra names on someone's own log form, for training partners who don't use the app. Only they see them.
-- Added here in the SQL Editor.
create table public.companions (
  user_id uuid not null references public.profiles(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 30),
  primary key (user_id, name)
);
alter table public.companions enable row level security;
revoke all on public.companions from public, anon, authenticated;
grant select on public.companions to authenticated;
create policy "own only" on public.companions for select to authenticated using (user_id = auth.uid() and private.is_approved());

create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare first_user boolean;
begin
  perform pg_advisory_xact_lock(720001);
  first_user := not exists (select 1 from public.profiles);
  insert into public.profiles (id, display_name, status, is_owner, checks_pushups, decided_at)
  values (
    new.id,
    coalesce(nullif(left(btrim(new.raw_user_meta_data ->> 'display_name'), 30), ''), 'No name'),
    case when first_user then 'approved' else 'pending' end,
    first_user, first_user,
    case when first_user then now() end
  );
  return new;
end $$;

create or replace function public.decide_account(target uuid, approve boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare
  current_status text;
  wanted text := case when approve then 'approved' else 'rejected' end;
begin
  if not private.is_owner() then raise exception 'Only the owner can approve people.'; end if;
  if approve is null then raise exception 'Choose approve or reject.'; end if;
  if target = auth.uid() then raise exception 'You cannot change your own access.'; end if;
  perform pg_advisory_xact_lock(720001);
  select status into current_status from public.profiles where id = target;
  if not found then raise exception 'That account no longer exists.'; end if;
  if current_status = wanted then return wanted; end if;
  if approve and (select count(*) from public.profiles where status = 'approved') >= private.max_members() then
    raise exception 'The group is full. Remove someone before approving another person.';
  end if;
  -- The first person the owner lets in becomes the one who approves push-ups with them.
  update public.profiles set status = wanted, decided_at = now(),
    checks_pushups = checks_pushups or (approve and (select count(*) from public.profiles where checks_pushups) < 2)
    where id = target;
  return wanted;
end $$;

create or replace function public.get_board() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t date := private.today();
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  return jsonb_build_object('today', t, 'earliest', private.earliest_log(), 'closes_in', private.log_closes_in(),
    -- Names only, for reactions by people you otherwise can't see.
    'names', (select jsonb_object_agg(p.id, p.display_name) from public.profiles p where p.status = 'approved'),
    'members', (
    select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.display_name, 'owner', p.is_owner, 'checker', p.checks_pushups, 'streak', private.streak(p.id),
      'days', (
        select jsonb_agg(jsonb_build_object(
          'date', g.d::date,
          'category', (select w.category from public.workouts w
                       where w.user_id = p.id and w.workout_date = g.d::date order by w.created_at desc limit 1),
          'revived', exists (select 1 from public.revivals r
                       where r.user_id = p.id and r.status = 'approved' and r.revive_date = g.d::date)
        ) order by g.d)
        from generate_series(t - 13, t, interval '1 day') g(d))
    ) order by (p.id = auth.uid()) desc, p.created_at)
    from public.profiles p where p.status = 'approved' and private.can_see(p.id)));
end $$;

create or replace function public.submit_revival(proof text) returns void
language plpgsql security definer set search_path = '' as $$
declare s jsonb; needs_check boolean;
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  perform pg_advisory_xact_lock(720002, hashtext(auth.uid()::text));
  s := private.streak(auth.uid());
  if (s ->> 'pending')::boolean then raise exception 'Your last push-up proof is still waiting for review.'; end if;
  if not (s ->> 'can_revive')::boolean then
    raise exception 'There is no streak to revive. You get 48 hours after it dies, once before the streak reaches 5 days and once after.';
  end if;
  if proof is null or not starts_with(proof, auth.uid()::text || '/') or not exists (
    select 1 from storage.objects where bucket_id = 'media' and name = proof
  ) then raise exception 'Upload a photo or video first.'; end if;
  -- Nobody to check it also means no check, so a proof can't wait forever.
  needs_check := private.checks_pushups() and exists (
    select 1 from public.profiles where id <> auth.uid() and status = 'approved' and checks_pushups);
  insert into public.revivals (user_id, last_active, revive_date, proof_path, status)
  values (auth.uid(), (s ->> 'lost_day')::date, private.today(), proof, case when needs_check then 'pending' else 'approved' end);
end $$;

create or replace function public.review_revival(target uuid, approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.checks_pushups() then raise exception 'You do not approve push-ups.'; end if;
  if approve is null then raise exception 'Choose approve or reject.'; end if;
  update public.revivals
    set status = case when approve then 'approved' else 'rejected' end, reviewed_by = auth.uid()
    where id = target and status = 'pending' and user_id <> auth.uid() and private.can_see(user_id);
  if not found then raise exception 'That one is already reviewed, or it is your own.'; end if;
end $$;
revoke execute on function private.check_gym(), private.check_partners() from public, anon, authenticated;

-- The custom streak badge is gone, everyone has the flame. "Trained together" became with_people and with_names.
drop function public.review_badge(uuid, boolean);
drop table public.badges;
update public.workouts w set with_people = array(select p.id from public.profiles p
  where p.status = 'approved' and p.id <> w.user_id order by p.is_owner desc, p.created_at limit 1)
  where together and with_people = '{}' and with_names = '{}';
alter table public.workouts drop column together;

commit;
