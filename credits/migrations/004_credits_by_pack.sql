-- Every bought pack keeps its own credits, so that a refund takes only what is left of the refunded pack.
-- Bought 5, used 5, bought 3, then the 5 refunded: 3 stay. Bought 5, used 2, bought 3, then the 5 refunded: its 3
-- unused go, the other 3 stay. A credit is taken from the pack bought first that has one free (one whose refund holds
-- credits that a late confirm may still claim comes last).
--
-- Nothing is guessed for the credits that were there before this migration: which pack each one came from is not
-- known. They become the account's pool, which is spent first; the packs they came from are marked `pooled` and give
-- no credit of their own. A refund of such a pack takes nothing by itself and is noted for a person to decide, so a
-- balance is never cut by an origin that was not recorded. Balances, ledger lines and purchases do not change.

-- Of each pack: credits used by saved songs, and credits set aside for running generations. `refund_outstanding` is now
-- how many of the `held` ones its refund takes when they come back. A refund has every credit it covers that is neither
-- used nor held, and waits for held ones as far as it covers more (credits/ledger.js, `settlePack`):
--   refund_taken = min(refund_credits, credits - used - held), refund_outstanding = min(held, refund_credits - refund_taken).
-- `refund_late` of the taken ones came from reservations that ran out; a song of one of them confirmed late may still
-- claim one back.
ALTER TABLE store_transactions
  ADD COLUMN used        integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  ADD COLUMN held        integer NOT NULL DEFAULT 0 CHECK (held >= 0),
  ADD COLUMN pooled      boolean NOT NULL DEFAULT false,
  ADD COLUMN refund_late integer NOT NULL DEFAULT 0 CHECK (refund_late >= 0);

-- The pool: credits of the balance whose pack is not known, and how many of them are set aside.
ALTER TABLE credit_balances
  ADD COLUMN pooled      integer NOT NULL DEFAULT 0 CHECK (pooled >= 0),
  ADD COLUMN pooled_held integer NOT NULL DEFAULT 0 CHECK (pooled_held >= 0);

-- The pack a credit operation takes its credit from, written once when it is set aside and kept, also when it is
-- confirmed late or not debited; none for the pool and for the free song.
ALTER TABLE operations
  ADD COLUMN pack_transaction_id text,
  ADD CONSTRAINT operations_pack FOREIGN KEY (environment, pack_transaction_id)
    REFERENCES store_transactions (environment, transaction_id),
  ADD CONSTRAINT operations_pack_is_credit CHECK (pack_transaction_id IS NULL OR source = 'credit');
CREATE INDEX operations_pack_open ON operations (environment, pack_transaction_id) WHERE state = 'reserved';

-- What a person must look at. Rows are only added; `resolved_at` is set by hand, with what was decided in `note`.
-- `late_confirm_without_credit`: a song confirmed after its reservation ran out, whose own pack (or pool) had no credit
-- left for it; no other pack paid for it. `operation_id` names that song's operation.
CREATE TABLE credit_reconciliations (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id     uuid NOT NULL REFERENCES accounts (id),
  environment    text NOT NULL CHECK (environment IN ('production', 'sandbox', 'simulation')),
  transaction_id text,
  operation_id   uuid REFERENCES operations (id),
  reason         text NOT NULL CHECK (reason IN ('refund_before_004', 'refund_waiting_at_004',
                   'refund_of_pooled_pack', 'refund_reversed_of_pooled_pack', 'late_confirm_without_credit')),
  credits        integer NOT NULL CHECK (credits >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  note           text
);
CREATE INDEX credit_reconciliations_open ON credit_reconciliations (created_at) WHERE resolved_at IS NULL;

-- What is already there. Refunds applied before, by the rule that took unused credits of any pack, may have taken
-- credits of another pack; refunds still waiting for a running generation would take a credit of any pack. Both are
-- noted, and the waiting ones no longer take anything by themselves.
INSERT INTO credit_reconciliations (account_id, environment, transaction_id, reason, credits)
  SELECT account_id, environment, transaction_id, 'refund_before_004', refund_taken
  FROM store_transactions WHERE refund_credits > 0
  ORDER BY environment, transaction_id;
INSERT INTO credit_reconciliations (account_id, environment, transaction_id, reason, credits)
  SELECT account_id, environment, transaction_id, 'refund_waiting_at_004', refund_outstanding
  FROM store_transactions WHERE refund_outstanding > 0
  ORDER BY environment, transaction_id;
UPDATE store_transactions SET pooled = true, refund_outstanding = 0;
UPDATE credit_balances SET pooled = balance, pooled_held = reserved;

-- A pack never gives more than it has; a pooled pack gives nothing of its own.
ALTER TABLE store_transactions
  ADD CONSTRAINT store_transactions_pack CHECK (used + held + refund_taken <= credits AND refund_outstanding <= held
    AND refund_late <= refund_taken),
  ADD CONSTRAINT store_transactions_pooled CHECK (NOT pooled OR (used = 0 AND held = 0 AND refund_outstanding = 0 AND refund_late = 0));
ALTER TABLE credit_balances
  ADD CONSTRAINT credit_balances_pool CHECK (pooled_held <= pooled AND pooled <= balance AND pooled_held <= reserved);
