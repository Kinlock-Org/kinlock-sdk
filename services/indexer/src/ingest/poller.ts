/**
 * Polls getEvents from the persisted cursor, writes idempotently on (tx_hash, event_index),
 * and STOPS with an alert on any gap. Never skips a gap silently. Roadmap M2-09.
 *
 * One batch = one RPC page = one database transaction: the events, their effects and the cursor
 * commit together, so a crash at any point resumes from the last committed page. Replaying a
 * page writes nothing new, because handlers run only for events that weren't stored yet.
 */
import type { Db } from "../db/client.js";
import { chainEvents } from "../db/schema.js";
import { handlerFor } from "../handlers/index.js";
import {
  type DecodedEvent,
  InconsistentStateError,
  type TrancheSchedule,
  UnsupportedEventError,
} from "../handlers/types.js";
import { type EventsPage, ledgerOfCursor, type RpcClient } from "../rpc/client.js";
import type { LockReader } from "../rpc/locks.js";
import { readCursor, saveCursor } from "./cursor.js";
import { DecodeError, decodeEvent } from "./decode.js";

/** History the indexer needs is no longer available from RPC. Needs a human (backfill). */
export class GapError extends Error {
  override name = "GapError";
}

export interface IngestDeps {
  db: Db;
  rpc: RpcClient;
  locks: LockReader;
  contractId: string;
  /** Ledger to start from when no cursor exists (the contract's deploy ledger). */
  startLedger: number;
  pageSize?: number;
}

export interface BatchResult {
  received: number;
  stored: number;
  lastLedger: number;
  latestLedger: number;
}

/** Fetch and apply one page. Throws (and commits nothing) on a gap or an unhandled event. */
export async function ingestBatch(deps: IngestDeps): Promise<BatchResult> {
  const { db, rpc, contractId } = deps;
  const limit = deps.pageSize ?? 100;
  const cursor = await readCursor(db);

  let page: EventsPage;
  let resumeLedger: number;
  if (cursor?.lastEventId) {
    resumeLedger = Number(cursor.lastLedger);
    page = await rpc.getEvents({ contractId, cursor: cursor.lastEventId, limit });
  } else {
    resumeLedger = deps.startLedger;
    page = await rpc.getEvents({ contractId, startLedger: deps.startLedger, limit });
  }
  // A resume point older than the RPC's retained history means events may be missing.
  if (resumeLedger < page.oldestLedger) {
    throw new GapError(
      `resume ledger ${resumeLedger} is older than RPC history (oldest ${page.oldestLedger})`,
    );
  }

  const events = page.events.map(decodeEvent);
  for (const event of events) handlerFor(event); // unknown type/version: stop before writing

  const tranches = new Map<bigint, TrancheSchedule[]>();
  for (const event of events) {
    if (event.type === "LockCreated" && typeof event.key === "bigint") {
      tranches.set(event.key, await deps.locks.tranches(event.key));
    }
  }

  const lastLedger = ledgerOfCursor(page.cursor);
  let stored = 0;
  await db.transaction(async (tx) => {
    for (const event of events) {
      if (await storeEvent(tx, event)) {
        await handlerFor(event)(tx, event, { tranches });
        stored++;
      }
    }
    await saveCursor(tx, { lastLedger: BigInt(lastLedger), lastEventId: page.cursor });
  });
  return { received: events.length, stored, lastLedger, latestLedger: page.latestLedger };
}

/** Append to chain_events. False if this (tx_hash, event_index) was already stored. */
async function storeEvent(db: Db, event: DecodedEvent): Promise<boolean> {
  const inserted = await db
    .insert(chainEvents)
    .values({
      eventType: event.type,
      schemaVersion: event.schemaVersion,
      ledger: BigInt(event.ledger),
      ledgerTime: event.ledgerTime,
      txHash: event.txHash,
      eventIndex: event.eventIndex,
      payload: toJson(event),
    })
    .onConflictDoNothing({ target: [chainEvents.txHash, chainEvents.eventIndex] })
    .returning({ id: chainEvents.id });
  return inserted.length === 1;
}

/**
 * Only the fields the API serves are persisted. Sender, payee, payout and ref hash stay in
 * chain_events' columns or out of the database entirely: keeping the full event payload would
 * build a durable sender→payee→payout linkage graph the app deliberately avoids (C4).
 */
const STORED_PAYLOAD_FIELDS = ["amount", "idx", "reason", "schema_version"] as const;

/** The decoded event as JSON: bigints become decimal strings (never numbers). */
function toJson(event: DecodedEvent): unknown {
  const payload: Record<string, unknown> = { key: event.key };
  for (const field of STORED_PAYLOAD_FIELDS) {
    const value = event.payload[field];
    if (value !== undefined) payload[field] = value;
  }
  return JSON.parse(
    JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}

export interface PollerOptions extends IngestDeps {
  intervalMs: number;
  signal: AbortSignal;
  onBatch?: (result: BatchResult) => void;
  onError?: (err: unknown, delayMs: number) => void;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

/** Sleep for `ms` or until `signal` aborts. Removes listener when done to prevent leaks. */
export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Errors that will fail the same way on every retry: a history gap, state that contradicts the
 * event stream, or an event this indexer can't decode or handle. These stop the process so a
 * human is alerted; retrying them would only hide the outage behind warnings.
 */
function isPermanent(err: unknown): boolean {
  return (
    err instanceof GapError ||
    err instanceof InconsistentStateError ||
    err instanceof DecodeError ||
    err instanceof UnsupportedEventError
  );
}

/** Ingest until aborted. Pages back-to-back while behind; waits `intervalMs` once caught up. */
export async function runPoller(options: PollerOptions): Promise<void> {
  const minRetryDelayMs = options.minRetryDelayMs ?? 1_000;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;
  let currentDelay = minRetryDelayMs;

  while (!options.signal.aborted) {
    try {
      const result = await ingestBatch(options);
      currentDelay = minRetryDelayMs;
      options.onBatch?.(result);
      if (result.received === 0 && result.lastLedger >= result.latestLedger - 1) {
        await sleepWithAbort(options.intervalMs, options.signal);
      }
    } catch (err) {
      if (isPermanent(err)) throw err;
      if (options.signal.aborted) {
        break;
      }
      const delay = currentDelay;
      options.onError?.(err, delay);
      await sleepWithAbort(delay, options.signal);
      currentDelay = Math.min(currentDelay * 2, maxRetryDelayMs);
    }
  }
}
