-- Removes everything 001_account_credits.sql created, balances included. Only for a database with no real
-- purchases, or after a verified backup (credits/README.md). `npm run credits:migrate -- --rollback 1`
DROP TABLE store_notifications, ledger_entries, operations, store_transactions, credit_balances, sessions,
  sign_in_challenges, account_identities, accounts;
DROP FUNCTION ledger_entries_are_final();
