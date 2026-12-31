-- Allows logging the day before yesterday until 2:30 am. Run after update-3.sql on an older database.
begin;

-- Night owls: until 2:30 am UK time the day before yesterday is still open.
create function private.is_late_night() returns boolean
language sql stable set search_path = '' as $$ select (now() at time zone 'Europe/London')::time <= time '02:30' $$;

-- The oldest day that can be logged right now.
create function private.earliest_log() returns date
language sql stable set search_path = '' as $$
  select private.today() - case when private.is_late_night() then 2 else 1 end
$$;
revoke execute on function private.is_late_night(), private.earliest_log() from public, anon, authenticated;

create or replace function private.check_workout() returns trigger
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

create or replace function public.get_board() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t date := private.today();
begin
  if not private.is_approved() then raise exception 'Waiting for approval.'; end if;
  return jsonb_build_object('today', t, 'earliest', private.earliest_log(), 'members', (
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

commit;
