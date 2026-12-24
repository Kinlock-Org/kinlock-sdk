/**
 * CLI & optional scheduled runner for read-only chain-vs-DB reconciliation (#92).
 *
 * Exits with code 0 when sampled locks match (or lag is within grace), and code 1 on mismatch.
 */
import { pino } from "pino";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { createRpcClient } from "../rpc/client.js";
import { createChainLockInspector, reconcileLocks, scheduleReconciliation } from "./reconcile.js";

const ReconcileEnvSchema = z.object({
  RECONCILE_SAMPLE_SIZE: z.coerce.number().int().min(1).max(200).default(25),
  RECONCILE_STRATEGY: z.enum(["recent", "range", "random"]).default("recent"),
  RECONCILE_START_LOCK_ID: z.coerce.bigint().nonnegative().optional(),
  RECONCILE_GRACE_LEDGERS: z.coerce.number().int().min(0).default(12),
  RECONCILE_GRACE_SECONDS: z.coerce.number().int().min(0).default(60),
  /** When > 0, runs continuously on this interval in ms; when 0 (default), runs once and exits. */
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(0).default(0),
});

export async function runReconcileCli(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const config = loadConfig(env);
  const opts = ReconcileEnvSchema.parse(env);
  const log = pino({ name: "kinlock-reconcile" });
  const { db, close } = createDb(config.DATABASE_URL);
  const rpcClient = createRpcClient(config.STELLAR_RPC_URLS);
  const chain = createChainLockInspector(
    config.STELLAR_RPC_URLS,
    config.STELLAR_NETWORK_PASSPHRASE,
    config.KINLOCK_CONTRACT_ID,
    () => rpcClient.getLatestLedger(),
  );

  const baseOptions = {
    db,
    chain,
    sampleSize: opts.RECONCILE_SAMPLE_SIZE,
    strategy: opts.RECONCILE_STRATEGY,
    startLockId: opts.RECONCILE_START_LOCK_ID,
    graceLedgers: opts.RECONCILE_GRACE_LEDGERS,
    graceSeconds: opts.RECONCILE_GRACE_SECONDS,
  };

  try {
    if (opts.RECONCILE_INTERVAL_MS > 0) {
      const controller = new AbortController();
      for (const sig of ["SIGINT", "SIGTERM"] as const) {
        process.once(sig, () => controller.abort());
      }
      await scheduleReconciliation({
        ...baseOptions,
        intervalMs: opts.RECONCILE_INTERVAL_MS,
        signal: controller.signal,
        onReport: (r) => {
          process.stdout.write(`${JSON.stringify(r)}\n`);
          if (!r.ok)
            log.error({ mismatchCount: r.mismatches.length }, "reconciliation mismatch detected");
        },
        onError: (err) => log.error({ err }, "scheduled reconciliation failed"),
      });
      return 0;
    }
    const report = await reconcileLocks(baseOptions);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.ok) {
      log.error(
        { mismatchCount: report.mismatches.length, lagLedgers: report.lagLedgers },
        "reconciliation mismatch detected",
      );
      return 1;
    }
    log.info(
      { sampledLocks: report.sampledLocks, matchedLocks: report.matchedLocks },
      "reconciliation passed",
    );
    return 0;
  } finally {
    await close();
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  runReconcileCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      pino({ name: "kinlock-reconcile" }).fatal({ err }, "reconciliation job failed");
      process.exitCode = 1;
    },
  );
}
