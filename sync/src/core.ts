/**
 * The sync server's storage: an operation log and the records it builds, in
 * SQLite. Not tied to Cloudflare: it takes any `Sql` that can run a query, so
 * the Durable Object uses its own storage and the tests use `node:sqlite`.
 *
 * Everything here is synchronous. In a Durable Object, writes made without an
 * `await` between them commit together, so a push is stored whole or not at
 * all; `transaction` makes the same true elsewhere.
 */

import {
  LIMITS,
  applyOp,
  type JsonObject,
  type Op,
  type OpInput,
  type PullResponse,
  type PushResponse,
  type PushResult,
  type RecordState,
  type StateResponse,
} from "../../src/ortak/sync-protocol.ts";

export interface Sql {
  /** Runs one statement and returns its rows. */
  all<T = Record<string, unknown>>(query: string, ...params: (string | number | null)[]): T[];
  /** Runs `f` atomically. */
  transaction<T>(f: () => T): T;
}

/** Ops older than this are dropped from the log; the records they built stay. */
export const RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ops (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     op_id TEXT NOT NULL UNIQUE,
     device TEXT NOT NULL,
     collection TEXT NOT NULL,
     record_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     body TEXT,
     client_time TEXT NOT NULL,
     server_time INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS records (
     collection TEXT NOT NULL,
     record_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     deleted INTEGER NOT NULL,
     body TEXT,
     PRIMARY KEY (collection, record_id)
   )`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
];

/** Thrown when a client's cursor points before the oldest op still kept. */
export class ResyncRequired extends Error {}

interface OpRow {
  seq: number;
  op_id: string;
  device: string;
  collection: string;
  record_id: string;
  kind: Op["kind"];
  body: string | null;
  client_time: string;
  server_time: number;
}

interface RecordRow {
  collection: string;
  record_id: string;
  seq: number;
  deleted: number;
  body: string | null;
}

const toOp = (r: OpRow): Op => ({
  seq: r.seq,
  opId: r.op_id,
  device: r.device,
  collection: r.collection,
  recordId: r.record_id,
  kind: r.kind,
  ...(r.body === null ? {} : { body: JSON.parse(r.body) as JsonObject }),
  clientTime: r.client_time,
  serverTime: r.server_time,
});

const toRecord = (r: RecordRow): RecordState => ({
  collection: r.collection,
  recordId: r.record_id,
  seq: r.seq,
  deleted: r.deleted === 1,
  body: r.body === null ? null : (JSON.parse(r.body) as JsonObject),
});

/**
 * State cursors are `collection` and `recordId` joined by a newline. Neither
 * may contain one (validation refuses control characters), so the split is
 * unambiguous.
 */
const encodeCursor = (collection: string, recordId: string): string => `${collection}\n${recordId}`;
function decodeCursor(cursor: string): [string, string] | null {
  const i = cursor.indexOf("\n");
  return i < 0 ? null : [cursor.slice(0, i), cursor.slice(i + 1)];
}

export class SyncStore {
  // A plain field: Node's type stripping, which the tests run on, has no parameter properties.
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
    for (const s of SCHEMA) sql.all(s);
  }

  /**
   * The last `seq` given, 0 on an empty log. Compaction always keeps the
   * newest op, so the largest `seq` in the table is still the last one given.
   */
  head(): number {
    return this.sql.all<{ seq: number | null }>(`SELECT max(seq) AS seq FROM ops`)[0]?.seq ?? this.floor();
  }

  /** Ops with `seq` at or below this are gone; a cursor below it cannot be served. */
  floor(): number {
    return this.sql.all<{ value: number }>(`SELECT value FROM meta WHERE key = 'floor'`)[0]?.value ?? 0;
  }

  /**
   * Stores `ops` (already validated) in order, as pushed by `device`. An
   * opId seen before is not stored again: its earlier `seq` comes back with
   * `duplicate: true`, so a client that lost the answer can simply retry.
   */
  push(device: string, ops: OpInput[], now: number): PushResponse {
    return this.sql.transaction(() => {
      const results: PushResult[] = [];
      for (const input of ops) {
        const prior = this.sql.all<{ seq: number }>(`SELECT seq FROM ops WHERE op_id = ?`, input.opId)[0];
        if (prior) {
          results.push({ opId: input.opId, seq: prior.seq, duplicate: true });
          continue;
        }
        const body = input.kind === "delete" ? null : JSON.stringify(input.body);
        const { seq } = this.sql.all<{ seq: number }>(
          `INSERT INTO ops (op_id, device, collection, record_id, kind, body, client_time, server_time)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
          input.opId,
          device,
          input.collection,
          input.recordId,
          input.kind,
          body,
          input.clientTime,
          now,
        )[0]!;
        this.materialize({ ...input, seq, device, serverTime: now });
        results.push({ opId: input.opId, seq, duplicate: false });
      }
      return { results, head: this.head() };
    });
  }

  private materialize(op: Op): void {
    const row = this.sql.all<RecordRow>(
      `SELECT * FROM records WHERE collection = ? AND record_id = ?`,
      op.collection,
      op.recordId,
    )[0];
    const before = row ? toRecord(row) : null;
    const after = applyOp(before, op);
    if (after === before) return;
    this.sql.all(
      `INSERT INTO records (collection, record_id, seq, deleted, body) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (collection, record_id) DO UPDATE SET seq = excluded.seq, deleted = excluded.deleted, body = excluded.body`,
      after.collection,
      after.recordId,
      after.seq,
      after.deleted ? 1 : 0,
      after.body === null ? null : JSON.stringify(after.body),
    );
  }

  /** Ops after `since`, oldest first. */
  pull(since: number, limit: number = LIMITS.pullDefault): PullResponse {
    if (since < this.floor()) throw new ResyncRequired(`ops up to ${this.floor()} were compacted`);
    const n = Math.max(1, Math.min(limit, LIMITS.pullMax));
    // One extra row tells whether there is more, without a count.
    const rows = this.sql.all<OpRow>(`SELECT * FROM ops WHERE seq > ? ORDER BY seq LIMIT ?`, since, n + 1);
    return { ops: rows.slice(0, n).map(toOp), head: this.head(), more: rows.length > n };
  }

  /**
   * Live records, ordered by `(collection, recordId)`, for a device starting
   * from nothing. `prefix` narrows to collections that start with it
   * (`harcama.`). Pages may straddle pushes; see `sync/README.md` for why
   * pulling from the first page's `head` afterwards is enough.
   */
  state(opts: { prefix?: string; after?: string; limit?: number } = {}): StateResponse {
    const n = Math.max(1, Math.min(opts.limit ?? LIMITS.stateDefault, LIMITS.stateMax));
    const where = ["deleted = 0"];
    const params: (string | number)[] = [];
    if (opts.prefix) {
      // substr instead of LIKE: `_` in a collection name is not a wildcard.
      where.push("substr(collection, 1, ?) = ?");
      params.push(opts.prefix.length, opts.prefix);
    }
    if (opts.after !== undefined) {
      const c = decodeCursor(opts.after);
      if (!c) throw new RangeError("after is not a cursor from this server");
      where.push("(collection > ? OR (collection = ? AND record_id > ?))");
      params.push(c[0], c[0], c[1]);
    }
    const rows = this.sql.all<RecordRow>(
      `SELECT * FROM records WHERE ${where.join(" AND ")} ORDER BY collection, record_id LIMIT ?`,
      ...params,
      n + 1,
    );
    const page = rows.slice(0, n).map(toRecord);
    const last = page[page.length - 1];
    return {
      records: page,
      head: this.head(),
      ...(rows.length > n && last ? { next: encodeCursor(last.collection, last.recordId) } : {}),
    };
  }

  /**
   * Drops ops older than `RETENTION_MS`, and the tombstones they left. The
   * floor moves up to the newest dropped `seq`, so a device whose cursor is
   * behind it is told to start over from `state`. The newest op is always kept:
   * the floor must stay below `head`, or every cursor would look stale.
   */
  compact(now: number, retentionMs: number = RETENTION_MS): { dropped: number; floor: number } {
    return this.sql.transaction(() => {
      const cutoff = now - retentionMs;
      const top = this.sql.all<{ seq: number | null }>(
        `SELECT max(seq) AS seq FROM ops WHERE server_time < ? AND seq < (SELECT max(seq) FROM ops)`,
        cutoff,
      )[0]?.seq;
      if (top == null) return { dropped: 0, floor: this.floor() };
      const dropped = this.sql.all<{ n: number }>(`SELECT count(*) AS n FROM ops WHERE seq <= ?`, top)[0]!.n;
      this.sql.all(`DELETE FROM ops WHERE seq <= ?`, top);
      this.sql.all(`DELETE FROM records WHERE deleted = 1 AND seq <= ?`, top);
      this.sql.all(
        `INSERT INTO meta (key, value) VALUES ('floor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        top,
      );
      return { dropped, floor: top };
    });
  }
}
