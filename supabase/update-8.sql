-- Recoveries: one before a streak reaches 5 days and one after. Adds titles. Run after update-7.sql on an older database.
begin;

create or replace function private.streak(member uuid) returns jsonb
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

create or replace function public.submit_revival(proof text) returns void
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

commit;
