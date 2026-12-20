# Android generation packs

Review against proxy ea0f793 before deploying. Existing Apple purchases use the unchanged signedTransaction entry point. Google Play is disabled by default. No credentials are included.

## Staged settings

| Variable | Initial value |
| --- | --- |
| CREDITS_PLAY_ENABLED | false |
| CREDITS_PLAY_PRODUCTION | false |
| CREDITS_PLAY_RTDN_EMAIL | pm-play-push@promptmaschine.iam.gserviceaccount.com |
| CREDITS_PLAY_RTDN_AUDIENCE | https://prompt-machine-proxy.onrender.com/v1/google-play/notifications |
| CREDITS_PLAY_RTDN_SUBSCRIPTION | projects/promptmaschine/subscriptions/pm-play-notifications-push |

Configure CREDITS_PLAY_SERVICE_ACCOUNT_JSON in the Render secret environment with client_email and private_key for pm-play-billing@promptmaschine.iam.gserviceaccount.com. Only this account needs app-scoped Play financial data and order management rights. Use a distinct random 32-byte CREDITS_PLAY_TOKEN_KEY encoded as 64 hexadecimal characters. Keep that key stable while acknowledgements are queued. Never put a private key or purchase token in a repo, ticket or log. Keep the existing Apple configuration. Check CREDITS_STORE_ENVIRONMENTS supports production,sandbox before license tests.

## Deployment order

1. Compare main to the reviewed base. Rebase and rerun tests if changed. Run npm ci and npm test with PostgreSQL and OpenSSL available. Require all database tests to run. Back up the actual database using the existing operational process. Verify the migration 004 checksum and that 005 is unused. Run npm run credits:migrate -- --check with the current version and require zero mismatches.
2. Apply npm run credits:migrate with a migration owner using the reviewed checkout. Grant only the privileges in credits/roles/005_pm_credits_app.sql to the runtime role after verifying its name. Never give the runtime owner privileges. Run npm run credits:migrate -- --check again. New tables are additive. The current server can keep serving traffic with the new tables present.
3. Deploy the reviewed revision with Play disabled. Run node credits/play-check.js from the runtime environment. It checks database access, balances, pending acknowledgements and a read-only Voided Purchases request. A successful read does not prove acknowledgement rights.
4. Limit the Pub/Sub Publisher role for google-play-developer-notifications@system.gserviceaccount.com to projects/promptmaschine/topics/pm-play-notifications. Use an authenticated push subscription for the configured route with the exact audience and a dedicated push identity without any Play rights. Check the Pub/Sub agent can mint OIDC tokens for that identity. Do not give it application-wide admin rights.
5. With CREDITS_PLAY_PRODUCTION=false, enable CREDITS_PLAY_ENABLED=true and deploy. Configure RTDN for one-time products, send the Google test notification and check for a 2xx response. Require an invalid bearer to be rejected. Verify actual apps and Play purchases stay isolated from testers. Only enable the reviewed US buy options for the test after the server is ready and approval obtained. Check the license tester, package and payment method at checkout. Never use a real card.
6. Buy 3, 5 and 10 with test methods. From zero, check sandbox 3, 8 and 18 and production 0. Check one acknowledgement per order, consume and repurchase, interrupted replay, pending and cancellation, same-account restart, other account, partial use and a refunded test purchase. Verify the database audit, zero pending acknowledgements and zero items for manual review. Check Apple regression and old client compatibility.
7. After acceptance, switch CREDITS_PLAY_PRODUCTION=true and verify the deployed revision. Complete the store disclosures and submit build 25 separately for review only with approval. Version 24 has its pack gates off.

## Operation and rollback

The server accepts only the three Android product IDs for com.traianarion.promptmaschine. It assigns the Google-verified account and environment. The Play token is hashed for uniqueness. Only the post-commit acknowledgement retry queue stores encrypted tokens. Successful acknowledgement clears the ciphertext. RTDN never grants a purchase. A periodic Voided Purchases reconciliation overlaps the last successful window. Check pending_ack, needs_review and play_sync.last_success in production without selecting secrets or order identifiers. Alert on a growing queue or stale sync. Test purchases must be acknowledged immediately.

If a problem occurs, stop new sales at Play first. Keep verification, reconciliation and the same encryption key available for outstanding purchases. Do not roll back a ledger containing receipts. Migration 005 rollback refuses data loss. Before the first receipt, rollback 5 only after stopping the new workers and verifying no purchase is pending.
