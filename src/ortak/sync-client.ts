// Explicit .ts extension: this file also runs under plain Node (araclar/sync-client-test.mts).
import {
  LIMITS,
  SYNC_PROTOCOL_VERSION,
  applyOp,
  validateOp,
  type ErrorResponse,
  type JsonValue,
  type OpInput,
  type OpKind,
  type PullResponse,
  type PushResponse,
  type RecordState,
  type StateResponse,
  type SyncErrorCode,
} from "./sync-protocol.ts";
import {
  FILE_COLLECTION,
  cloneJson,
  deepEqual,
  diffRecords,
  filesFromRecords,
  isSyncedPath,
  recordFilePath,
  recordKey,
  recordsFromFile,
  recordsFromFiles,
  type MappedRecord,
} from "./sync-mapping.ts";

/**
 * Platform-independent Argos sync client.
 *
 * No Node, Electron or DOM imports: talks to storage and network through small
 * interfaces (`FileStore`, `StateStore`, `FetchLike`), so desktop and Android
 * share the exact same sync engine.
 *
 * See `sync/README.md` for the protocol and Collections contract.
 */

export interface FileReadResult {
  content: JsonValue;
  /** Opaque version token (e.g. mtimeMs on desktop). */
  version: string;
}

export type FileWriteResult =
  | { ok: true; version: string }
  | { ok: false; conflict: true }
  | { ok: false; conflict: false; error: string };

export type FileDeleteResult =
  | { ok: true }
  | { ok: false; conflict: true }
  | { ok: false; conflict: false; error: string };

export interface FileStore {
  /**
   * Optional check for whether the backing data root currently exists.
   * When it returns false, the cycle fails with a retryable `root_unavailable`
   * error rather than halting with `root_changed` (e.g. when a config lock at
   * startup temporarily falls back to a non-existent default path).
   */
  exists?(): Promise<boolean>;
  /** Lists all synced relative file paths (`/`-separated). */
  list(): Promise<string[]>;
  /** Reads one file with its version token, or returns null when absent. */
  read(path: string): Promise<FileReadResult | null>;
  /**
   * Writes `content` to `path` only if its current version matches
   * `expectedVersion` (`null` means the file must not exist yet).
   */
  write(path: string, content: JsonValue, expectedVersion: string | null): Promise<FileWriteResult>;
  /**
   * Deletes `path` only if its current version matches `expectedVersion`.
   * Returns `{ ok: true }` if already absent, `{ ok: false, conflict: true }` if changed.
   */
  delete(path: string, expectedVersion: string): Promise<FileDeleteResult>;
}

export interface QuarantinedFile {
  /** Disk version token when the file's op was rejected; cleared once the file changes on disk. */
  version: string;
  reason: string;
}

export interface SyncState {
  version: 1;
  /** True once initial seed or state bootstrap has completed. */
  initialized: boolean;
  /** Resolved data-folder identifier this state belongs to; a mismatch halts sync. */
  dataRoot?: string;
  /** Records as last read from or written to disk (what the disk is believed to hold). */
  base: Record<string, MappedRecord>;
  /** Records as materialized from pulled ops / state bootstrap, each with its seq. */
  server: Record<string, RecordState>;
  /** Ops not yet acknowledged by a push. */
  outbox: OpInput[];
  /** Last applied seq. */
  cursor: number;
  /**
   * Files whose ops were rejected by the server with 400/413 and quarantined out
   * of `outbox`. Kept skipped while unchanged on disk so subsequent cycles never
   * overwrite the local edit with the server's older copy.
   */
  quarantined?: Record<string, QuarantinedFile>;
}

export interface StateStore {
  load(): Promise<SyncState | null>;
  save(state: SyncState): Promise<void>;
}

export interface SyncConfig {
  url: string;
  token: string;
}

export interface SyncCycleOptions {
  /**
   * Allow a cycle that exceeds the mass-deletion threshold once, only when
   * every file deleted in this cycle is in `paths` (the exact set the user
   * confirmed in "Silmeleri gönder"). If more files disappeared meanwhile, the
   * guard halts again with the updated list.
   */
  allowMassDelete?: { paths: string[] };
  /**
   * Reset client state (`base`, `server`, `cursor`, `dataRoot`, `quarantined`)
   * and run the first-run merge, which deletes nothing — while preserving and
   * pushing any unpushed ops already in `outbox` first. Used for "Sunucudan geri
   * yükle" and "Bu klasörle yeniden eşitle".
   */
  resetState?: boolean;
  /**
   * Take the server's version of exactly these files, dropping whatever is on
   * disk for them: no ops are captured for them this cycle, Step 6 writes the
   * target (server + outbox) even if they were skipped or quarantined, and
   * `base` is set to what was written. A path the target does not have is
   * removed from `base` without pushing a delete. The caller must move an
   * unreadable file out of the way first: the write uses the disk version it
   * read, and nothing is read from a corrupt file. Used on the phone for
   * "Sunucudaki sürümle değiştir".
   */
  adoptServer?: { paths: string[] };
}

export interface WhoamiResponse {
  device: string;
  protocol: number;
  head: number;
  floor: number;
}

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface FetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (input: string, init?: FetchInit) => Promise<FetchResponse>;

export interface MassDeleteGuard {
  /** Block when more than this fraction of known files disappear in one cycle (default 0.25). */
  maxRatio?: number;
  /** Block when more than this many files disappear in one cycle (default 50). */
  maxFiles?: number;
  /**
   * Minimum deleted files before `maxRatio` applies (default 3), so legitimately
   * deleting 1–2 files from a tiny folder does not false-positive.
   */
  minDeletedFiles?: number;
}

export interface SyncClientDeps {
  files: FileStore;
  state: StateStore;
  fetch: FetchLike;
  /** Returns current epoch milliseconds. */
  now: () => number;
  /** Returns a fresh unique opId (UUID). */
  newId: () => string;
  /**
   * Returns the resolved identifier of the current data folder (e.g. `dataDir()`
   * on desktop). Persisted in `SyncState.dataRoot`; if it changes to another
   * existing folder, sync halts instead of diffing that folder against `base`.
   */
  getRootId?: () => string;
  /** Guard thresholds against accidental mass deletions. */
  massDeleteGuard?: MassDeleteGuard;
  /** HTTP request timeout in milliseconds (default 30 000). */
  timeoutMs?: number;
  /** Page size for `/v1/pull` and `/v1/state` (default protocol defaults; smaller in tests). */
  pageLimit?: number;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface RejectedOp {
  opId: string;
  collection: string;
  recordId: string;
  path: string | null;
  kind: OpKind;
  reason: string;
}

export interface SyncCycleResult {
  bootstrapped: "seed" | "state" | null;
  resynced: boolean;
  captured: number;
  pushed: number;
  pulled: number;
  written: string[];
  deleted: string[];
  conflicts: string[];
  /** Files skipped this cycle (read/parse error, `validateOp` refusal, or server 4xx quarantine). */
  skipped: SkippedFile[];
  /** Single ops rejected with 400/413 by the server and quarantined out of the outbox. */
  rejected: RejectedOp[];
  pendingOutbox: number;
  cursor: number;
}

export type SyncClientErrorCode =
  | SyncErrorCode
  | "network"
  | "invalid_response"
  | "protocol_mismatch"
  | "root_unavailable"
  | "root_changed"
  | "mass_delete_blocked";

export interface SyncHaltDetails {
  /** For `mass_delete_blocked`: sorted relative paths of the files that would be deleted. */
  blockedPaths?: string[];
  /** For `root_changed`: previous synced data folder path. */
  previousRoot?: string;
  /** For `root_changed`: newly resolved data folder path. */
  currentRoot?: string;
}

export class SyncError extends Error {
  readonly status: number | null;
  readonly code: SyncClientErrorCode;
  /** True for network failures, 5xx responses, and missing roots, where back-off retries apply. */
  readonly retryable: boolean;
  /** Structured context for halt errors (`mass_delete_blocked`, `root_changed`). */
  readonly details?: SyncHaltDetails;

  constructor(
    message: string,
    opts: {
      status: number | null;
      code: SyncClientErrorCode;
      retryable: boolean;
      details?: SyncHaltDetails;
    },
  ) {
    super(message);
    this.name = "SyncError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable;
    if (opts.details) this.details = opts.details;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_DELETE_RATIO = 0.25;
const DEFAULT_MAX_DELETE_FILES = 50;
const DEFAULT_MIN_DELETED_FILES = 3;
/** Internal `skipped` reason for `adoptServer` paths; never reported in `SyncCycleResult.skipped`. */
const ADOPT_REASON = "adopting server version";

const textEncoder = new TextEncoder();
const utf8Bytes = (s: string): number => textEncoder.encode(s).byteLength;

/**
 * Slices the leading batch of `ops` that fits within both `maxOps` and
 * `maxBytes` (UTF-8 length of `{"ops":[...]}`).
 */
export function nextPushBatch(
  ops: OpInput[],
  maxOps: number = LIMITS.opsPerPush,
  maxBytes: number = LIMITS.pushBytes,
): OpInput[] {
  if (ops.length === 0) return [];
  const batch: OpInput[] = [];
  // `{"ops":[]}` is 10 ASCII bytes.
  let bytes = 10;
  for (const op of ops) {
    const opBytes = utf8Bytes(JSON.stringify(op));
    const sep = batch.length > 0 ? 1 : 0;
    if (batch.length >= maxOps || (batch.length > 0 && bytes + sep + opBytes > maxBytes)) {
      break;
    }
    batch.push(op);
    bytes += sep + opBytes;
  }
  return batch;
}

/**
 * Computes exponential back-off delay for consecutive transient failures
 * (network errors, 5xx, unavailable root), starting at 30 s and capped at 10 min.
 */
export function backoffDelayMs(consecutiveFailures: number, baseMs = 30_000, capMs = 10 * 60_000): number {
  if (consecutiveFailures <= 0) return baseMs;
  const shift = Math.min(consecutiveFailures - 1, 16);
  return Math.min(baseMs * 2 ** shift, capMs);
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function cloneBase(records: Record<string, MappedRecord>): Record<string, MappedRecord> {
  const out: Record<string, MappedRecord> = {};
  for (const [k, rec] of Object.entries(records)) {
    out[k] = { collection: rec.collection, recordId: rec.recordId, body: cloneJson(rec.body) };
  }
  return out;
}

/** Extracts all records belonging to `filePath` from `records`. */
function recordsForPath(records: Record<string, MappedRecord>, filePath: string): Record<string, MappedRecord> {
  const out: Record<string, MappedRecord> = {};
  for (const [k, rec] of Object.entries(records)) {
    if (recordFilePath(rec.collection, rec.recordId) === filePath) {
      out[k] = { collection: rec.collection, recordId: rec.recordId, body: cloneJson(rec.body) };
    }
  }
  return out;
}

/** Returns a view of `records` excluding any record belonging to a path in `skipped`. */
function excludeSkipped(
  records: Record<string, MappedRecord>,
  skipped: Map<string, string>,
): Record<string, MappedRecord> {
  if (skipped.size === 0) return records;
  const out: Record<string, MappedRecord> = {};
  for (const [k, rec] of Object.entries(records)) {
    const p = recordFilePath(rec.collection, rec.recordId);
    if (p !== null && skipped.has(p)) continue;
    out[k] = rec;
  }
  return out;
}

/**
 * Builds the next `base` after Step 2: uses `diskRecords` for active files,
 * while preserving the existing `base` records of any file skipped this cycle.
 */
function mergeBaseKeepingSkipped(
  prevBase: Record<string, MappedRecord>,
  diskRecords: Record<string, MappedRecord>,
  skipped: Map<string, string>,
): Record<string, MappedRecord> {
  const next: Record<string, MappedRecord> = {};
  for (const [k, rec] of Object.entries(diskRecords)) {
    const p = recordFilePath(rec.collection, rec.recordId);
    if (p !== null && skipped.has(p)) continue;
    next[k] = { collection: rec.collection, recordId: rec.recordId, body: cloneJson(rec.body) };
  }
  if (skipped.size > 0) {
    for (const [k, rec] of Object.entries(prevBase)) {
      const p = recordFilePath(rec.collection, rec.recordId);
      if (p !== null && skipped.has(p)) {
        next[k] = { collection: rec.collection, recordId: rec.recordId, body: cloneJson(rec.body) };
      }
    }
  }
  return next;
}

/** Replaces all records belonging to `filePath` inside `base` with `nextFileRecords`. */
function replaceFileInBase(
  base: Record<string, MappedRecord>,
  filePath: string,
  nextFileRecords: Record<string, MappedRecord>,
): void {
  for (const [k, rec] of Object.entries(base)) {
    if (recordFilePath(rec.collection, rec.recordId) === filePath) {
      delete base[k];
    }
  }
  for (const [k, rec] of Object.entries(nextFileRecords)) {
    base[k] = rec;
  }
}

/** Removes all records belonging to `filePath` from `base`. */
function removeFileFromBase(base: Record<string, MappedRecord>, filePath: string): void {
  for (const [k, rec] of Object.entries(base)) {
    if (recordFilePath(rec.collection, rec.recordId) === filePath) {
      delete base[k];
    }
  }
}

/**
 * Validates every captured op with `validateOp`. Any file with at least one
 * invalid op is added to `skipped` and ALL of that file's captured ops are
 * dropped so partial records for a broken file never enter the outbox.
 */
function filterValidOps(ops: OpInput[], skipped: Map<string, string>): OpInput[] {
  const invalidPaths = new Set<string>();
  const kept: OpInput[] = [];

  for (const op of ops) {
    const reason = validateOp(op);
    if (reason !== null) {
      const p = recordFilePath(op.collection, op.recordId) ?? op.recordId;
      if (!skipped.has(p)) skipped.set(p, reason);
      invalidPaths.add(p);
    }
  }

  for (const op of ops) {
    const p = recordFilePath(op.collection, op.recordId) ?? op.recordId;
    if (invalidPaths.has(p) || skipped.has(p)) continue;
    kept.push(op);
  }
  return kept;
}

/**
 * Applies still-pending outbox ops on top of `server` without mutating `server`,
 * using the protocol's `applyOp` so target semantics match the server exactly.
 */
function computeTargetRecords(
  server: Record<string, RecordState>,
  outbox: OpInput[],
): Record<string, RecordState> {
  const target: Record<string, RecordState> = { ...server };
  for (const op of outbox) {
    const k = recordKey(op.collection, op.recordId);
    const cur = target[k] ?? null;
    const seq = (cur?.seq ?? 0) + 1;
    target[k] = applyOp(cur, { ...op, seq, device: "", serverTime: 0 });
  }
  return target;
}

export class SyncClient {
  private readonly deps: SyncClientDeps;
  private queue: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  constructor(deps: SyncClientDeps) {
    this.deps = deps;
  }

  /** Last known count of unacknowledged ops in the outbox. */
  getPendingCount(): number {
    return this.pendingCount;
  }

  /**
   * Runs one sync cycle, strictly serialized so two cycles can never overlap.
   * Rejects with `SyncError` (or a storage error) on failure, while keeping the
   * internal queue healthy for subsequent calls.
   */
  sync(config: SyncConfig, opts?: SyncCycleOptions): Promise<SyncCycleResult> {
    const run = this.queue.then(() => this.runCycle(config, opts));
    // Never leave the serialization chain rejected.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async saveState(state: SyncState): Promise<void> {
    this.pendingCount = state.outbox.length;
    await this.deps.state.save(state);
  }

  /**
   * Guards against accidental mass deletion (e.g. OneDrive briefly emptying a
   * folder). Note: this counts whole-file deletions only; a single file that
   * loses most of its split-array items (for example an older version restored
   * over one file) is not caught here.
   */
  private checkMassDeletion(
    base: Record<string, MappedRecord>,
    ops: OpInput[],
    allowedPaths?: string[],
  ): void {
    const maxRatio = this.deps.massDeleteGuard?.maxRatio ?? DEFAULT_MAX_DELETE_RATIO;
    const maxFiles = this.deps.massDeleteGuard?.maxFiles ?? DEFAULT_MAX_DELETE_FILES;
    const minDeleted = this.deps.massDeleteGuard?.minDeletedFiles ?? DEFAULT_MIN_DELETED_FILES;

    let baseFiles = 0;
    for (const rec of Object.values(base)) {
      if (rec.collection === FILE_COLLECTION) baseFiles++;
    }
    if (baseFiles === 0) return;

    const deletedPaths: string[] = [];
    for (const op of ops) {
      if (op.collection === FILE_COLLECTION && op.kind === "delete") {
        deletedPaths.push(op.recordId);
      }
    }
    const deletedFiles = deletedPaths.length;
    if (deletedFiles === 0) return;

    const overCount = deletedFiles > maxFiles;
    const overRatio = deletedFiles >= minDeleted && deletedFiles / baseFiles > maxRatio;
    if (overCount || overRatio) {
      if (allowedPaths) {
        const allowed = new Set(allowedPaths);
        if (deletedPaths.every((p) => allowed.has(p))) return;
      }
      deletedPaths.sort(compareCodeUnits);
      const pct = Math.round((deletedFiles / baseFiles) * 100);
      throw new SyncError(
        `Blocked mass deletion: ${deletedFiles} of ${baseFiles} files (${pct}%) disappeared in one cycle`,
        {
          status: null,
          code: "mass_delete_blocked",
          retryable: false,
          details: { blockedPaths: deletedPaths },
        },
      );
    }
  }

  private async requestJson<T>(
    config: SyncConfig,
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
  ): Promise<T> {
    const url = config.url.replace(/\/+$/, "") + path;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => {
            controller.abort();
          }, timeoutMs)
        : null;

    let res: FetchResponse;
    try {
      res = await this.deps.fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${config.token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      const detail = name === "AbortError" || name === "TimeoutError" ? "request timed out" : "network error";
      throw new SyncError(`Sync server unreachable (${detail})`, {
        status: null,
        code: "network",
        retryable: true,
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    const text = await res.text();
    if (!res.ok) {
      let parsed: Partial<ErrorResponse> | null = null;
      try {
        parsed = JSON.parse(text) as Partial<ErrorResponse>;
      } catch {
        // Non-JSON error body (e.g. Cloudflare 502 HTML page).
      }
      const code: SyncClientErrorCode =
        parsed && typeof parsed.error === "string"
          ? (parsed.error as SyncErrorCode)
          : res.status === 410
            ? "resync_required"
            : res.status === 401
              ? "unauthorized"
              : res.status >= 500
                ? "internal"
                : "invalid_response";
      const detail = parsed && typeof parsed.message === "string" ? parsed.message : `HTTP ${res.status}`;
      throw new SyncError(`Sync server error ${res.status}: ${detail}`, {
        status: res.status,
        code,
        retryable: res.status >= 500,
      });
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SyncError("Sync server returned invalid JSON", {
        status: res.status,
        code: "invalid_response",
        retryable: false,
      });
    }
  }

  /**
   * Step 1: read every synced file and remember each file's version token.
   * A corrupt or unreadable file is recorded in `skipped` instead of aborting
   * the whole cycle; `list()` errors (e.g. missing data folder) still abort.
   */
  private async readDisk(skipped: Map<string, string>): Promise<{
    diskFiles: Record<string, JsonValue>;
    versions: Map<string, string>;
    diskRecords: Record<string, MappedRecord>;
  }> {
    let rawPaths: string[];
    try {
      rawPaths = await this.deps.files.list();
    } catch (e) {
      if ((e as { code?: string } | null)?.code === "ENOENT") {
        throw new SyncError("Data folder does not exist on disk", {
          status: null,
          code: "root_unavailable",
          retryable: true,
        });
      }
      throw e;
    }
    const paths = rawPaths.filter(isSyncedPath).sort(compareCodeUnits);
    const diskFiles: Record<string, JsonValue> = {};
    const versions = new Map<string, string>();

    for (const p of paths) {
      let read: FileReadResult | null;
      try {
        read = await this.deps.files.read(p);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        skipped.set(p, `read error: ${msg}`);
        continue;
      }
      if (read === null) continue;
      diskFiles[p] = read.content;
      versions.set(p, read.version);
    }

    return {
      diskFiles,
      versions,
      diskRecords: recordsFromFiles(diskFiles),
    };
  }

  /** Reads `/v1/state` page by page; keeps the FIRST page's `head` as cursor. */
  private async fetchStateSnapshot(config: SyncConfig): Promise<{
    server: Record<string, RecordState>;
    cursor: number;
  }> {
    const limit = this.deps.pageLimit ?? LIMITS.stateDefault;
    const server: Record<string, RecordState> = {};
    let after: string | undefined;
    let firstHead: number | null = null;

    for (;;) {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (after !== undefined) qs.set("after", after);
      const page = await this.requestJson<StateResponse>(config, `/v1/state?${qs.toString()}`);
      if (firstHead === null) firstHead = page.head;
      for (const rec of page.records) {
        server[recordKey(rec.collection, rec.recordId)] = rec;
      }
      if (!page.next) break;
      after = page.next;
    }

    return { server, cursor: firstHead ?? 0 };
  }

  /**
   * Step 3: push outbox in batches, removing ops only after a push answers them.
   *
   * If the server rejects a batch with 400 or 413 despite local `validateOp`,
   * a multi-op batch is bisected so valid ops still go through, and a single
   * offending op is quarantined out of the outbox and reported in `rejected` so
   * it cannot stall sync permanently. When a single op is quarantined, its file
   * is added to `skipped` and `state.quarantined` (and its `base` restored to
   * `prevBase` if provided) so neither this cycle nor the next overwrites the
   * user's local edit with the server's older record. Auth/endpoint errors
   * (401/404) and transient errors (5xx/network) keep the outbox untouched and throw.
   */
  private async pushOutbox(
    config: SyncConfig,
    state: SyncState,
    ctx?: {
      versions: Map<string, string>;
      skipped: Map<string, string>;
      prevBase?: Record<string, MappedRecord>;
    },
  ): Promise<{ pushed: number; rejected: RejectedOp[] }> {
    let pushed = 0;
    const rejected: RejectedOp[] = [];
    let maxOps: number = LIMITS.opsPerPush;

    while (state.outbox.length > 0) {
      const batch = nextPushBatch(state.outbox, maxOps);
      try {
        const res = await this.requestJson<PushResponse>(config, "/v1/push", "POST", { ops: batch });
        if (!Array.isArray(res.results) || res.results.length !== batch.length) {
          throw new SyncError("Unexpected push response shape", {
            status: 200,
            code: "invalid_response",
            retryable: false,
          });
        }
        const acked = new Set(res.results.map((r) => r.opId));
        if (!batch.every((op) => acked.has(op.opId))) {
          throw new SyncError("Push response opIds did not match request", {
            status: 200,
            code: "invalid_response",
            retryable: false,
          });
        }
        state.outbox = state.outbox.filter((op) => !acked.has(op.opId));
        pushed += batch.length;
        maxOps = LIMITS.opsPerPush;
        await this.saveState(state);
      } catch (e) {
        const isOpRejection = e instanceof SyncError && (e.status === 400 || e.status === 413);
        if (!isOpRejection) throw e;

        if (batch.length > 1) {
          maxOps = Math.max(1, Math.floor(batch.length / 2));
          continue;
        }

        // Single op rejected by the server: quarantine it out of the outbox and move on.
        const bad = batch[0]!;
        const filePath = recordFilePath(bad.collection, bad.recordId);
        state.outbox = state.outbox.filter((op) => op.opId !== bad.opId);
        rejected.push({
          opId: bad.opId,
          collection: bad.collection,
          recordId: bad.recordId,
          path: filePath,
          kind: bad.kind,
          reason: e.message,
        });
        if (filePath && ctx) {
          ctx.skipped.set(filePath, e.message);
          if (ctx.prevBase) {
            replaceFileInBase(state.base, filePath, recordsForPath(ctx.prevBase, filePath));
          }
          const diskVersion = ctx.versions.get(filePath);
          if (diskVersion !== undefined) {
            state.quarantined = state.quarantined ?? {};
            state.quarantined[filePath] = { version: diskVersion, reason: e.message };
          }
        }
        maxOps = LIMITS.opsPerPush;
        await this.saveState(state);
      }
    }
    return { pushed, rejected };
  }

  /**
   * Step 4: pull from `state.cursor` until `more` is false, applying each op to
   * `state.server` with `applyOp` and persisting `server` + `cursor` in one write.
   * On 410 `resync_required`, drops `server` and `cursor`, re-bootstraps from
   * `/v1/state` (keeping `base` and `outbox`), and continues pulling.
   */
  private async pullInto(
    config: SyncConfig,
    state: SyncState,
    opts: { persist: boolean },
  ): Promise<{ pulled: number; resynced: boolean }> {
    const limit = this.deps.pageLimit ?? LIMITS.pullDefault;
    let pulled = 0;
    let resynced = false;

    for (;;) {
      let page: PullResponse;
      try {
        page = await this.requestJson<PullResponse>(
          config,
          `/v1/pull?since=${state.cursor}&limit=${limit}`,
        );
      } catch (e) {
        if (e instanceof SyncError && (e.status === 410 || e.code === "resync_required") && !resynced) {
          resynced = true;
          const snap = await this.fetchStateSnapshot(config);
          state.server = snap.server;
          state.cursor = snap.cursor;
          if (opts.persist) await this.saveState(state);
          continue;
        }
        throw e;
      }

      for (const op of page.ops) {
        const k = recordKey(op.collection, op.recordId);
        state.server[k] = applyOp(state.server[k] ?? null, op);
      }

      if (page.ops.length > 0) {
        state.cursor = page.ops[page.ops.length - 1]!.seq;
        pulled += page.ops.length;
        if (opts.persist) await this.saveState(state);
      }

      if (!page.more) break;
    }

    return { pulled, resynced };
  }

  /** Steps 5 & 6: materialize target T and write only changed files conditionally. */
  private async applyTargetToDisk(
    state: SyncState,
    diskFiles: Record<string, JsonValue>,
    versions: Map<string, string>,
    skipped: Map<string, string>,
    adopt: Set<string> = new Set(),
  ): Promise<{ written: string[]; deleted: string[]; conflicts: string[]; adopted: Set<string> }> {
    const targetRecords = computeTargetRecords(state.server, state.outbox);
    const targetFiles = filesFromRecords(targetRecords);

    const allPaths = [
      ...new Set([...Object.keys(diskFiles), ...Object.keys(targetFiles), ...adopt]),
    ].sort(compareCodeUnits);

    const written: string[] = [];
    const deleted: string[] = [];
    const conflicts: string[] = [];
    const writeErrors: string[] = [];
    /** `adopt` paths now holding the server's version (or gone, as on the server). */
    const adopted = new Set<string>();
    let baseChanged = false;

    for (const path of allPaths) {
      // Never write or delete a file that was skipped (corrupt, invalid, or
      // quarantined), unless the user chose the server's version of it.
      const adopting = adopt.has(path);
      if (skipped.has(path) && !adopting) continue;

      const hasDisk = Object.prototype.hasOwnProperty.call(diskFiles, path);
      const hasTarget = Object.prototype.hasOwnProperty.call(targetFiles, path);

      if (adopting && !hasTarget && !hasDisk) {
        // The server has no such file and the local one was moved aside: forget it.
        removeFileFromBase(state.base, path);
        baseChanged = true;
        adopted.add(path);
        continue;
      }

      if (hasTarget) {
        const targetContent = targetFiles[path]!;
        if (hasDisk && deepEqual(targetContent, diskFiles[path])) {
          if (adopting) {
            replaceFileInBase(state.base, path, recordsFromFile(path, targetContent));
            baseChanged = true;
            adopted.add(path);
          }
          continue;
        }
        const expectedVersion = hasDisk ? (versions.get(path) ?? null) : null;
        const res = await this.deps.files.write(path, targetContent, expectedVersion);
        if (res.ok) {
          written.push(path);
          // Set base for this file to the exact records of what was written to disk.
          replaceFileInBase(state.base, path, recordsFromFile(path, targetContent));
          baseChanged = true;
          if (adopting) adopted.add(path);
        } else if (res.conflict) {
          conflicts.push(path);
        } else {
          writeErrors.push(`${path}: ${res.error}`);
        }
      } else if (hasDisk) {
        const expectedVersion = versions.get(path)!;
        const res = await this.deps.files.delete(path, expectedVersion);
        if (res.ok) {
          deleted.push(path);
          removeFileFromBase(state.base, path);
          baseChanged = true;
          if (adopting) adopted.add(path);
        } else if (res.conflict) {
          conflicts.push(path);
        } else {
          writeErrors.push(`${path}: ${res.error}`);
        }
      }
    }

    if (baseChanged) {
      await this.saveState(state);
    }

    if (writeErrors.length > 0) {
      throw new Error(`Failed to write synced files: ${writeErrors.join("; ")}`);
    }

    return { written, deleted, conflicts, adopted };
  }

  private async runCycle(config: SyncConfig, opts: SyncCycleOptions = {}): Promise<SyncCycleResult> {
    let loaded = await this.deps.state.load();
    if (loaded) this.pendingCount = loaded.outbox.length;

    const currentRoot = this.deps.getRootId?.();

    // Verify the data root exists on disk BEFORE comparing against `dataRoot`.
    // Right after an update, config read failures can make `dataDir()` fall back
    // to a non-existent default path; that must retry transiently, never halt.
    if (this.deps.files.exists && !(await this.deps.files.exists())) {
      throw new SyncError(
        currentRoot ? `Data folder does not exist: "${currentRoot}"` : "Data folder does not exist",
        { status: null, code: "root_unavailable", retryable: true },
      );
    }

    if (opts.resetState) {
      // Reset state for a clean first-run merge while preserving any unpushed ops
      // in `outbox` so they are pushed before bootstrapping.
      const reset: SyncState = {
        version: 1,
        initialized: false,
        ...(currentRoot !== undefined ? { dataRoot: currentRoot } : {}),
        base: {},
        server: {},
        outbox: loaded?.outbox ? [...loaded.outbox] : [],
        cursor: 0,
      };
      await this.saveState(reset);
      loaded = reset;
    } else if (
      loaded &&
      loaded.initialized &&
      currentRoot !== undefined &&
      loaded.dataRoot !== undefined &&
      loaded.dataRoot !== currentRoot
    ) {
      throw new SyncError(
        `Data folder changed from "${loaded.dataRoot}" to "${currentRoot}"`,
        {
          status: null,
          code: "root_changed",
          retryable: false,
          details: { previousRoot: loaded.dataRoot, currentRoot },
        },
      );
    }

    // Step 1: read every synced file -> D, remembering each file's version token.
    const skipped = new Map<string, string>();
    const { diskFiles, versions, diskRecords } = await this.readDisk(skipped);
    const clientTime = new Date(this.deps.now()).toISOString();

    // Files taking the server's version capture nothing: treat them as skipped
    // for every capture step; Step 6 still writes them (see applyTargetToDisk).
    const adopt = new Set((opts.adoptServer?.paths ?? []).filter(isSyncedPath));
    for (const p of adopt) {
      if (!skipped.has(p)) skipped.set(p, ADOPT_REASON);
    }

    let state: SyncState;
    let bootstrapped: "seed" | "state" | null = null;
    let captured = 0;
    let pushed = 0;
    let pulled = 0;
    let resynced = false;
    let rejected: RejectedOp[] = [];

    if (!loaded || !loaded.initialized) {
      // First run (or recovery after resetState).
      // Push any preserved outbox ops first so unpushed edits are never lost.
      if (loaded && loaded.outbox.length > 0) {
        const prePush = await this.pushOutbox(config, loaded, { versions, skipped });
        pushed += prePush.pushed;
        rejected = [...rejected, ...prePush.rejected];
      }

      const whoami = await this.requestJson<WhoamiResponse>(config, "/v1/whoami");
      if (whoami.protocol !== SYNC_PROTOCOL_VERSION) {
        throw new SyncError(
          `Unsupported sync protocol version ${whoami.protocol} (expected ${SYNC_PROTOCOL_VERSION})`,
          { status: 200, code: "protocol_mismatch", retryable: false },
        );
      }

      if (whoami.head === 0) {
        // Seed: push every valid local record as a put, in batches, then pull normally.
        bootstrapped = "seed";
        const activeDisk = excludeSkipped(diskRecords, skipped);
        const rawSeedOps: OpInput[] = Object.keys(activeDisk)
          .sort(compareCodeUnits)
          .map((k) => {
            const rec = activeDisk[k]!;
            return {
              opId: this.deps.newId(),
              collection: rec.collection,
              recordId: rec.recordId,
              kind: "put",
              body: cloneJson(rec.body),
              clientTime,
            };
          });
        const seedOps = filterValidOps(rawSeedOps, skipped);
        captured = seedOps.length;
        state = {
          version: 1,
          initialized: true,
          ...(currentRoot !== undefined ? { dataRoot: currentRoot } : {}),
          base: cloneBase(excludeSkipped(diskRecords, skipped)),
          server: {},
          outbox: seedOps,
          cursor: 0,
          ...(loaded?.quarantined ? { quarantined: loaded.quarantined } : {}),
        };
        await this.saveState(state);

        const pushRes = await this.pushOutbox(config, state, { versions, skipped, prevBase: {} });
        pushed += pushRes.pushed;
        rejected = [...rejected, ...pushRes.rejected];
        const pullRes = await this.pullInto(config, state, { persist: true });
        pulled = pullRes.pulled;
        resynced = pullRes.resynced;
      } else {
        // Server already has data: read /v1/state page by page, then pull.
        // Records on both sides: server wins. Records only on disk: pushed as put.
        // Nothing is deleted on first run.
        bootstrapped = "state";
        const snap = await this.fetchStateSnapshot(config);
        state = {
          version: 1,
          initialized: false,
          ...(currentRoot !== undefined ? { dataRoot: currentRoot } : {}),
          base: {},
          server: snap.server,
          outbox: [],
          cursor: snap.cursor,
          ...(loaded?.quarantined ? { quarantined: loaded.quarantined } : {}),
        };
        const initialPull = await this.pullInto(config, state, { persist: false });
        pulled += initialPull.pulled;
        resynced = initialPull.resynced;

        const activeDisk = excludeSkipped(diskRecords, skipped);
        const rawDiskOnlyOps: OpInput[] = [];
        for (const k of Object.keys(activeDisk).sort(compareCodeUnits)) {
          const remote = state.server[k];
          if (!remote || remote.deleted) {
            const rec = activeDisk[k]!;
            rawDiskOnlyOps.push({
              opId: this.deps.newId(),
              collection: rec.collection,
              recordId: rec.recordId,
              kind: "put",
              body: cloneJson(rec.body),
              clientTime,
            });
          }
        }
        const diskOnlyOps = filterValidOps(rawDiskOnlyOps, skipped);
        captured = diskOnlyOps.length;
        state.base = cloneBase(excludeSkipped(diskRecords, skipped));
        state.outbox = diskOnlyOps;
        state.initialized = true;
        await this.saveState(state);

        if (state.outbox.length > 0) {
          const pushRes = await this.pushOutbox(config, state, { versions, skipped, prevBase: {} });
          pushed += pushRes.pushed;
          rejected = [...rejected, ...pushRes.rejected];
          const afterPushPull = await this.pullInto(config, state, { persist: true });
          pulled += afterPushPull.pulled;
          resynced = resynced || afterPushPull.resynced;
        }
      }
    } else {
      state = loaded;
      let stateMetaChanged = false;
      if (currentRoot !== undefined && state.dataRoot === undefined) {
        state.dataRoot = currentRoot;
        stateMetaChanged = true;
      }

      // Re-check previously quarantined files: keep them skipped while unchanged
      // on disk so Step 6 never overwrites the local edit with the server's old
      // copy; un-quarantine once the file changes or is removed on disk.
      if (state.quarantined) {
        for (const [qPath, q] of Object.entries(state.quarantined)) {
          const curVer = versions.get(qPath);
          if (adopt.has(qPath)) {
            // The user chose the server's version over the quarantined local edit.
            delete state.quarantined[qPath];
            stateMetaChanged = true;
          } else if (curVer !== undefined && curVer === q.version) {
            if (!skipped.has(qPath)) skipped.set(qPath, q.reason);
          } else {
            delete state.quarantined[qPath];
            stateMetaChanged = true;
          }
        }
        if (Object.keys(state.quarantined).length === 0) {
          delete state.quarantined;
        }
      }

      // Step 2: Capture diff(base, D) -> ops, validate, check mass-delete guard,
      // append to outbox, persist, and update base for non-skipped files.
      // Never diff against server or T — only against base.
      const prevBaseSnapshot = cloneBase(state.base);
      const baseForDiff = excludeSkipped(state.base, skipped);
      const diskForDiff = excludeSkipped(diskRecords, skipped);
      const rawOps = diffRecords(baseForDiff, diskForDiff, this.deps.newId, clientTime);
      const newOps = filterValidOps(rawOps, skipped);
      this.checkMassDeletion(state.base, newOps, opts.allowMassDelete?.paths);

      captured = newOps.length;
      if (newOps.length > 0 || stateMetaChanged) {
        if (newOps.length > 0) {
          state.outbox = [...state.outbox, ...newOps];
          state.base = mergeBaseKeepingSkipped(state.base, diskRecords, skipped);
        }
        await this.saveState(state);
      }

      // Step 3: Push outbox in batches (quarantining any single 400/413 op).
      const pushRes = await this.pushOutbox(config, state, {
        versions,
        skipped,
        prevBase: prevBaseSnapshot,
      });
      pushed = pushRes.pushed;
      rejected = pushRes.rejected;

      // Step 4: Pull from cursor until more is false (handling 410 resync).
      const pullRes = await this.pullInto(config, state, { persist: true });
      pulled = pullRes.pulled;
      resynced = pullRes.resynced;
    }

    // Steps 5 & 6: Target T = server + pending outbox; write changed files conditionally.
    const { written, deleted, conflicts, adopted } = await this.applyTargetToDisk(
      state,
      diskFiles,
      versions,
      skipped,
      adopt,
    );

    const skippedList: SkippedFile[] = [...skipped.entries()]
      .filter(([path, reason]) => reason !== ADOPT_REASON && !adopted.has(path))
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([path, reason]) => ({ path, reason }));

    return {
      bootstrapped,
      resynced,
      captured,
      pushed,
      pulled,
      written,
      deleted,
      conflicts,
      skipped: skippedList,
      rejected,
      pendingOutbox: state.outbox.length,
      cursor: state.cursor,
    };
  }
}
