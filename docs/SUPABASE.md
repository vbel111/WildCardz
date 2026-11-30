# Online rooms and moderation

Wildcardz uses Supabase for private code-based Trivia and Bluff rooms. Players join as guests without entering an email address. The app keeps the guest session on the device so blocks and room removals survive reconnects. The host's phone still runs the game.

## Set up before shipping

1. Apply [the moderation migration](../supabase/migrations/202611300001_online_moderation.sql) to the Supabase project for this build.
2. Enable anonymous sign-ins under Authentication. Keep Supabase's anonymous sign-in rate limit in place.
3. In Realtime settings, turn off **Allow public access**. The old Wildcardz room protocol uses public channels and will stop working on this project. Coordinate the update if an older build is live, or use a separate project for the moderated build during rollout.
4. Set `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`, and `EXPO_PUBLIC_SUPPORT_EMAIL` for the app build. Use a publishable client key in the anon-key variable. Configure a monitored support inbox and publish the updated support, terms, and privacy pages.
5. Enable Supabase Cron and set a job to run this cleanup hourly. Supabase database Broadcast keeps its own delivery records for up to three days.

   ```sql
   delete from wildcardz_private.rooms
   where created_at < now() - interval '24 hours';

   delete from public.wz_moderation_reports
   where created_at < now() - interval '30 days';

   delete from public.wz_online_suspensions
   where suspended_until <= now();
   ```

If the SQL Editor already ran part of the migration, paste the entire current file into a fresh query and run it together. It fills in missing objects, keeps existing rows, and reloads the API schema cache.

## Review reports

Open `wz_moderation_reports` in the Supabase Table Editor and filter for an empty `reviewed_at`. Assign an owner to check the queue and support inbox every day. Prioritize threats and other urgent reports. The report shows the reported stage name or answer and the guest ID. To suspend a guest from online play, add their `player_id` and the end time to `wz_online_suspensions`. Set `reviewed_at` when you have handled a report. The two tables are restricted to operators with project access.

## Verify on devices

- Use one host and at least two guests. Try a rejected stage name and Bluff answer, then submit a clean replacement. Confirm that the rejected text never appears on another device.
- Report a player in the lobby and a Bluff answer while voting. Check that the reports show up in the dashboard. Check that reporting before the reveal keeps the author's name off the voting screen.
- Remove a guest and try to rejoin from the same installation. Block a guest and try to enter a shared room on a later game. Check that ordinary reconnects still resume gameplay.
- Test online Trivia, host disconnect/return, and guest deletion from **Go Live → Delete online guest data**. Include the online menu paths and multiplayer test steps in App Review notes.
