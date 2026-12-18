-- Sessions that ended because nobody used them stay ended: their end becomes their date. A session still within its day
-- and not used gets the whole duration again, as before this migration. Run with the version before deployed.
UPDATE sessions SET expires_at = unused_until
  WHERE used_at IS NULL AND unused_until IS NOT NULL AND unused_until <= now() AND expires_at > unused_until;
ALTER TABLE sessions DROP COLUMN used_at, DROP COLUMN unused_until;
