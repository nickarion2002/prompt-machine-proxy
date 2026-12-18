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
- **A late confirmation** (the reservation had expired while the phone was offline; its song was saved before) uses its
  credit where it was set aside, never anywhere else (migration 4):
  - a free credit of its own pack, or of the pool for a credit set aside from the pool, as a confirmation in time would;
  - else, if that pack's refund took credits from reservations of the same pack that ran out (`refund_late`), one of
    them goes to this song, as it would have for a confirmation in time. It need not be the credit of this very
    reservation: a pack's credits are alike, so the end is the same whichever reservation ran out or was confirmed
    first, and in whatever order the database returns them. The balance does not change (one `refund_reversed` line of
    +1 and the debit of −1); the refund then waits again for the pack's held credits as far as it covers more (the
    relations under **A refund**), and a later `REFUND_REVERSED` gives back only what it still has;
  - else the song is the person's, nothing is owed, nothing goes below zero, no other pack and no pool pays for it, and a
    note `late_confirm_without_credit` naming the operation is left for a person (see Reconciliation).

  The operation keeps the pack it was set aside from, debited or not. What a refund took from reservations that ran
  out stays claimable only while one of them is neither confirmed nor given back; given back after it ran out, its
  credit stays the refund's.
- **A release is final.** A right given back by the phone, also one that had run out or was given back before it was
  asked for, is never confirmed afterwards: a confirm then changes nothing and answers `200` with the operation as it is
  (`released`, not debited), the same answer as a repeated release, so the phone removes it and stops sending it.
- **A purchase** is credited to the account whose `appAccountToken` is inside the transaction Apple signed, once per store
  environment, whoever sends it and however often.
- **A release** may arrive before the reservation it gives up (a cancel while the request is on its way). With the song's
  `projectId` and `environment` it closes that id, so the late reservation sets nothing aside.
- **A pack keeps its own credits** (migration 4, Nick's decision of 18 Dec 2026). Every credit set aside, used, given
  back or refunded belongs to the purchase it came from. A credit is taken from the pack bought first that has one free
  (the same purchase time: the lower transaction id), in each account and store environment on its own. A pack whose
  refund holds credits that a late confirmation may still claim comes after the others, so that a new song does not
  take the credit that confirmation would need.
- **A refund** takes back only what is left unused of the refunded pack, never below zero, never from another pack.
  After every change of a pack, whatever came before and in whatever order, its counts are:
  `refund_taken = min(refund_credits, credits − used − held)` and
  `refund_outstanding = min(held, refund_credits − refund_taken)`. So the refund has every credit it covers that no song
  used and no generation holds, and waits for held ones only as far as it covers more; with none held it waits for
  nothing. This is not asked of the pool (credits from before migration 4). `--check` counts every pack that differs.
  - bought 5, used 5, bought 3, then the 5 refunded: nothing is taken, the balance stays **3**;
  - bought 5, used 2, bought 3, then the 5 refunded: its 3 unused go, the balance is **3**;
  - a credit of that pack set aside for a running generation is taken if it comes back, and stays used if its song is
    saved. Given back after the refund, it never becomes free again;
  - a partial refund takes whole credits of that pack only (`revocationPercentage`, rounded down). Pack of 3 with songs
    X and Y running, 2 refunded: it takes the free one and waits for one of the two. X confirmed, in time or late: it
    still waits for Y. Y given back: it takes it (balance of that pack 0); Y confirmed: it keeps 1;
  - the same refund sent again, by Apple or by a phone, or an older one arriving late, changes nothing;
  - `REFUND_REVERSED` gives back to that pack exactly what its refund took, once: after the first example nothing, after
    the second 3 (balance 6);
  - a request for consumption data (`CONSUMPTION_REQUEST`), `REFUND_DECLINED` and every other type are only noted.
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

## Reconciliation: credits from before migration 4

Before migration 4 the server did not record which pack a used credit came from, and a refund took unused credits of
any pack. Migration 4 does not guess. For each account and environment the credits there at that moment become a pool
(`credit_balances.pooled`), spent before any pack; their purchases are marked `pooled` and give no credit themselves.
Balances, ledger lines and purchases do not change. The migration writes a note in `credit_reconciliations` for:

- `refund_before_004`: a refund applied by the old rule, which may have taken credits of another pack;
- `refund_waiting_at_004`: a refund that was waiting for a running generation. It no longer takes anything by itself.

After the migration:

- `refund_of_pooled_pack`: a refund of a pooled purchase takes nothing by itself, so a balance is never cut on an origin
  that was not recorded;
- `refund_reversed_of_pooled_pack`: its reversal gives back what an earlier refund of that purchase had taken;
- `late_confirm_without_credit`: a song confirmed after its reservation ran out, whose own pack (or the pool) had no
  credit left for it. Nothing was debited and no other pack paid; a person decides whether anything is owed. The note
  names the operation (`operation_id`), its pack (`transaction_id`) and the account; the same songs are the credit
  operations confirmed without a debit:
  `SELECT id, project_id, settled_at FROM operations WHERE source = 'credit' AND state = 'confirmed' AND NOT debited`.
  It happens when the pack was used up meanwhile by other songs, and when the pack's refund arrived only after the
  reservation ran out: that refund took the credits that were free then, and whether this song's credit was among them
  (or another reservation had taken it) is not recorded, so it is not given back by itself. Confirmed in time, the
  balance would be the same and the refund would have one credit less: after a `REFUND_REVERSED` the account has that
  one credit more.

A person decides each note with the ledger and Apple's transaction history, then sets `resolved_at` and `note`. A change
of balance is never made by editing a table: it needs its own reviewed procedure, not part of this version.
`npm run credits:migrate -- --check` prints how many notes are open. The hosted database had no rows on the morning of
18 Dec 2026, but credits have been on there since 12:06 that day: count before migrating (Order, step 1).

## Backup, restore, rollback

```bash
pg_dump --format=custom --file=credits.dump "$CREDITS_DATABASE_URL"
createdb credits_restored && pg_restore --no-owner --dbname=credits_restored credits.dump
CREDITS_DATABASE_URL=postgres:///credits_restored npm run credits:migrate -- --check
```

`--check` compares every balance with the sum of its ledger lines, and with its pool and packs, and each pack's refund
with the pack's counts, and fails if one differs. After restoring an older
backup, purchases made since then come back when the store sends them again (the app resends what it has not finished;
Apple resends a notification for a few days). The rest are in Apple's transaction history and must be reconciled by hand.

- Turn it off without losing anything: remove `CREDITS_ENABLED`. The app then says that the balance cannot be checked,
  starts nothing paid, and free use and PRO go on. Turning it on again restores every balance. Apple's notifications of
  that time are not delivered: reconcile them as in Order, step 6.
- Go back to the version before: deploy it. It ignores the tables, but after migration 4 only with credits off (below).

A migration is undone with the code of the version that added it: its undo file is only there. The version before does
not have it, and from there `--rollback` stops with nothing changed.

- Undo migration 4, without losing a balance: remove `CREDITS_ENABLED` first, so nothing changes meanwhile. Export
  `credit_reconciliations` and close its open notes (`--rollback 4` stops, changing nothing, while one is open). Then,
  from a copy of this version, `npm run credits:migrate -- --rollback 4`, then deploy the version before, then turn
  credits on again. Balances, ledger lines, purchases and refunds stay; which pack each credit came from is forgotten,
  and refunds work again by the old rule. **The version before must not run with credits on over the schema of migration
  4**: its own refunds and confirmations can break the pack checks there and be refused. With credits off it does not
  open the database. Applied again later, migration 4 pools every credit again.
- Undo migration 3: deploy the version before, then at once, from a copy of this version,
  `npm run credits:migrate -- --rollback 3`. Sessions that ran out unused stay ended (their end becomes their date); one
  still within its first day gets its whole date again, as before. The version before also works on the schema of migration 3, but does not know
  that a session ran out unused: between the two steps such a session would be valid again. Nothing else changes.
- Undo migration 2: `npm run credits:migrate -- --rollback 2`, from a copy of the version that added it, with the version
  before deployed. Balances and purchases stay. The free songs of the day, the counts of generation requests and
  deletions still waiting for their day are forgotten: carry out the waiting ones first, or write down who asked.
- Undo the whole schema: then `-- --rollback 1`. **It deletes every balance.** Back up first.

## Order for publishing migration 4

State on 18 Dec 2026 (Chicago time): since 12:06 Render runs the version before, `7528d3a`, **with
`CREDITS_ENABLED=true`**; at 12:09 App Store Connect confirmed V2 notification addresses for production and sandbox
(`/v1/app-store/notifications`). That is configuration only: no real Apple event has been seen arrive. The database can
therefore have rows: never assume it is empty. Every step below needs Nick's approval; none of it has been run.

**Render deploys GitHub `main` by itself.** This version must not reach `main` before step 5: with credits on and
without migration 4 its queries fail, and once migration 4 is there the version before must not run with credits on.
Keep it on its own branch until step 5, or turn auto-deploy off for the whole procedure and deploy one named commit.

1. **What is there now, and a current backup.** Read the revision Render runs, `CREDITS_ENABLED`, the number of
   instances and whether a deploy is in progress. As the database owner: `SELECT version FROM schema_migrations`
   (1–3, not 4); the rows of `accounts`, `credit_balances`, `store_transactions`, `operations` (and how many are
   `reserved`), `ledger_entries` and `store_notifications`; and the notes migration 4 will write, counted apart:
   `SELECT count(*) FROM store_transactions WHERE refund_credits > 0` (one `refund_before_004` each) and
   `SELECT count(*) FROM store_transactions WHERE refund_outstanding > 0` (one `refund_waiting_at_004` each). A purchase
   in both gives two notes: the expected number is the sum of the two counts, not one count with `OR`. From a copy of
   the version running (`7528d3a`): `npm run credits:migrate -- --check`, 0 different. Then `pg_dump --format=custom`,
   kept outside Render.

   Before the pause, whoever holds Apple's App Store Server API key (not in this repository) confirms that the
   notification history can be read for production and sandbox, with one query over the last hour. Without it, do not
   go on: the window of step 2 could not be reconciled. Then write down the time the window begins, just before
   step 2, in UTC.
2. **Pause credits and stop every writer.** Set `CREDITS_ENABLED=false` (Render restarts the service). Wait until that
   deploy is live and no instance of the earlier one is left; `/v1/credits` must answer 404. As the owner, until it is
   so: `SELECT count(*) FROM pg_stat_activity WHERE usename = 'pm_credits_app'` gives 0, with no transaction open.
   During the pause:
   - the published apps (1.7, and 1.8 with its approvals off) do not use `/v1`; `/api/generate` and the rest go on;
   - a build with account credits on (only test builds today) is told that the balance cannot be checked and starts
     nothing paid; its purchases stay unfinished on the phone and are sent again later; its reservations run out, and
     a song saved meanwhile is confirmed later by the late-confirmation rule;
   - `/v1/app-store/notifications` answers 404, so for Apple each notification of the window is not delivered. Apple
     documents retries in production (after about 1, 12, 24, 48 and 72 hours); in sandbox, do not count on one.
3. **Final backup.** A second `pg_dump` once step 2 shows that nothing writes, with the counts of step 1 taken again.
   This is the copy to go back to.
4. **Migration 4, from a fresh copy of this version** (never another person's working copy), as the owner, with
   credits still off and the service's other variables set as for `--check`: `npm run credits:migrate` (it applies only
   `004_credits_by_pack.sql`, in one transaction), then `credits/roles/004_pm_credits_app.sql`, then
   `npm run credits:migrate -- --check`. Expected: 0 different, and as many open notes as the two counts of step 3
   added up (`refund_credits > 0`, then `refund_outstanding > 0`, each counted on its own); by reason, the first count
   is the `refund_before_004` notes and the second the `refund_waiting_at_004` ones.
   **Stop here** if the migration fails (one transaction: nothing changed), if `--check` reports a difference, or if
   the notes are not the ones expected. Credits stay off and nothing is deployed. Then either look into it on the
   database as it is, or go back: export and close the notes the migration wrote and run `--rollback 4` from the same
   copy, or restore the backup of step 3.
5. **Deploy this version, credits still off.** Only now does it reach `main` (or deploy its commit by hand). Check that
   Render runs that commit, the public routes and the logs, as for the previous deployment.
6. **Turn credits on again**: `CREDITS_ENABLED=true`. Check: no `[credits] not started` and no database error in the
   logs; `/v1/credits` without a session answers 401 (not 404 or 503); `/v1/app-store/notifications` refuses a
   payload Apple did not sign with 400 or 422 (not 404 or 503); `npm run credits:migrate -- --check` gives 0 different. Write down the time.
   Then reconcile the window from the time written down in step 1 to this one: ask the App Store Server API for its notification history
   (production and sandbox) and post each signed notification found to `/v1/app-store/notifications`. Each is checked
   by its signature, and one already recorded changes nothing. That needs Apple's API key, which is not in this
   repository.

**Going back, after step 4:**

- A stop, a restart or a suspension of the service, or credits off for a while, never needs migration 4 undone. The
  schema stays; turning credits on again restores every balance.
- If this version misbehaves after step 5 or 6: first `CREDITS_ENABLED=false`, then deploy the version before
  (`7528d3a`) **with credits off**: it does not open the database. Never turn credits on with the version before over
  the schema of migration 4.
- Only if the version before must run with credits on again: undo migration 4 as described above (notes exported and
  closed, `--rollback 4` from a copy of this version, with credits off), then deploy the version before, then credits on.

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
