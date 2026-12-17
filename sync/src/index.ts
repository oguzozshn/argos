/**
 * Argos sync server: one Cloudflare Worker and one Durable Object holding the
 * operation log in SQLite. The HTTP API is in `sync/README.md`; the storage
 * logic in `core.ts`; the shared types and rules in `src/ortak/sync-protocol.ts`.
 *
 *  GET  /                health check, no token
 *  GET  /v1/whoami       the token's device, head and floor
 *  POST /v1/push         append ops
 *  GET  /v1/pull         ops after a cursor
 *  GET  /v1/state        live records, for a device starting from nothing
 *
 * The Worker checks the token and turns HTTP into calls on the Durable
 * Object; the object never sees a request.
 */

import { DurableObject } from "cloudflare:workers";
import {
  LIMITS,
  SYNC_PROTOCOL_VERSION,
  validatePush,
  type ErrorResponse,
  type OpInput,
  type PullResponse,
  type PushResponse,
  type StateResponse,
  type SyncErrorCode,
} from "../../src/ortak/sync-protocol.ts";
import { deviceFor } from "./auth.ts";
import { ResyncRequired, SyncStore, type Sql } from "./core.ts";

export interface Env {
  SYNC: DurableObjectNamespace<SyncLog>;
  /**
   * The devices and their tokens, as JSON: `{"pc": "…", "phone": "…"}`.
   * Removing a device's entry locks it out without touching the others.
   */
  SYNC_TOKENS: string;
}

/** Compaction runs once a day. */
const COMPACT_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * The Durable Object's methods as the Worker calls them. The stub's own type
 * is derived through RPC serialization types, which recurse without end on
 * `JsonValue`; the methods return plain JSON, so this is what arrives.
 */
type LogRpc = {
  [K in "whoami" | "push" | "pull" | "state"]: (
    ...args: Parameters<SyncLog[K]>
  ) => Promise<ReturnType<SyncLog[K]>>;
};

type Result<T> = { ok: true; value: T } | { ok: false; error: SyncErrorCode; message: string };

export class SyncLog extends DurableObject<Env> {
  private readonly store: SyncStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage;
    const sql: Sql = {
      all: <T,>(query: string, ...params: (string | number | null)[]) =>
        storage.sql.exec(query, ...params).toArray() as T[],
      transaction: <T,>(f: () => T) => storage.transactionSync(f),
    };
    this.store = new SyncStore(sql);
    ctx.blockConcurrencyWhile(async () => {
      if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + COMPACT_EVERY_MS);
    });
  }

  whoami(): { head: number; floor: number } {
    return { head: this.store.head(), floor: this.store.floor() };
  }

  push(device: string, ops: OpInput[]): PushResponse {
    return this.store.push(device, ops, Date.now());
  }

  /**
   * Errors travel back as values: a class thrown across RPC arrives as a
   * plain Error and `instanceof ResyncRequired` would never match.
   */
  pull(since: number, limit: number): Result<PullResponse> {
    try {
      return { ok: true, value: this.store.pull(since, limit) };
    } catch (e) {
      if (e instanceof ResyncRequired) return { ok: false, error: "resync_required", message: e.message };
      throw e;
    }
  }

  state(opts: { prefix?: string; after?: string; limit?: number }): Result<StateResponse> {
    try {
      return { ok: true, value: this.store.state(opts) };
    } catch (e) {
      if (e instanceof RangeError) return { ok: false, error: "bad_request", message: e.message };
      throw e;
    }
  }

  override async alarm(): Promise<void> {
    const r = this.store.compact(Date.now());
    if (r.dropped > 0) console.log(`[sync] compacted ${r.dropped} ops, floor ${r.floor}`);
    await this.ctx.storage.setAlarm(Date.now() + COMPACT_EVERY_MS);
  }
}

/* --- HTTP ------------------------------------------------------------------- */

const CORS = {
  // Bearer tokens, no cookies: any origin may call, only a token gets in.
  // The phone app's web view has its own origin (capacitor://localhost).
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

const STATUS: Record<SyncErrorCode, number> = {
  unauthorized: 401,
  bad_request: 400,
  too_large: 413,
  not_found: 404,
  resync_required: 410,
  internal: 500,
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS },
  });

const fail = (error: SyncErrorCode, message: string): Response =>
  json({ error, message } satisfies ErrorResponse, STATUS[error]);

/** A non-negative integer query parameter, the fallback when absent, or null when malformed. */
function intParam(url: URL, name: string, fallback: number): number | null {
  const v = url.searchParams.get(name);
  if (v === null) return fallback;
  if (!/^\d{1,15}$/.test(v)) return null;
  return Number(v);
}

async function readPush(request: Request): Promise<{ ok: true; ops: OpInput[] } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > LIMITS.pushBytes) return { ok: false, response: fail("too_large", `at most ${LIMITS.pushBytes} bytes`) };
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > LIMITS.pushBytes) {
    return { ok: false, response: fail("too_large", `at most ${LIMITS.pushBytes} bytes`) };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, response: fail("bad_request", "body is not JSON") };
  }
  const v = validatePush(body);
  return v.ok ? { ok: true, ops: v.ops } : { ok: false, response: fail("bad_request", v.reason) };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (url.pathname === "/" && request.method === "GET") return new Response("argos-sync\n");
      if (!url.pathname.startsWith("/v1/")) return fail("not_found", "no such endpoint");

      const device = deviceFor(request.headers.get("Authorization"), env.SYNC_TOKENS);
      if (!device) return fail("unauthorized", "missing or unknown token");
      const log = env.SYNC.get(env.SYNC.idFromName("argos")) as unknown as LogRpc;

      const route = `${request.method} ${url.pathname}`;
      switch (route) {
        case "GET /v1/whoami":
          return json({ device, protocol: SYNC_PROTOCOL_VERSION, ...(await log.whoami()) });

        case "POST /v1/push": {
          const r = await readPush(request);
          if (!r.ok) return r.response;
          return json(await log.push(device, r.ops));
        }

        case "GET /v1/pull": {
          const since = intParam(url, "since", 0);
          const limit = intParam(url, "limit", LIMITS.pullDefault);
          if (since === null || limit === null) return fail("bad_request", "since and limit must be non-negative integers");
          const r = await log.pull(since, limit);
          return r.ok ? json(r.value) : fail(r.error, r.message);
        }

        case "GET /v1/state": {
          const limit = intParam(url, "limit", LIMITS.stateDefault);
          if (limit === null) return fail("bad_request", "limit must be a non-negative integer");
          const prefix = url.searchParams.get("prefix") ?? undefined;
          const after = url.searchParams.get("after") ?? undefined;
          const r = await log.state({ prefix, after, limit });
          return r.ok ? json(r.value) : fail(r.error, r.message);
        }

        default:
          return fail("not_found", "no such endpoint");
      }
    } catch (e) {
      console.error("[sync]", e);
      return fail("internal", "server error");
    }
  },
} satisfies ExportedHandler<Env>;
