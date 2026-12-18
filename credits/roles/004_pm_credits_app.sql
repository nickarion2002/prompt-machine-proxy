-- What the app's own database role (pm_credits_app) needs in addition after migration 004, as the database owner,
-- right after `npm run credits:migrate`. Adds no right to change or delete ledger lines, purchases or notes, and none
-- to create tables, and none to change the pack of an operation (it is written once, with the operation, under the
-- INSERT the role already has). Contains no password. Undoing migration 4 drops these columns and the table, and their rights with them.
GRANT UPDATE (used, held, refund_late) ON public.store_transactions TO pm_credits_app;
GRANT UPDATE (pooled, pooled_held) ON public.credit_balances TO pm_credits_app;
GRANT SELECT, INSERT ON public.credit_reconciliations TO pm_credits_app;
GRANT USAGE ON SEQUENCE public.credit_reconciliations_id_seq TO pm_credits_app;

-- To check, as the owner: the role must have exactly these new rights.
-- SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges
--   WHERE grantee = 'pm_credits_app' AND privilege_type = 'UPDATE'
--     AND column_name IN ('used', 'held', 'refund_late', 'pooled', 'pooled_held', 'pack_transaction_id')
--   ORDER BY 1, 2, 3;   -- credit_balances pooled, pooled_held; store_transactions held, refund_late, used; no pack_transaction_id
-- SELECT privilege_type FROM information_schema.table_privileges
--   WHERE grantee = 'pm_credits_app' AND table_name = 'credit_reconciliations' ORDER BY 1;   -- INSERT, SELECT
