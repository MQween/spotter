-- Feedback and app health. Run after update-13.sql on an older database.
begin;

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

commit;
