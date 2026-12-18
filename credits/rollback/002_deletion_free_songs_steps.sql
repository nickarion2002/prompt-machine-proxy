-- Balances, purchases and bought rights stay. Free songs of the day, requested deletions not completed yet and the
-- counts of generation requests are forgotten. Completed deletions stay completed: their identities are gone.
DROP TABLE operation_steps;
DROP TABLE free_songs_of_deleted;
DROP TABLE account_deletions;
DELETE FROM operations WHERE source = 'free';
DROP INDEX operations_one_free_a_day;
ALTER TABLE operations DROP CONSTRAINT operations_free_day, DROP CONSTRAINT operations_free_costs_nothing,
  DROP COLUMN free_day, DROP COLUMN source;
