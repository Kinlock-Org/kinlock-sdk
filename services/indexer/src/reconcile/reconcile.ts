/**
 * Read-only chain-vs-database reconciliation job (#92).
 *
 * Samples indexed locks from Postgres, reads authoritative on-chain lock state via
 * `get_lock` simulation, compares state/balances/tranches with an eventual-consistency
 * grace window, and emits a structured JSON report without mutating DB or chain state.
 */
import {
  Account,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { asc, desc, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { indexerCursor, locks, tranches } from "../db/schema.js";

export interface OnChainTranche {
  amount: bigint;
  unlockAt: bigint;
  released: boolean;
}

export interface OnChainLockSnapshot {
  id: bigint;
  sender: string;
  payeeId: string | null;
  payout: string;
  token: string;
  total: bigint;
  released: bigint;
  returned: bigint;
  refHash: string;
  state: string;
  expiresAt: bigint;
  createdAt: bigint;
  tranches: OnChainTranche[];
}

export interface ChainLockInspector {
  getLatestLedger(): Promise<number>;
  getLock(lockId: bigint): Promise<OnChainLockSnapshot | null>;
}

export interface ReconcileMismatch {
  lockId: string;
  field: string;
  dbValue: string | null;
  chainValue: string | null;
}

export interface ReconcileReport {
  ok: boolean;
  checkedAt: string;
  latestLedger: number;
  cursorLedger: number | null;
  lagLedgers: number | null;
  withinLagGrace: boolean;
  sampledLocks: number;
  matchedLocks: number;
  skippedWithinGrace: number;
  mismatches: ReconcileMismatch[];
}

export interface ReconcileOptions {
  db: Db;
  chain: ChainLockInspector;
  /** Maximum locks to sample per run (bounded scan). Defaults to 25. */
  sampleSize?: number;
  /** Optional minimum lock id for range-based sampling. */
  startLockId?: bigint | undefined;
  /** Sampling strategy: 'recent' (default), 'range', or 'random'. */
  strategy?: "recent" | "range" | "random";
  /** Grace window in ledgers before flagging post-cursor chain transitions as mismatches. Defaults to 12 (~60s). */
  graceLedgers?: number;
  /** Grace window in seconds for newly updated locks relative to `now`. Defaults to 60s. */
  graceSeconds?: number;
  now?: () => Date;
  random?: () => number;
}

const SIMULATION_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const BytesLikeSchema = z.union([z.instanceof(Uint8Array), z.string().regex(/^[0-9a-fA-F]+$/)]);

const RawStateSchema = z.union([
  z.string(),
  z.tuple([z.string()]).transform(([tag]) => tag),
  z.object({ tag: z.string() }).transform((v) => v.tag),
]);

const RawOnChainLockSchema = z.object({
  id: z.bigint(),
  sender: z.string(),
  payee_id: BytesLikeSchema.nullable().optional(),
  payout: z.string(),
  token: z.string(),
  total: z.bigint(),
  released: z.bigint(),
  returned: z.bigint(),
  ref_hash: BytesLikeSchema,
  state: RawStateSchema,
  expires_at: z.bigint(),
  created_at: z.bigint(),
  tranches: z.array(
    z.object({
      amount: z.bigint(),
      unlock_at: z.bigint(),
      released: z.boolean(),
    }),
  ),
});

function toHex(value: Uint8Array | string): string {
  if (typeof value === "string") return value.toLowerCase();
  return Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createChainLockInspector(
  urls: string[],
  networkPassphrase: string,
  contractId: string,
  getLatestLedger: () => Promise<number>,
): ChainLockInspector {
  if (urls.length === 0) throw new Error("at least one RPC URL is required");
  const contract = new Contract(contractId);
  return {
    getLatestLedger,
    async getLock(lockId: bigint): Promise<OnChainLockSnapshot | null> {
      const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, "0"), {
        fee: "100",
        networkPassphrase,
      })
        .addOperation(contract.call("get_lock", nativeToScVal(lockId, { type: "u64" })))
        .setTimeout(30)
        .build();
      const failures: string[] = [];
      for (const url of urls) {
        let sim: rpc.Api.SimulateTransactionResponse;
        try {
          sim = await new rpc.Server(url, {
            allowHttp: url.startsWith("http://"),
          }).simulateTransaction(tx);
        } catch (err) {
          failures.push(`${url}: ${(err as Error).message}`);
          continue;
        }
        if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
          const msg = "error" in sim ? String(sim.error) : "no result";
          if (msg.includes("LockNotFound") || msg.includes("Error(Contract, #20)")) return null;
          throw new Error(`get_lock(${lockId}) failed: ${msg}`);
        }
        const parsed = RawOnChainLockSchema.parse(scValToNative(sim.result.retval));
        return {
          id: parsed.id,
          sender: parsed.sender,
          payeeId: parsed.payee_id ? toHex(parsed.payee_id) : null,
          payout: parsed.payout,
          token: parsed.token,
          total: parsed.total,
          released: parsed.released,
          returned: parsed.returned,
          refHash: toHex(parsed.ref_hash),
          state: parsed.state,
          expiresAt: parsed.expires_at,
          createdAt: parsed.created_at,
          tranches: parsed.tranches.map((t) => ({
            amount: t.amount,
            unlockAt: t.unlock_at,
            released: t.released,
          })),
        };
      }
      throw new Error(`get_lock(${lockId}): all RPC providers failed: ${failures.join("; ")}`);
    },
  };
}

type LockRow = typeof locks.$inferSelect;
type TrancheRow = typeof tranches.$inferSelect;

function isForwardProgressOnly(
  dbLock: LockRow,
  dbTranches: TrancheRow[],
  chainLock: OnChainLockSnapshot,
): boolean {
  if (
    dbLock.sender !== chainLock.sender ||
    dbLock.payeeId !== chainLock.payeeId ||
    dbLock.payout !== chainLock.payout ||
    dbLock.token !== chainLock.token ||
    dbLock.total !== chainLock.total ||
    dbLock.refHash !== chainLock.refHash ||
    BigInt(Math.floor(dbLock.expiresAt.getTime() / 1000)) !== chainLock.expiresAt ||
    dbTranches.length !== chainLock.tranches.length
  ) {
    return false;
  }
  if (chainLock.released < dbLock.released || chainLock.returned < dbLock.returned) return false;
  if (dbLock.state !== chainLock.state && dbLock.state !== "Open") return false;
  for (let i = 0; i < dbTranches.length; i++) {
    const dt = dbTranches[i];
    const ct = chainLock.tranches[i];
    if (!dt || !ct) return false;
    if (
      dt.amount !== ct.amount ||
      BigInt(Math.floor(dt.unlockAt.getTime() / 1000)) !== ct.unlockAt
    ) {
      return false;
    }
    if (dt.released && !ct.released) return false;
  }
  return true;
}

function diffLock(
  dbLock: LockRow,
  dbTranches: TrancheRow[],
  chainLock: OnChainLockSnapshot | null,
): ReconcileMismatch[] {
  const id = dbLock.id.toString();
  if (!chainLock) {
    return [{ lockId: id, field: "exists", dbValue: dbLock.state, chainValue: null }];
  }
  const out: ReconcileMismatch[] = [];
  const check = (field: string, dbVal: string | null, chainVal: string | null) => {
    if (dbVal !== chainVal) out.push({ lockId: id, field, dbValue: dbVal, chainValue: chainVal });
  };
  check("sender", dbLock.sender, chainLock.sender);
  check("payeeId", dbLock.payeeId, chainLock.payeeId);
  check("payout", dbLock.payout, chainLock.payout);
  check("token", dbLock.token, chainLock.token);
  check("total", dbLock.total.toString(), chainLock.total.toString());
  check("released", dbLock.released.toString(), chainLock.released.toString());
  check("returned", dbLock.returned.toString(), chainLock.returned.toString());
  check("refHash", dbLock.refHash, chainLock.refHash);
  check("state", dbLock.state, chainLock.state);
  const dbExp = BigInt(Math.floor(dbLock.expiresAt.getTime() / 1000)).toString();
  check("expiresAt", dbExp, chainLock.expiresAt.toString());
  check("tranches.length", String(dbTranches.length), String(chainLock.tranches.length));
  const len = Math.min(dbTranches.length, chainLock.tranches.length);
  for (let i = 0; i < len; i++) {
    const dt = dbTranches[i];
    const ct = chainLock.tranches[i];
    if (!dt || !ct) continue;
    check(`tranches[${i}].amount`, dt.amount.toString(), ct.amount.toString());
    const dbUnlock = BigInt(Math.floor(dt.unlockAt.getTime() / 1000)).toString();
    check(`tranches[${i}].unlockAt`, dbUnlock, ct.unlockAt.toString());
    check(`tranches[${i}].released`, String(dt.released), String(ct.released));
  }
  return out;
}

async function sampleDbLocks(
  db: Db,
  sampleSize: number,
  strategy: "recent" | "range" | "random",
  startLockId: bigint | undefined,
  random: () => number,
): Promise<LockRow[]> {
  if (strategy === "range") {
    return db
      .select()
      .from(locks)
      .where(gte(locks.id, startLockId ?? 0n))
      .orderBy(asc(locks.id))
      .limit(sampleSize);
  }
  const poolLimit = strategy === "random" ? Math.min(sampleSize * 4, 500) : sampleSize;
  const rows = await db.select().from(locks).orderBy(desc(locks.id)).limit(poolLimit);
  if (strategy !== "random" || rows.length <= sampleSize) return rows;
  const copy = [...rows];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = copy[i] as LockRow;
    copy[i] = copy[j] as LockRow;
    copy[j] = tmp;
  }
  return copy.slice(0, sampleSize);
}

export async function reconcileLocks(options: ReconcileOptions): Promise<ReconcileReport> {
  const sampleSize = options.sampleSize ?? 25;
  if (!Number.isInteger(sampleSize) || sampleSize <= 0) {
    throw new Error("sampleSize must be a positive integer");
  }
  const strategy = options.strategy ?? "recent";
  const graceLedgers = options.graceLedgers ?? 12;
  const graceSeconds = options.graceSeconds ?? 60;
  const nowDate = (options.now ?? (() => new Date()))();
  const random = options.random ?? Math.random;

  const [cursorRow] = await options.db.select().from(indexerCursor).limit(1);
  const latestLedger = await options.chain.getLatestLedger();
  const cursorLedger = cursorRow ? Number(cursorRow.lastLedger) : null;
  const lagLedgers = cursorLedger !== null ? Math.max(0, latestLedger - cursorLedger) : null;
  const withinLagGrace = lagLedgers !== null && lagLedgers > 0 && lagLedgers <= graceLedgers;

  const sampled = await sampleDbLocks(
    options.db,
    sampleSize,
    strategy,
    options.startLockId,
    random,
  );
  const ids = sampled.map((l) => l.id);
  const trancheRows =
    ids.length > 0
      ? await options.db
          .select()
          .from(tranches)
          .where(inArray(tranches.lockId, ids))
          .orderBy(asc(tranches.idx))
      : [];
  const tranchesByLock = new Map<bigint, TrancheRow[]>();
  for (const t of trancheRows) {
    const list = tranchesByLock.get(t.lockId) ?? [];
    list.push(t);
    tranchesByLock.set(t.lockId, list);
  }

  const mismatches: ReconcileMismatch[] = [];
  let matchedLocks = 0;
  let skippedWithinGrace = 0;

  for (const dbLock of sampled) {
    const dbTranches = tranchesByLock.get(dbLock.id) ?? [];
    const chainLock = await options.chain.getLock(dbLock.id);
    const diffs = diffLock(dbLock, dbTranches, chainLock);
    if (diffs.length === 0) {
      matchedLocks++;
      continue;
    }
    const ageSeconds = (nowDate.getTime() - dbLock.createdAt.getTime()) / 1000;
    const withinTimeGrace = ageSeconds >= 0 && ageSeconds <= graceSeconds;
    if (
      chainLock &&
      (withinLagGrace || withinTimeGrace) &&
      isForwardProgressOnly(dbLock, dbTranches, chainLock)
    ) {
      skippedWithinGrace++;
      continue;
    }
    mismatches.push(...diffs);
  }

  return {
    ok: mismatches.length === 0,
    checkedAt: nowDate.toISOString(),
    latestLedger,
    cursorLedger,
    lagLedgers,
    withinLagGrace,
    sampledLocks: sampled.length,
    matchedLocks,
    skippedWithinGrace,
    mismatches,
  };
}

export interface ScheduledReconcileOptions extends ReconcileOptions {
  intervalMs: number;
  signal: AbortSignal;
  onReport?: (report: ReconcileReport) => void;
  onError?: (error: unknown) => void;
}

export async function scheduleReconciliation(opts: ScheduledReconcileOptions): Promise<void> {
  if (opts.intervalMs <= 0) throw new Error("intervalMs must be positive");
  while (!opts.signal.aborted) {
    try {
      const report = await reconcileLocks(opts);
      opts.onReport?.(report);
    } catch (err) {
      opts.onError?.(err);
    }
    if (opts.signal.aborted) break;
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        opts.signal.removeEventListener("abort", onAbort);
        resolve();
      }, opts.intervalMs);
      opts.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
