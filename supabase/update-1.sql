-- For a database made with the first version of setup.sql. New projects don't need it.
-- The owner can see whether an email is verified. The old emoji column stays, with
-- any reactions saved in it, but the app no longer shows or adds emoji.
begin;

drop function public.list_accounts();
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
revoke execute on function public.list_accounts() from public, anon;
grant execute on function public.list_accounts() to authenticated;

commit;
