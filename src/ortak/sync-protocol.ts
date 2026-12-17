/**
 * The sync protocol between Argos's devices (the PC, the phone) and the sync
 * server (`sync/`). Shared by both sides: the server validates and
 * materializes with these functions, the clients apply pulled operations with
 * the same `applyOp`, so a record ends the same everywhere.
 *
 * Pure: no I/O, no clock. See `sync/README.md` for the HTTP API.
 *
 * The model:
 *
 * - The server keeps one ordered log of operations. Each accepted operation
 *   gets a `seq`, strictly increasing and never reused.
 * - An operation names a record by `(collection, recordId)` and either
 *   replaces it (`put`), sets some of its top-level fields (`patch`) or
 *   deletes it (`delete`).
 * - Later `seq` wins. Two devices patching different fields of one record
 *   both keep their change; patching the same field, the later push wins.
 * - A `patch` removes fields by naming them in `$unset`; `null` is a value
 *   like any other, never a removal.
 * - A deleted record stays deleted: a `patch` after a `delete` is ignored.
 *   Only a `put` brings it back.
 */

export const SYNC_PROTOCOL_VERSION = 1;

export type OpKind = "put" | "patch" | "delete";

/** A JSON object: a record's body or a patch's fields. */
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

/** An operation as a client sends it. */
export interface OpInput {
  /** Chosen by the client, unique forever (a UUID). Pushing it twice is harmless. */
  opId: string;
  /** `file` or `file.item`; see `sync/README.md`. */
  collection: string;
  recordId: string;
  kind: OpKind;
  /**
   * `put`: the whole record. `patch`: the fields to set, plus optionally
   * `$unset`: the names of fields to remove. `delete`: absent.
   */
  body?: JsonObject;
  /** When the change was made on the device, ISO 8601. Shown, never used to order. */
  clientTime: string;
}

/** An operation as the server stores and returns it. */
export interface Op extends OpInput {
  seq: number;
  /** The device whose token pushed it. Set by the server, never by the body. */
  device: string;
  /** When the server accepted it, epoch milliseconds. */
  serverTime: number;
}

/** A record as materialized from the log. */
export interface RecordState {
  collection: string;
  recordId: string;
  /** The `seq` of the last operation that changed it. */
  seq: number;
  deleted: boolean;
  /** `null` once deleted. */
  body: JsonObject | null;
}

/* --- HTTP shapes ---------------------------------------------------------- */

export interface PushRequest {
  ops: OpInput[];
}

export interface PushResult {
  opId: string;
  seq: number;
  /** True when the op had been pushed before; `seq` is the one it got then. */
  duplicate: boolean;
}

export interface PushResponse {
  results: PushResult[];
  head: number;
}

export interface PullResponse {
  ops: Op[];
  /** The last `seq` in the log, whether or not this page reached it. */
  head: number;
  /** More ops after this page: pull again with `since` = the last op's `seq`. */
  more: boolean;
}

export interface StateResponse {
  /** Live records only; deleted ones are left out. */
  records: RecordState[];
  head: number;
  /** Pass as `after` for the next page; absent on the last page. */
  next?: string;
}

export interface ErrorResponse {
  error: SyncErrorCode;
  message: string;
}

export type SyncErrorCode =
  | "unauthorized"
  | "bad_request"
  | "too_large"
  | "not_found"
  | "resync_required"
  | "internal";

/* --- limits ----------------------------------------------------------------- */

export const LIMITS = {
  opsPerPush: 500,
  /** The whole request body, bytes. */
  pushBytes: 1_000_000,
  /**
   * One op's body, bytes of its JSON. Whole files travel as one record
   * (`file`, see `sync/README.md`), so this is sized for a large settings file.
   */
  bodyBytes: 256_000,
  collectionLength: 64,
  recordIdLength: 128,
  opIdLength: 128,
  pullDefault: 500,
  pullMax: 1000,
  stateDefault: 500,
  stateMax: 1000,
} as const;

/** Lowercase, dot-separated words: `file`, `file.item`. */
export const COLLECTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

/**
 * The key of a patch body that lists fields to remove:
 * `{ "kurus": 500, "$unset": ["not"] }` sets `kurus` and removes `not`.
 * Reserved: a record cannot have a field of this name.
 */
export const UNSET_KEY = "$unset";

/* --- validation ------------------------------------------------------------- */

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

const utf8Length = (s: string): number => new TextEncoder().encode(s).byteLength;

/** Printable and non-empty: ids end up in URLs and logs. */
const goodId = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

/**
 * Checks one op. Returns the reason it is refused, or null when it is fine.
 * Every op of a push is checked before any is stored: a push is all or nothing.
 */
export function validateOp(op: unknown): string | null {
  if (!isObject(op)) return "op is not an object";
  if (!goodId(op.opId, LIMITS.opIdLength)) return "opId missing or invalid";
  if (
    typeof op.collection !== "string" ||
    op.collection.length > LIMITS.collectionLength ||
    !COLLECTION_PATTERN.test(op.collection)
  ) {
    return "collection invalid";
  }
  if (!goodId(op.recordId, LIMITS.recordIdLength)) return "recordId missing or invalid";
  if (op.kind !== "put" && op.kind !== "patch" && op.kind !== "delete") return "kind must be put, patch or delete";
  if (typeof op.clientTime !== "string" || Number.isNaN(Date.parse(op.clientTime))) return "clientTime invalid";
  if (op.kind === "delete") {
    if (op.body !== undefined) return "delete takes no body";
    return null;
  }
  if (!isObject(op.body)) return `${op.kind} needs a body object`;
  if (op.kind === "put" && has(op.body, UNSET_KEY)) return `${UNSET_KEY} is only for patch`;
  if (op.kind === "patch") {
    const unsetReason = validateUnset(op.body);
    if (unsetReason) return unsetReason;
    const sets = Object.keys(op.body).filter((k) => k !== UNSET_KEY).length;
    const unsets = (op.body[UNSET_KEY] as string[] | undefined)?.length ?? 0;
    if (sets + unsets === 0) return "patch body is empty";
  }
  if (utf8Length(JSON.stringify(op.body)) > LIMITS.bodyBytes) return "body too large";
  return null;
}

/** `$unset`, when present: distinct non-empty field names, none also set by the same patch. */
function validateUnset(body: Record<string, unknown>): string | null {
  if (!has(body, UNSET_KEY)) return null;
  const list = body[UNSET_KEY];
  if (!Array.isArray(list)) return `${UNSET_KEY} must be an array of field names`;
  const seen = new Set<string>();
  for (const name of list) {
    if (typeof name !== "string" || name.length === 0) return `${UNSET_KEY} must hold non-empty strings`;
    if (name === UNSET_KEY) return `${UNSET_KEY} cannot name itself`;
    if (seen.has(name)) return `${UNSET_KEY} repeats ${name}`;
    if (has(body, name)) return `${name} is both set and unset`;
    seen.add(name);
  }
  return null;
}

/** Validates a push body. Returns the ops, or the first reason it is refused. */
export function validatePush(body: unknown): { ok: true; ops: OpInput[] } | { ok: false; reason: string } {
  if (!isObject(body) || !Array.isArray(body.ops)) return { ok: false, reason: "body must be { ops: [...] }" };
  if (body.ops.length === 0) return { ok: false, reason: "ops is empty" };
  if (body.ops.length > LIMITS.opsPerPush) return { ok: false, reason: `at most ${LIMITS.opsPerPush} ops per push` };
  const seen = new Set<string>();
  for (let i = 0; i < body.ops.length; i++) {
    const reason = validateOp(body.ops[i]);
    if (reason) return { ok: false, reason: `ops[${i}]: ${reason}` };
    const id = (body.ops[i] as OpInput).opId;
    if (seen.has(id)) return { ok: false, reason: `ops[${i}]: opId repeated in this push` };
    seen.add(id);
  }
  return { ok: true, ops: body.ops as OpInput[] };
}

/* --- materialization -------------------------------------------------------- */

/**
 * The record after `op`. `current` is the record before it, or null when the
 * record has never been seen. Deterministic: every device that applies the
 * same ops in `seq` order ends with the same record.
 *
 * `op` must carry its `seq`; an op not newer than `current.seq` changes
 * nothing, so applying a page twice (a retried pull) is safe.
 */
export function applyOp(current: RecordState | null, op: Op): RecordState {
  if (current && op.seq <= current.seq) return current;
  const base = { collection: op.collection, recordId: op.recordId, seq: op.seq };
  switch (op.kind) {
    case "put":
      return { ...base, deleted: false, body: { ...op.body! } };
    case "delete":
      return { ...base, deleted: true, body: null };
    case "patch":
      // Delete wins over a patch made without seeing it.
      if (current?.deleted) return current;
      return { ...base, deleted: false, body: patched(current?.body ?? {}, op.body!) };
  }
}

/** `body` with a patch's fields set and its `$unset` fields removed. A new object. */
function patched(body: JsonObject, patch: JsonObject): JsonObject {
  // Spread and fromEntries define own properties: a field named `__proto__`
  // stays a field instead of reaching the prototype.
  const out: JsonObject = { ...body, ...Object.fromEntries(Object.entries(patch).filter(([k]) => k !== UNSET_KEY)) };
  const unset = patch[UNSET_KEY];
  if (Array.isArray(unset)) for (const name of unset) delete out[name as string];
  return out;
}
