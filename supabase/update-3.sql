-- Renames the intensity options. Run after update-2.sql on an older database.
begin;
alter table public.workouts drop constraint workouts_intensity_check;
update public.workouts set intensity = case intensity
  when 'CHILLING' then 'Chilling!!' when 'maintenance' then 'Maintenance' when 'light weight baby' then 'Light Weight Baby' else intensity end
  where intensity is not null;
alter table public.workouts add constraint workouts_intensity_check
  check (intensity in ('Chilling!!', 'Maintenance', 'Light Weight Baby'));
commit;
