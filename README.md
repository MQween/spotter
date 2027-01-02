# Spotter

A private gym log for up to three training partners. Log a workout with photos, react to each other's sessions with your own picture reactions, and keep a streak alive.

Built with plain HTML, CSS and JavaScript on top of Supabase (Postgres, Auth, Storage). There is no build step.

## Rules

- Workouts can be logged for today or yesterday, in UK time. Until 2:30 am the day before yesterday is open too, with a countdown for the last 30 minutes. The date can't be edited later.
- A workout can have one song. Paste a Spotify or SoundCloud link and the app fetches the title, artist and cover. Spotify artists come from the Edge Function in `supabase/functions/song-artist`; without it they are left blank. Deploy it with `supabase functions deploy song-artist --no-verify-jwt` (it checks membership itself).
- A day without a workout is a rest day. Two in a row are fine and count towards the streak. A third kills it.
- A dead streak can be revived with 100 push-ups on either of the next two days. Each streak gets one recovery before it reaches 5 days and one after. The owner and the first person they let in approve each other's proof. Anyone added later needs no approval. The missed day that killed the streak isn't counted.
- The first account created is the owner. Everyone else sees nothing until the owner approves them. The group is capped at three people (`private.max_members()` in `supabase/setup.sql`).

- The owner sees everyone and everyone sees the owner. Other people can't see each other's workouts, photos, streaks or calendar until the owner links them in **Settings > Account > People**. Reactions are shared, so they do see each other's names and reactions on the owner's workouts.
- Each streak shows a flame. It changes colour every 30 days: red, orange, yellow, white, blue.
- "Trained with" only labels a workout. The other person still logs their own. Typed names aren't saved as options; to give someone a permanent extra option, run `insert into public.companions (user_id, name) values (...)` in the SQL Editor.

These rules live in the database, so changing the page's code in a browser can't get around them.

## Setup

1. Create a project at supabase.com. Pick the London region.
2. Open **SQL Editor**, paste all of `supabase/setup.sql` and run it once.
3. In **Authentication > URL Configuration**, set **Site URL** to the address of your site, so the confirmation email links back to it.
4. Copy the project URL and the publishable key into `config.js`. Never use the secret or service_role key.
5. In GitHub, open **Settings > Pages** and deploy from the `main` branch, root folder.
6. Open the site and create **your** account before sharing the link, because the first account is the owner.

To install it on a phone, open the site and choose **Add to Home Screen**.

## Titles

Everyone picks their own from **Settings > Titles**. The list itself can only be changed in the SQL Editor:

```sql
insert into public.titles (name) values ('First title'), ('Second title');
```

`look` names a class in `style.css`. `min_days` locks a title until someone's best streak has reached that many days.

## Forgotten password

**Forgot password?** on the sign-in screen emails a reset link. It only works if **Site URL** is set as in step 3. Supabase's built-in mailer sends very few emails an hour.

If the email never arrives, run this in the SQL Editor with the right email and a temporary password:

```sql
update auth.users
set encrypted_password = extensions.crypt('temporary-password', extensions.gen_salt('bf'))
where email = 'person@example.com';
```

## Tests

The tests cover access, approval, dates, streaks and revivals. They wipe all accounts, so they only connect to a local Supabase (`supabase start`, then apply `supabase/setup.sql`).

```sh
SUPABASE_KEY=<local publishable key> node --test tests/rules.test.js
```
