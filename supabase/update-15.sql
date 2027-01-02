-- Room for three. Run after update-14.sql on an older database, then put the new app live.
begin;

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

commit;
