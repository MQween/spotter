-- Adds the artist to songs. Run after update-6.sql on an older database.
begin;

-- The song's artist.
alter table public.workouts
  add column song_artist text check (char_length(btrim(song_artist)) between 1 and 200),
  add constraint artist_needs_song check (song_artist is null or song_url is not null);
grant insert (song_artist), update (song_artist) on public.workouts to authenticated;

commit;
