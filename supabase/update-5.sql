-- Tells the app how long the 2:30 am window has left. Run after update-4.sql on an older database.
begin;

-- Seconds until that extra day closes, or null when it isn't open. Drives the countdown.
create function private.log_closes_in() returns integer
language sql stable set search_path = '' as $$
  select case when private.is_late_night() then greatest(0, ceil(extract(epoch from time '02:30' - (now() at time zone 'Europe/London')::time)))::int end
$$;
revoke execute on function private.log_closes_in() from public, anon, authenticated;

create or replace function public.get_board() returns jsonb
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

commit;
