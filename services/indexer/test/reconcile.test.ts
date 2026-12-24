import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { indexerCursor, locks, tranches } from "../src/db/schema.js";
import { ingestBatch } from "../src/ingest/poller.js";
import {
  type ChainLockInspector,
  type OnChainLockSnapshot,
  reconcileLocks,
  scheduleReconciliation,
} from "../src/reconcile/reconcile.js";
import {
  CONTRACT_ID,
  fakeRpc,
  fixture,
  fixtureLocks,
  freshDb,
  START_LEDGER,
  snapshot,
} from "./helpers/fixtures.js";

let db: Db;

beforeEach(async () => {
  ({ db } = await freshDb());
  await ingestBatch({
    db,
    rpc: fakeRpc(fixture.events),
    locks: fixtureLocks(),
    contractId: CONTRACT_ID,
    startLedger: START_LEDGER,
    pageSize: 100,
  });
}, 60_000);

async function chainMirrorFromDb(
  targetDb: Db,
  latestLedger: number,
  mutate?: (map: Map<bigint, OnChainLockSnapshot>) => void,
): Promise<ChainLockInspector> {
  const dbLocks = await targetDb.select().from(locks);
  const dbTranches = await targetDb.select().from(tranches);
  const map = new Map<bigint, OnChainLockSnapshot>();
  for (const l of dbLocks) {
    const ts = dbTranches
      .filter((t) => t.lockId === l.id)
      .sort((a, b) => a.idx - b.idx)
      .map((t) => ({
        amount: t.amount,
        unlockAt: BigInt(Math.floor(t.unlockAt.getTime() / 1000)),
        released: t.released,
      }));
    map.set(l.id, {
      id: l.id,
      sender: l.sender,
      payeeId: l.payeeId,
      payout: l.payout,
      token: l.token,
      total: l.total,
      released: l.released,
      returned: l.returned,
      refHash: l.refHash,
      state: l.state,
      expiresAt: BigInt(Math.floor(l.expiresAt.getTime() / 1000)),
      createdAt: BigInt(Math.floor(l.createdAt.getTime() / 1000)),
      tranches: ts,
    });
  }
  mutate?.(map);
  return {
    async getLatestLedger() {
      return latestLedger;
    },
    async getLock(lockId) {
      return map.get(lockId) ?? null;
    },
  };
}

describe("reconcileLocks: read-only chain-vs-DB reconciliation (#92)", () => {
  it("reports ok=true and does not mutate any DB table when chain matches indexed testnet fixtures", async () => {
    const before = await snapshot(db);
    const chain = await chainMirrorFromDb(db, 6_000_000);
    const report = await reconcileLocks({
      db,
      chain,
      now: () => new Date("2026-12-24T00:00:00Z"),
    });

    expect(report.ok).toBe(true);
    expect(report.sampledLocks).toBe(2);
    expect(report.matchedLocks).toBe(2);
    expect(report.skippedWithinGrace).toBe(0);
    expect(report.mismatches).toEqual([]);
    expect(await snapshot(db)).toEqual(before);
  });

  it("detects state, balance, tranche, and missing-on-chain mismatches when caught up", async () => {
    const [cursorLock] = await db.select().from(locks).where(eq(locks.id, 1n));
    expect(cursorLock).toBeDefined();

    const chain = await chainMirrorFromDb(db, 5_060_000, (m) => {
      const l1 = m.get(1n);
      if (l1) {
        l1.state = "Completed";
        l1.released = 100000000n;
        l1.returned = 0n;
        if (l1.tranches[1]) l1.tranches[1].released = true;
      }
      m.delete(2n);
    });

    const report = await reconcileLocks({
      db,
      chain,
      graceLedgers: 5,
      now: () => new Date("2026-12-24T00:00:00Z"),
    });

    expect(report.ok).toBe(false);
    expect(report.mismatches).toEqual(
      expect.arrayContaining([
        { lockId: "1", field: "released", dbValue: "50000000", chainValue: "100000000" },
        { lockId: "1", field: "returned", dbValue: "50000000", chainValue: "0" },
        { lockId: "1", field: "state", dbValue: "Declined", chainValue: "Completed" },
        { lockId: "1", field: "tranches[1].released", dbValue: "false", chainValue: "true" },
        { lockId: "2", field: "exists", dbValue: "Refunded", chainValue: null },
      ]),
    );
  });

  it("tolerates forward chain progress within the ledger lag grace window but still flags immutable-field corruption", async () => {
    await db
      .update(locks)
      .set({ state: "Open", released: 0n, returned: 0n, endReason: null })
      .where(eq(locks.id, 2n));

    const [cursor] = await db.select().from(indexerCursor);
    const latestFromDb = Number(cursor?.lastLedger ?? 0n) + 5; // within 12 ledgers of fixture cursor
    const forwardChain = await chainMirrorFromDb(db, latestFromDb, (m) => {
      const l2 = m.get(2n);
      if (l2) {
        l2.state = "Refunded";
        l2.returned = 30000000n;
      }
    });

    const okReport = await reconcileLocks({
      db,
      chain: forwardChain,
      graceLedgers: 12,
      now: () => new Date("2026-12-24T00:00:00Z"),
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.skippedWithinGrace).toBe(1);

    const tamperedChain = await chainMirrorFromDb(db, latestFromDb, (m) => {
      const l2 = m.get(2n);
      if (l2) l2.payout = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    });
    const badReport = await reconcileLocks({
      db,
      chain: tamperedChain,
      graceLedgers: 12,
      now: () => new Date("2026-12-24T00:00:00Z"),
    });
    expect(badReport.ok).toBe(false);
    expect(badReport.mismatches[0]?.field).toBe("payout");
  });

  it("supports bounded sampling across recent, range, and random strategies", async () => {
    const chain = await chainMirrorFromDb(db, 6_000_000);

    const recent = await reconcileLocks({ db, chain, sampleSize: 1, strategy: "recent" });
    expect(recent.sampledLocks).toBe(1);
    expect(recent.matchedLocks).toBe(1);

    const ranged = await reconcileLocks({
      db,
      chain,
      sampleSize: 5,
      strategy: "range",
      startLockId: 2n,
    });
    expect(ranged.sampledLocks).toBe(1);

    const randomized = await reconcileLocks({
      db,
      chain,
      sampleSize: 1,
      strategy: "random",
      random: () => 0.1,
    });
    expect(randomized.sampledLocks).toBe(1);
    expect(randomized.ok).toBe(true);
  });

  it("runs scheduled reconciliation iterations and stops cleanly on abort", async () => {
    const chain = await chainMirrorFromDb(db, 6_000_000);
    const controller = new AbortController();
    const reports: boolean[] = [];

    await scheduleReconciliation({
      db,
      chain,
      intervalMs: 10,
      signal: controller.signal,
      onReport: (r) => {
        reports.push(r.ok);
        if (reports.length >= 2) controller.abort();
      },
    });

    expect(reports).toEqual([true, true]);
  });
});
