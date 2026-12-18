-- A session that nobody uses ends a day after it was given. The app asks for its balance as soon as it signs in, so a
-- session it keeps is used within seconds; one whose answer was lost, or that the person gave up while it was on its way,
-- is never used, and nobody has its token. Such a session no longer stays open for the months a session lasts.

-- `used_at`: the first request of the app the service accepted with this session. `unused_until`: until when it is valid
-- while it is not used. Sessions given before this migration have neither, and keep the date they were given with.
ALTER TABLE sessions
  ADD COLUMN used_at      timestamptz,
  ADD COLUMN unused_until timestamptz;
