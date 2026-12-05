/**
 * Fastify list API. FOR LISTS AND DASHBOARDS ONLY: money-moving pages read the chain.
 * Roadmap M2-12. Request and response types: ./schemas.ts.
 *
 * The API is public and read-only, so it is rate limited per client: without a limit it
 * is a free address-graph scraper (every lock by sender, every payee with its payout).
 */
import Fastify, { type FastifyInstance } from "fastify";
import type { ApiDeps } from "./http.js";
import { eventRoutes } from "./routes/events.js";
import { healthRoutes } from "./routes/health.js";
import { lockRoutes } from "./routes/locks.js";
import { payeeRoutes } from "./routes/payees.js";

/** Requests allowed per client in one window. */
export const RATE_LIMIT_MAX = 120;
export const RATE_LIMIT_WINDOW_MS = 60_000;

export interface RateLimiter {
  /** Returns the Retry-After seconds when over the limit, or null when allowed. */
  hit(client: string, now?: number): number | null;
}

/** Fixed-window in-memory limiter. One process, so no shared store is needed. */
export function createRateLimiter(
  opts: { max?: number; windowMs?: number; maxClients?: number } = {},
): RateLimiter {
  const max = opts.max ?? RATE_LIMIT_MAX;
  const windowMs = opts.windowMs ?? RATE_LIMIT_WINDOW_MS;
  const maxClients = opts.maxClients ?? 10_000;
  const clients = new Map<string, { count: number; resetAt: number }>();

  return {
    hit(client, now = Date.now()) {
      const entry = clients.get(client);
      if (!entry || entry.resetAt <= now) {
        // Bound memory: drop expired clients first, and start over if still full.
        if (clients.size >= maxClients) {
          for (const [key, value] of clients) {
            if (value.resetAt <= now) clients.delete(key);
          }
          if (clients.size >= maxClients) clients.clear();
        }
        clients.set(client, { count: 1, resetAt: now + windowMs });
        return null;
      }
      entry.count += 1;
      if (entry.count <= max) return null;
      return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    },
  };
}

export function buildServer(
  deps: ApiDeps,
  opts: { logger?: boolean; rateLimiter?: RateLimiter; trustProxy?: boolean | number } = {},
): FastifyInstance {
  // Off by default: Fastify's default logger writes every request URL, and search
  // queries (payee names, addresses) must not end up in logs (indexer/src/index.ts
  // starts the process with its own pino logger).
  //
  // trustProxy: the service runs behind the platform's reverse proxy, so req.ip would
  // otherwise be the proxy's own address and every client would share one bucket.
  // Fastify v5 ignores a numeric trustProxy, so express hops as a trust function: with
  // "trust one hop" only the socket is trusted, and req.ip is the address the proxy
  // appended (the rightmost XFF entry), never a spoofed prefix a client prepended.
  const hops = opts.trustProxy ?? 1;
  const trustProxy =
    typeof hops === "number" ? (_address: string, hop: number) => hop < hops : hops;
  const app = Fastify({ logger: opts.logger ?? false, trustProxy });
  const limiter = opts.rateLimiter ?? createRateLimiter();

  app.addHook("onRequest", async (req, reply) => {
    // Health checks are polled by the platform; everything else is limited.
    if (req.url === "/health" || req.url.startsWith("/health?")) return;
    const retryAfter = limiter.hit(req.ip);
    if (retryAfter !== null) {
      return reply
        .header("retry-after", String(retryAfter))
        .code(429)
        .send({ error: "rate_limited" });
    }
  });

  app.register(healthRoutes(deps));
  app.register(eventRoutes(deps));
  app.register(lockRoutes(deps));
  app.register(payeeRoutes(deps));
  return app;
}
