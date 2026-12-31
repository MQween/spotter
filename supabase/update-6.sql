-- Adds songs to workouts. Run after update-5.sql on an older database.
begin;

-- A song from Spotify or SoundCloud. The app looks up its title and cover; the links can only point at those two.
alter table public.workouts
  add column song_url text check (char_length(song_url) <= 300 and song_url ~ '^https://(open\.spotify\.com|((www|m|on)\.)?soundcloud\.com)/[^\s]+$'),
  add column song_title text check (char_length(btrim(song_title)) between 1 and 200),
  add column song_image text check (char_length(song_image) <= 500 and song_image ~ '^https://([a-z0-9-]+\.)*(spotifycdn\.com|scdn\.co|sndcdn\.com)/[^\s]+$'),
  add constraint whole_song check ((song_url is null) = (song_title is null) and (song_image is null or song_url is not null));
grant insert (song_url, song_title, song_image), update (song_url, song_title, song_image) on public.workouts to authenticated;

commit;
