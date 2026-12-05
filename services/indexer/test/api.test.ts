import { beforeAll, describe, expect, it } from "vitest";
import { buildServer, createRateLimiter } from "../src/api/server.js";
import type { Db } from "../src/db/client.js";
import { ingestBatch } from "../src/ingest/poller.js";
import { syncRegistry } from "../src/registry/sync.js";
import {
  CONTRACT_ID,
  fakeRpc,
  fixture,
  fixtureLocks,
  freshDb,
  REGISTRY_FIXTURES,
  START_LEDGER,
} from "./helpers/fixtures.js";

const KE = "4485665bae55d2562f20ad82cec50c8aaa99ddf613b982509711a6b474ded0ba";
const PH = "a7815d079f7663968e7ce11c3765009a09c5daccb4a123a9102d3f7567d43866";
const SENDER = "GBBUI4N57S3TBUZTUKQPKWY5DERT2ZHQN4LLQZ747W7CD5HU3FGHWDH3";

let db: Db;
let indexedLedger: number;

function app(tip: () => Promise<number> = async () => indexedLedger + 3) {
  return buildServer({ db, latestLedger: tip, maxLagLedgers: 10 }, { logger: false });
}

async function get(path: string, tip?: () => Promise<number>) {
  const res = await app(tip).inject({ method: "GET", url: path });
  return { status: res.statusCode, body: res.json() };
}

beforeAll(async () => {
  ({ db } = await freshDb());
  const r = await ingestBatch({
    db,
    rpc: fakeRpc(fixture.events),
    locks: fixtureLocks(),
    contractId: CONTRACT_ID,
    startLedger: START_LEDGER,
  });
  indexedLedger = r.lastLedger;
  await syncRegistry(db, REGISTRY_FIXTURES);
}, 60_000);

describe("GET /locks", () => {
  it("lists newest first, labeled as indexer data, amounts as strings", async () => {
    const { status, body } = await get("/locks");
    expect(status).toBe(200);
    expect(body.source).toBe("indexer");
    expect(body.indexedLedger).toBe(indexedLedger);
    expect(body.locks.map((l: { id: string }) => l.id)).toEqual(["2", "1"]);
    expect(body.locks[1]).toMatchObject({
      total: "100000000",
      released: "50000000",
      returned: "50000000",
      state: "Declined",
      endReason: "Declined",
    });
    expect(body.next).toBeNull();
  });

  it("filters by sender, payee and state", async () => {
    expect((await get(`/locks?sender=${SENDER}`)).body.locks).toHaveLength(2);
    expect(
      (await get(`/locks?payee_id=${PH}`)).body.locks.map((l: { id: string }) => l.id),
    ).toEqual(["2"]);
    expect(
      (await get("/locks?state=Declined")).body.locks.map((l: { id: string }) => l.id),
    ).toEqual(["1"]);
    expect(
      (await get("/locks?state=Refunded")).body.locks.map((l: { id: string }) => l.id),
    ).toEqual(["2"]);
    expect((await get("/locks?state=Completed")).body.locks).toEqual([]);
    const KE_REF = "dee2634ab9acdbfff6fe5c0595fcda66c0897d1c6968c290745da4f384e3ee5e";
    expect(
      (await get(`/locks?payee_id=${KE}&ref_hash=${KE_REF}`)).body.locks.map(
        (l: { id: string }) => l.id,
      ),
    ).toEqual(["1"]);
    expect((await get(`/locks?payee_id=${PH}&ref_hash=${KE_REF}`)).body.locks).toEqual([]);
  });

  it("pages with limit and before", async () => {
    const first = await get("/locks?limit=1");
    expect(first.body.locks.map((l: { id: string }) => l.id)).toEqual(["2"]);
    expect(first.body.next).toBe("2");
    const second = await get(`/locks?limit=1&before=${first.body.next}`);
    expect(second.body.locks.map((l: { id: string }) => l.id)).toEqual(["1"]);
    expect(second.body.next).toBeNull();
  });

  it("rejects bad filters with 400", async () => {
    for (const q of [
      "sender=GABC",
      "payee_id=xyz",
      "state=Lost",
      "limit=0",
      "limit=101",
      "before=-1",
    ]) {
      const { status, body } = await get(`/locks?${q}`);
      expect(status, q).toBe(400);
      expect(body.error).toBe("bad_request");
    }
  });
});

describe("GET /locks/:id", () => {
  it("returns the lock with its tranches", async () => {
    const { status, body } = await get("/locks/1");
    expect(status).toBe(200);
    expect(body.source).toBe("indexer");
    expect(body.lock.tranches).toEqual([
      expect.objectContaining({ idx: 0, amount: "50000000", released: true }),
      expect.objectContaining({ idx: 1, amount: "50000000", released: false, releaseTx: null }),
    ]);
    expect(body.lock.tranches[0].unlockAt).toBe(new Date(1791299418 * 1000).toISOString());
  });

  it("404s an unknown lock and 400s a bad id", async () => {
    expect((await get("/locks/99")).status).toBe(404);
    expect((await get("/locks/abc")).status).toBe(400);
    expect((await get("/locks/18446744073709551616")).status).toBe(400); // 2^64
  });
});

describe("GET /payees", () => {
  it("lists every payee with its registry display data", async () => {
    const { body } = await get("/payees");
    expect(body.source).toBe("indexer");
    expect(body.payees).toHaveLength(3);
    expect(body.payees.find((p: { payeeId: string }) => p.payeeId === KE)).toMatchObject({
      slug: "ke-kinlock-test-school",
      country: "KE",
      localCurrency: "KES",
      city: "Nairobi",
      attesterHandle: "kinlock-testnet-attester-1",
      status: "Active",
    });
  });

  it("filters by category, country and text", async () => {
    const ids = async (q: string) =>
      (await get(`/payees?${q}`)).body.payees.map((p: { payeeId: string }) => p.payeeId);
    expect(await ids(`payee_id=${KE}`)).toEqual([KE]);
    expect(await ids("category=Rent")).toEqual([PH]);
    expect(await ids("country=KE")).toEqual([KE]);
    expect(await ids("q=rentals")).toEqual([PH]);
    expect(await ids("q=kinlock%20test")).toHaveLength(3);
    expect(await ids("q=%25")).toEqual([]); // % is a literal, not a wildcard
  });

  it("pages with limit and after", async () => {
    const first = await get("/payees?limit=2");
    expect(first.body.payees).toHaveLength(2);
    const second = await get(`/payees?limit=2&after=${first.body.next}`);
    expect(second.body.payees).toHaveLength(1);
    expect(second.body.next).toBeNull();
  });

  it("rejects bad filters with 400", async () => {
    for (const q of ["country=ke", "country=KEN", "category=Health", "after=zz", "payee_id=KE"]) {
      expect((await get(`/payees?${q}`)).status, q).toBe(400);
    }
  });
});

describe("GET /health", () => {
  it("is ok within the lag limit", async () => {
    const { status, body } = await get("/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: "ok",
      indexedLedger,
      latestLedger: indexedLedger + 3,
      lagLedgers: 3,
    });
    expect(body.lastBatchAt).not.toBeNull();
  });

  it("is lagging (503) beyond the limit", async () => {
    const { status, body } = await get("/health", async () => indexedLedger + 11);
    expect(status).toBe(503);
    expect(body).toMatchObject({ status: "lagging", lagLedgers: 11 });
  });

  it("is unknown (503) when the chain tip can't be read", async () => {
    const { status, body } = await get("/health", async () => {
      throw new Error("rpc down");
    });
    expect(status).toBe(503);
    expect(body).toMatchObject({ status: "unknown", latestLedger: null, indexedLedger });
  });
});

describe("public list API hardening", () => {
  it("429s past the per-client limit and sets Retry-After", async () => {
    const limited = buildServer(
      { db, latestLedger: async () => indexedLedger + 3, maxLagLedgers: 10 },
      { logger: false, rateLimiter: createRateLimiter({ max: 2, windowMs: 60_000 }) },
    );
    const hit = () => limited.inject({ method: "GET", url: "/payees?limit=1" });
    expect((await hit()).statusCode).toBe(200);
    expect((await hit()).statusCode).toBe(200);
    const third = await hit();
    expect(third.statusCode).toBe(429);
    expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
    expect(third.json()).toMatchObject({ error: "rate_limited" });
  });

  it("keys the limit on the forwarded client IP, not the proxy socket", async () => {
    const limited = buildServer(
      { db, latestLedger: async () => indexedLedger + 3, maxLagLedgers: 10 },
      {
        logger: false,
        trustProxy: 1,
        rateLimiter: createRateLimiter({ max: 1, windowMs: 60_000 }),
      },
    );
    const hit = (clientIp: string) =>
      limited.inject({
        method: "GET",
        url: "/payees?limit=1",
        remoteAddress: "10.0.0.5", // the proxy's own address, shared by every client
        headers: { "x-forwarded-for": clientIp },
      });
    expect((await hit("203.0.113.1")).statusCode).toBe(200);
    // The same client is limited ...
    expect((await hit("203.0.113.1")).statusCode).toBe(429);
    // ... while another client behind the same proxy keeps its own bucket.
    expect((await hit("203.0.113.2")).statusCode).toBe(200);
    // A client-prepended, spoofed XFF entry is ignored: only the hop the proxy appended
    // counts, so 203.0.113.2 stays limited rather than resetting under a fake address.
    expect((await hit("198.51.100.9, 203.0.113.2")).statusCode).toBe(429);
    expect((await hit("198.51.100.9, 203.0.113.3")).statusCode).toBe(200);
  });

  it("never rate limits the health check", async () => {
    const limited = buildServer(
      { db, latestLedger: async () => indexedLedger + 3, maxLagLedgers: 10 },
      { logger: false, rateLimiter: createRateLimiter({ max: 1 }) },
    );
    for (let i = 0; i < 5; i++) {
      expect((await limited.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    }
  });

  it("refuses a bare ref_hash lookup (no free payee/address oracle)", async () => {
    const { status, body } = await get(`/locks?ref_hash=${KE}`);
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "invalid_query" });
  });

  it("allows ref_hash when scoped to a payee or sender", async () => {
    expect((await get(`/locks?ref_hash=${KE}&payee_id=${PH}`)).status).toBe(200);
    expect((await get(`/locks?ref_hash=${KE}&sender=${SENDER}`)).status).toBe(200);
  });
});

describe("GET /events/:txHash/:eventIndex", () => {
  const RELEASE_TX = fixture.events.find(
    (e) => (e.topicJson[0] as { symbol: string }).symbol === "released",
  );

  it("returns the stored event with its lock id and fields", async () => {
    const { status, body } = await get(`/events/${RELEASE_TX?.txHash}/1`);
    expect(status).toBe(200);
    expect(body.source).toBe("indexer");
    expect(body.event).toMatchObject({
      type: "Released",
      schemaVersion: 1,
      txHash: RELEASE_TX?.txHash,
      eventIndex: 1,
      payload: { key: "1", idx: 0, amount: "50000000" },
    });
  });

  it("404s an event it hasn't stored and 400s malformed input", async () => {
    expect((await get(`/events/${RELEASE_TX?.txHash}/7`)).status).toBe(404);
    expect((await get("/events/xyz/1")).status).toBe(400);
    expect((await get(`/events/${RELEASE_TX?.txHash}/-1`)).status).toBe(400);
  });
});
