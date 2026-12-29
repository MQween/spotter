# Spotter

A private gym log for two training partners. Log a workout with photos, react to each other's sessions with your own picture reactions, and keep a streak alive.

Built with plain HTML, CSS and JavaScript on top of Supabase (Postgres, Auth, Storage). There is no build step.

## Rules

- Workouts can be logged for today or yesterday, in UK time. The date can't be edited later.
- A day without a workout is a rest day. Two in a row are fine and count towards the streak. A third kills it.
- A dead streak can be revived with 100 push-ups on either of the next two days, once every 30 days. The other person approves the proof. The missed day that killed the streak isn't counted.
- The first account created is the owner. Everyone else sees nothing until the owner approves them. The group is capped at two people (`private.max_members()` in `supabase/setup.sql`).

These rules live in the database, so changing the page's code in a browser can't get around them.

## Setup

1. Create a project at supabase.com. Pick the London region.
2. Open **SQL Editor**, paste all of `supabase/setup.sql` and run it once.
3. In **Authentication > Sign In / Providers > Email**, turn off **Confirm email**. Supabase's built-in mailer only sends to members of your Supabase team, so your buddy would never get the link.
4. Copy the project URL and the publishable key into `config.js`. Never use the secret or service_role key.
5. In GitHub, open **Settings > Pages** and deploy from the `main` branch, root folder.
6. Open the site and create **your** account before sharing the link, because the first account is the owner.

To install it on a phone, open the site and choose **Add to Home Screen**.

## Forgotten password

There is no reset email while the built-in mailer is in use. Run this in the SQL Editor with the right email and a temporary password:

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
