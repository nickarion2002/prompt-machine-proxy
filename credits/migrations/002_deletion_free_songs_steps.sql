-- Account deletion, the free song of the day, and what may be generated with a right.

-- One deletion for each account, asked by a phone under an id of its own. The account row stays as the anonymous
-- holder of its store transactions; its identity, and with it every way to reach it, goes when the deletion completes.
CREATE TABLE account_deletions (
  account_id      uuid PRIMARY KEY REFERENCES accounts (id),
  request_id      uuid NOT NULL UNIQUE,
  requested_at    timestamptz NOT NULL,
  due_at          timestamptz NOT NULL,
  -- The app's access at the provider: being revoked, revoked, left for the person to remove, or removed by the app.
  provider_access text NOT NULL CHECK (provider_access IN ('waiting', 'revoked', 'manual', 'app')),
  completed_at    timestamptz,
  CHECK (completed_at IS NULL OR provider_access <> 'waiting')
);
CREATE INDEX account_deletions_open ON account_deletions (due_at) WHERE completed_at IS NULL;

-- A right is a bought credit or the free song of a day. The day is the server's, in UTC, when the song was begun.
ALTER TABLE operations
  ADD COLUMN source text NOT NULL DEFAULT 'credit' CHECK (source IN ('credit', 'free')),
  ADD COLUMN free_day date,
  ADD CONSTRAINT operations_free_day CHECK (free_day IS NULL OR source = 'free'),
  ADD CONSTRAINT operations_free_costs_nothing CHECK (source = 'credit' OR NOT debited);
CREATE UNIQUE INDEX operations_one_free_a_day ON operations (account_id, environment, free_day)
  WHERE free_day IS NOT NULL AND state <> 'released';

-- A deleted account's free song of today still counts for the new account of the same person. Only a hash, only until
-- that day ends.
CREATE TABLE free_songs_of_deleted (
  identity_hash bytea NOT NULL,
  environment   text NOT NULL,
  day           date NOT NULL,
  PRIMARY KEY (identity_hash, environment, day)
);

-- What was already sent to the AI with a right, for each step of its song.
CREATE TABLE operation_steps (
  operation_id uuid NOT NULL REFERENCES operations (id),
  step         text NOT NULL CHECK (step IN ('style', 'lyrics', 'secondVariant')),
  -- Every request, also corrections and those that failed.
  calls        integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  -- Requests for the text itself that were answered, or are running.
  drafts       integer NOT NULL DEFAULT 0 CHECK (drafts >= 0),
  PRIMARY KEY (operation_id, step)
);
