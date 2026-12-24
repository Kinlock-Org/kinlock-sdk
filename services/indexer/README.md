# Kinlock indexer

Contract events → Postgres → read-only list API (`/locks`, `/locks/:id`, `/payees`, `/health`).
**Lists and dashboards only:** money-moving pages read the chain, never this API.

Settings: see `../../.env.example`. Typed API contract: `src/api/schemas.ts`. Public HTTP API reference: [`docs/API.md`](docs/API.md).

## Run locally

```bash
docker compose up -d                  # from the repo root: local Postgres
cd services/indexer
set -a; . ../../.env; set +a          # your copy of .env.example
pnpm build && pnpm start              # applies migrations, then runs the poller and API
```

## Deploy to testnet (Railway)

Testnet only. One service built from `services/indexer/Dockerfile` (selected by `railway.json`
at the repo root) plus a Railway Postgres database.

1. Create a Railway project, add **Postgres**, then add a service from the GitHub repo
   `Kinlock-Org/kinlock-sdk` (branch `main`). Railway reads `railway.json`.
2. Set the service variables (no secrets in the repo):

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (Railway reference variable) |
   | `STELLAR_RPC_URLS` | `https://soroban-testnet.stellar.org` plus a second testnet provider, comma-separated |
   | `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` |
   | `KINLOCK_CONTRACT_ID` | `contract_id` from `kinlock-contracts/deployments/testnet.json` |
   | `KINLOCK_START_LEDGER` | a ledger at or before the contract's first event (current testnet contract: `5052300`) |
   | `REGISTRY_GIT_URL` | `https://github.com/Kinlock-Org/kinlock-registry` |
   | `REGISTRY_SUBDIR` | `fixtures` (testnet payees) |
   | `RAILWAY_DOCKERFILE_PATH` | `services/indexer/Dockerfile` (needed: `railway up` ignored `railway.json` and fell back to Railpack) |

   Railway provides `PORT`. Generate a public domain for the service to reach the API.
3. Deploy. The container clones the registry, applies migrations, then starts. Check
   `GET /health` returns `"status":"ok"` and `GET /payees` lists the testnet payees with names.
4. **Backups:** `railway postgres pitr enable --service Postgres` turns on point-in-time
   recovery (continuous backups to a Railway bucket), and `railway postgres pitr schedule set
   --daily --service Postgres` adds a daily backup. On the current plan, PITR enabled; the daily
   schedule and on-demand backups were refused ("You do not have access to this resource").
5. **Restore test (once, before calling M2-18 done).** `railway postgres pitr restore --service
   Postgres --at <time> --new-service-name <name> --yes` restores into a **new** service and
   leaves the live database alone. Then either point a copy of the indexer at it, or:
   1. Record `select count(*) from chain_events` and `select last_ledger from indexer_cursor`.
   2. Restore the latest backup onto the volume, then restart the indexer service.
   3. Confirm the cursor went back to the backup's value, the indexer catches up (`/health` ok),
      and `chain_events` reaches at least the recorded count with no gap error in the logs.

**Restarts and stops.** The process exits non-zero on a gap, an unknown event version, or
inconsistent state (`fatal` log "indexer stopped"); Railway restarts it up to 10 times. A
repeating "indexer stopped" needs a human: see the error before anything else. Registry
changes apply on the next restart.

## Current testnet deployment

- Railway project `kinlock-indexer-testnet`, services `indexer` and `Postgres` (PITR enabled).
- API: https://indexer-production-705a.up.railway.app (`/health`, `/locks`, `/payees`).
- Deployed 2026-10-07 from `main` at the sdk#11 merge, contract
  `CCSHDQFRYFC3AHV5NE6ULQW6X2CMG5RPANBORDXJGSUD6UKECASJQBRI`, registry `fixtures/`.


## Chain-vs-DB reconciliation (`pnpm --filter @kinlock/indexer reconcile`)

Read-only verification job (`src/reconcile/`) that samples indexed `locks` and `tranches` rows
from Postgres, simulates `get_lock` on Soroban RPC, compares immutable snapshots, balances,
lock state, and tranche release flags, and prints a structured JSON `ReconcileReport` to stdout.
It performs **zero writes** to Postgres or the chain.

### Exit codes & alerting

- `0` — all sampled locks match on-chain state (or forward-only chain progress falls inside the
  eventual-consistency lag grace window).
- `1` — one or more mismatches were detected (`report.ok === false`), or configuration/RPC failed.
  Cron jobs and Railway scheduled tasks alert directly on non-zero exit and pino `"level":50` logs.

### Manual & scheduled execution

```bash
# One-shot check (suitable for cron / Railway cron / pre-release verification):
pnpm --filter @kinlock/indexer build
RECONCILE_SAMPLE_SIZE=25 RECONCILE_STRATEGY=recent pnpm --filter @kinlock/indexer reconcile

# Continuous periodic check every 5 minutes (300000 ms):
RECONCILE_INTERVAL_MS=300000 pnpm --filter @kinlock/indexer reconcile
```

Optional environment variables:
- `RECONCILE_SAMPLE_SIZE` (`1..200`, default `25`): bounded sample size per run.
- `RECONCILE_STRATEGY` (`recent` | `range` | `random`, default `recent`).
- `RECONCILE_START_LOCK_ID` (optional `u64` bigint when `RECONCILE_STRATEGY=range`).
- `RECONCILE_GRACE_LEDGERS` (default `12`) and `RECONCILE_GRACE_SECONDS` (default `60`):
  grace window so not-yet-ingested forward chain transitions during normal polling lag are
  counted in `skippedWithinGrace` rather than false-positive alerts.
