-- Account credits: the paid balance of an account, kept by the server.
-- Amounts exist only as lines of ledger_entries. credit_balances is their running total, changed in the
-- same transaction and guarded by CHECK constraints, so a balance can never go below what is set aside.

CREATE TABLE accounts (
  id                    uuid PRIMARY KEY,
  -- Sent with every App Store purchase; the only thing that ties a transaction to an account.
  app_account_token     uuid NOT NULL UNIQUE,
  created_at            timestamptz NOT NULL DEFAULT now(),
  deletion_requested_at timestamptz
);

-- A verified provider identity. No e-mail or name is stored, and accounts are never merged by them.
CREATE TABLE account_identities (
  provider   text NOT NULL CHECK (provider IN ('apple', 'google')),
  subject    text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  account_id uuid NOT NULL REFERENCES accounts (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject)
);
CREATE INDEX account_identities_account ON account_identities (account_id);

-- One-time values for a sign-in, so a provider token cannot be used twice.
CREATE TABLE sign_in_challenges (
  nonce_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- Our own sessions. Only the SHA-256 of a token is kept.
CREATE TABLE sessions (
  token_hash   bytea PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX sessions_account ON sessions (account_id);

CREATE TABLE credit_balances (
  account_id  uuid NOT NULL REFERENCES accounts (id),
  environment text NOT NULL CHECK (environment IN ('production', 'sandbox', 'simulation')),
  balance     integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  reserved    integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  PRIMARY KEY (account_id, environment),
  CHECK (reserved <= balance)
);

-- One row for each App Store transaction, once in its environment whoever sends it.
CREATE TABLE store_transactions (
  environment        text NOT NULL CHECK (environment IN ('production', 'sandbox', 'simulation')),
  transaction_id     text NOT NULL CHECK (length(transaction_id) BETWEEN 1 AND 64),
  account_id         uuid NOT NULL REFERENCES accounts (id),
  product_id         text NOT NULL,
  quantity           integer NOT NULL CHECK (quantity > 0),
  credits            integer NOT NULL CHECK (credits > 0),
  purchased_at       timestamptz NOT NULL,
  -- Signed time of the newest refund or refund reversal applied: an older event changes nothing.
  refund_event_at    timestamptz,
  -- Credits the current refund covers, how many were still unused and taken, and how many may still come back
  -- from a running reservation.
  refund_credits     integer NOT NULL DEFAULT 0 CHECK (refund_credits >= 0 AND refund_credits <= credits),
  refund_taken       integer NOT NULL DEFAULT 0 CHECK (refund_taken >= 0),
  refund_outstanding integer NOT NULL DEFAULT 0 CHECK (refund_outstanding >= 0),
  PRIMARY KEY (environment, transaction_id),
  CHECK (refund_taken + refund_outstanding <= refund_credits)
);
CREATE INDEX store_transactions_account ON store_transactions (account_id, environment);

-- One generation right of one song project. The id is the attempt's, chosen by the phone before it asks.
CREATE TABLE operations (
  id          uuid PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts (id),
  environment text NOT NULL CHECK (environment IN ('production', 'sandbox', 'simulation')),
  project_id  uuid NOT NULL,
  state       text NOT NULL CHECK (state IN ('reserved', 'confirmed', 'released')),
  -- False only for a confirm that came after its reservation had expired and the balance was already spent.
  debited     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  settled_at  timestamptz,
  expired     boolean NOT NULL DEFAULT false,
  CHECK (state = 'confirmed' OR NOT debited),
  CHECK ((state = 'reserved') = (settled_at IS NULL))
);
CREATE UNIQUE INDEX operations_one_open_per_project ON operations (account_id, environment, project_id) WHERE state = 'reserved';
CREATE INDEX operations_project ON operations (account_id, environment, project_id);
CREATE INDEX operations_open ON operations (account_id, environment, expires_at) WHERE state = 'reserved';

CREATE TABLE ledger_entries (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts (id),
  environment text NOT NULL CHECK (environment IN ('production', 'sandbox', 'simulation')),
  kind        text NOT NULL CHECK (kind IN ('purchase', 'refund', 'refund_reversed', 'debit')),
  credits     integer NOT NULL CHECK (credits <> 0),
  entry_key   text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('purchase', 'refund_reversed')) = (credits > 0))
);
CREATE INDEX ledger_entries_account ON ledger_entries (account_id, environment);

-- Lines are only ever added.
CREATE FUNCTION ledger_entries_are_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries cannot be changed or deleted';
END $$;
CREATE TRIGGER ledger_entries_final BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_are_final();

-- App Store Server Notifications already handled.
CREATE TABLE store_notifications (
  notification_id uuid PRIMARY KEY,
  environment     text NOT NULL,
  type            text NOT NULL,
  signed_at       timestamptz NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  outcome         text NOT NULL
);
