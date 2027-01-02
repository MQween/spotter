-- Clears out what the app no longer uses. Run after the new app is live.
begin;

-- The custom streak badge is gone, everyone has the flame. "Trained together" became with_people and with_names.
drop function public.review_badge(uuid, boolean);
drop table public.badges;
update public.workouts w set with_people = array(select p.id from public.profiles p
  where p.status = 'approved' and p.id <> w.user_id order by p.is_owner desc, p.created_at limit 1)
  where together and with_people = '{}' and with_names = '{}';
alter table public.workouts drop column together;

commit;
