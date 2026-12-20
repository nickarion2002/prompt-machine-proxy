DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM play_receipts) THEN
    RAISE EXCEPTION 'Google Play receipt history exists. Disable verification and retain the tables.';
  END IF;
END $$;
DROP TABLE play_sync, play_receipts;
