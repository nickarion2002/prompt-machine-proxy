-- Undoes 004_credits_by_pack.sql. Balances, ledger lines, purchases and refunds stay as they are: the packs only said
-- which of them each credit came from, and that is forgotten. A refund still waiting for a running generation keeps
-- waiting, by the rule of the version before (any credit that comes back).
-- Stops, changing nothing, while a note for reconciliation is open: export the table and close the notes first
-- (credits/README.md, "Reconciliation"). Run with the version before deployed and credits off.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM credit_reconciliations WHERE resolved_at IS NULL) THEN
    RAISE EXCEPTION 'credit_reconciliations has open notes: export them and close them before undoing migration 4';
  END IF;
END $$;
DROP TABLE credit_reconciliations;
DROP INDEX operations_pack_open;
ALTER TABLE operations DROP CONSTRAINT operations_pack_is_credit, DROP CONSTRAINT operations_pack, DROP COLUMN pack_transaction_id;
ALTER TABLE credit_balances DROP CONSTRAINT credit_balances_pool, DROP COLUMN pooled, DROP COLUMN pooled_held;
ALTER TABLE store_transactions DROP CONSTRAINT store_transactions_pack, DROP CONSTRAINT store_transactions_pooled,
  DROP COLUMN used, DROP COLUMN held, DROP COLUMN pooled, DROP COLUMN refund_late;
