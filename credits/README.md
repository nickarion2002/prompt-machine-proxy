# Account credits

Bought generations belong to a verified Apple or Google account. This server is the only source of the balance; it is
kept in PostgreSQL as a ledger. **Off by default:** without `CREDITS_ENABLED=true` nothing under `/v1` exists, no
database is opened and the rest of the proxy works exactly as before.

| File | What it does |
|---|---|
| `routes.js` | the `/v1` API, its limits and its logs (a route and a code, never who or what) |
| `identity.js`, `jws.js` | checks Apple and Google identity tokens: signature, issuer, audience, expiry, one-time nonce |
| `app-store.js` | checks transactions and notifications signed by the App Store, up to Apple's root certificate in `certs/` |
| `ledger.js` | accounts, sessions, balances, reservations, purchases, refunds: each change in one SQL transaction |
| `generation.js` | the check of the right in front of `POST /v1/generate` |
| `apple-access.js` | ends the app's access at Apple when an account is deleted (TN3194) |
| `database.js`, `migrate.js`, `migrations/`, `rollback/` | the schema |
| `../credits-simulation/` | a local server with simulated sign-in, store and AI. It refuses to start on a host that looks deployed, and nothing here loads it |

## Install

Node 18 or later and PostgreSQL 14 or later (tested with 17). The service needs a database of its own, with backups.

```bash
npm ci
npm run credits:migrate
npm run credits:migrate -- --check
```

| Variable | Needed | Meaning |
|---|---|---|
| `CREDITS_ENABLED` | yes | `true` turns the API on |
| `CREDITS_DATABASE_URL` | yes | PostgreSQL address. A secret: only in the host's settings |
| `CREDITS_DATABASE_SSL` | on a hosted database | `true` requires TLS with a valid certificate |
| `CREDITS_APP_APPLE_ID` | for production | the numeric Apple ID of the app; a production transaction of another app is refused |
| `CREDITS_GOOGLE_CLIENT_IDS` | for Google sign-in | the OAuth client ids of the app, separated by commas. Empty: Google accounts are refused |
| `CREDITS_STORE_ENVIRONMENTS` | no | `production` (default), or `production,sandbox` so TestFlight and App Review can buy. Sandbox has balances of its own |
| `CREDITS_BUNDLE_ID` | no | default `com.Traian.PromptMaschine.Prompt-Maschine` |
| `CREDITS_RESERVATION_MINUTES` | no | 30: a credit set aside and never confirmed comes back after this |
| `CREDITS_SESSION_DAYS` | no | 180: from the sign-in, and it does not move. A session nobody used ends after one day (see Rules) |
| `CREDITS_DELETION_GRACE_DAYS` | yes | days between asking for the deletion of an account and its completion; 0 deletes at once. No default: it is a decision |
| `CREDITS_APPLE_TEAM_ID`, `CREDITS_APPLE_KEY_ID`, `CREDITS_APPLE_PRIVATE_KEY` | no, but all or none | the Sign in with Apple key that ends the app's access at Apple when an account is deleted. A secret: only in the host's settings |

No secret is in this repository. The server starts only with a complete configuration.

## Rules

- **An account** is the provider plus the provider's own id. Never an e-mail, a local id, `guest` or the app's shared key.
  An Apple and a Google account are two accounts, also with the same e-mail.
- **A session** lasts `CREDITS_SESSION_DAYS` from the sign-in; requests do not extend it. A session the service never
  accepted a request with ends 24 hours after it was given (or at its date, if that is sooner): the app asks for its
  balance as soon as it signs in, so only a session nobody has is left unused, such as one whose answer was lost on the
  way or one given to a sign-in the person gave up. The first request accepted with it (the balance, an operation, a
  purchase, a generation) is its use, also when it comes 23 hours later. Signing in, ending the session and a refused
  request are not a use; a session that ran out or was ended stays so. Sessions given before migration 3 keep only
  their date. A phone whose session ran out is answered `session_ended` (or `account_deleted`, as before) and signs in
  again; the balance is the account's and is all there.
- **A generation** is set aside (`POST /v1/operations`), then confirmed or released. Each of these can be repeated with
  the same id and changes the balance once. One song takes one credit; a second one only when the app says a new
  version was asked for.
- **A late confirmation** (the reservation had expired) uses a credit if one is left, otherwise the song is the person's
  and nothing goes below zero.
- **A purchase** is credited to the account whose `appAccountToken` is inside the transaction Apple signed, once per store
  environment, whoever sends it and however often.
- **A release** may arrive before the reservation it gives up (a cancel while the request is on its way). With the song's
  `projectId` and `environment` it closes that id, so the late reservation sets nothing aside.
- **A refund** takes back unused credits, never below zero, whichever purchase they came from: with 5 bought and used,
  then 3 bought, a refund of the 5 takes the 3. Bought after the refund, the 3 stay. (An open decision.) A request for
  consumption data is not a refund.
- **Deletion** (`POST /v1/account/deletion`, with the request's own id and the balance the person was shown) ends every
  session and reservation at once. Another balance than the one shown: nothing is done, `balance_changed`. When it is due
  (`CREDITS_DELETION_GRACE_DAYS`) the identity is removed: what stays is the record of store transactions and their
  ledger under an id that leads to nobody, so that a refund finds its purchase and no purchase is credited twice. The
  same person signing in again gets a new, empty account. Until it is due nobody can sign in to it (`account_deleting`),
  and signing in withdraws nothing. The old sessions are answered `account_deleted`, with `pending` or `completed`.
- **A phone that knew an account** sends its id at sign-in (`previousAccount` in `POST /v1/auth/session`). When the same
  person now has another account, the answer says whether the earlier one was deleted (`previousAccountDeleted`), so the
  phone removes what it kept for that one. Only a genuine sign-in is answered.
- **The free song of a day** (`source: "free"` in `POST /v1/operations`) is one for each account, store environment and
  day of the server's clock, in UTC, counted for the day it was set aside. It is confirmed and released like a credit,
  takes none, and is never replaced by one: with the day used the answer is `free_song_used`. A reservation that ran out
  after the AI had answered keeps its day until its phone confirms it or gives it back. A deleted account's free song of
  today counts for the next account of the same person until that day ends (a hash, removed the day after), also when it
  was given back although the AI had answered.
- **A generation request** (`POST /v1/generate`) is the same work as `/api/generate`, with a session and the headers
  `X-PM-Operation`, `X-PM-Project` and `X-PM-Step` (`style`, `lyrics`, `secondVariant`). Before the AI is asked, the
  operation must be this account's, for this song, set aside and not expired, or confirmed. A song goes forward only:
  its style is not written again once its lyrics are. One step allows 24 texts and 100 requests in all
  (`generation.js`); a text the AI failed to give is not counted. Ten rights given back in 24 hours although the AI had
  answered close the account's new reservations until the next day (`too_many_failures`).

## Backup, restore, rollback

```bash
pg_dump --format=custom --file=credits.dump "$CREDITS_DATABASE_URL"
createdb credits_restored && pg_restore --no-owner --dbname=credits_restored credits.dump
CREDITS_DATABASE_URL=postgres:///credits_restored npm run credits:migrate -- --check
```

`--check` compares every balance with the sum of its ledger lines and fails if one differs. After restoring an older
backup, purchases made since then come back when the store sends them again (the app resends what it has not finished;
Apple resends a notification for a few days). The rest are in Apple's transaction history and must be reconciled by hand.

- Turn it off without losing anything: remove `CREDITS_ENABLED`. The app then says that the balance cannot be checked,
  starts nothing paid, and free use and PRO go on. Turning it on again restores every balance.
- Go back to the version before: deploy it. It ignores the tables.

A migration is undone with the code of the version that added it: its undo file is only there. The version before does
not have it, and from there `--rollback` stops with nothing changed.

- Undo migration 3: deploy the version before, then at once, from a copy of this version,
  `npm run credits:migrate -- --rollback 3`. Sessions that ran out unused stay ended (their end becomes their date); one
  still within its first day gets its whole date again, as before. The version before also works on the schema of migration 3, but does not know
  that a session ran out unused: between the two steps such a session would be valid again. Nothing else changes.
- Undo migration 2: `npm run credits:migrate -- --rollback 2`, from a copy of the version that added it, with the version
  before deployed. Balances and purchases stay. The free songs of the day, the counts of generation requests and
  deletions still waiting for their day are forgotten: carry out the waiting ones first, or write down who asked.
- Undo the whole schema: then `-- --rollback 1`. **It deletes every balance.** Back up first.

## Before launch

Not done here, and not possible on one Mac:

1. A hosted PostgreSQL with daily backups, its address in the host's settings, and a restore tried once there.
2. `CREDITS_APP_APPLE_ID` and `CREDITS_GOOGLE_CLIENT_IDS`.
3. In App Store Connect, the version 2 server notification addresses (production and sandbox):
   `https://<proxy>/v1/app-store/notifications`. Without them refunds never reach the server.
4. One real sign-in with Apple and one with Google, a sandbox purchase, a sandbox refund and a notification sent by Apple.
5. The Sign in with Apple key, and one real deletion of a test Apple account: the app must be gone from that account's
   Sign in with Apple list. Without the key the account is deleted all the same and the app tells how to remove it.
6. Certificates are checked up to Apple's root and for their dates. Revocation (OCSP) is not asked for.
7. The limit of sign-ins (30 requests in 10 minutes for one address) is kept in memory for each instance. Phones behind
   one mobile network address share it; watch for `too_many_requests` in the logs. The address is the first one in
   `X-Forwarded-For`, as for the proxy's other limit: check that the host replaces what a client sends there.
8. `/api/generate` is unchanged for the published apps: the app's key and the limit for each address. A changed app can
   still call it without a right. See below.
9. A purchase with no `appAccountToken` (an App Store promoted purchase, an offer code) belongs to nobody: it is refused
   and stays open on the phone. Do not turn these on for the packs.

## Closing the old generation route

`/v1/generate` protects the songs of signed-in accounts, not the old route beside it. Closing that one needs each of
these, in this order, and Nick's approval for each step in production. Nothing of it is active.

1. Put the new version of the app in the stores; its account songs use `/v1/generate`.
2. Give the other requests a proof too: for PRO, the subscription's signed transaction checked here as the packs are; for
   guests and for style imports, rhymes and analysis, App Attest (iOS) and Play Integrity (Android), with a limit for
   each device. Ship that version.
3. For some weeks only count, with no personal data, how many requests on the old route come from versions that could use
   the new one.
4. Give `/api/generate` a smaller limit of its own, then a date after which it answers "update the app". Old versions stop
   generating on that day: that is the decision, and the store listing and the app must say so before.
5. Until then each step can be undone by its own setting, and a problem leaves the old route as it is today.

## Tests and the local demonstration

```bash
npm test
node credits-simulation/server.js --port 8787 --data /path/to/a/new/folder
```

The tests start a PostgreSQL of their own in a temporary folder.
