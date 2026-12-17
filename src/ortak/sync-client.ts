// Explicit .ts extension: this file also runs under plain Node (araclar/sync-client-test.mts).
import {
  LIMITS,
  SYNC_PROTOCOL_VERSION,
  applyOp,
  type ErrorResponse,
  type JsonValue,
  type OpInput,
  type PullResponse,
  type PushResponse,
  type RecordState,
  type StateResponse,
  type SyncErrorCode,
} from "./sync-protocol.ts";
import {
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

export interface SyncState {
  version: 1;
  /** True once initial seed or state bootstrap has completed. */
  initialized: boolean;
  /** Records as last read from or written to disk (what the disk is believed to hold). */
  base: Record<string, MappedRecord>;
  /** Records as materialized from pulled ops / state bootstrap, each with its seq. */
  server: Record<string, RecordState>;
  /** Ops not yet acknowledged by a push. */
  outbox: OpInput[];
  /** Last applied seq. */
  cursor: number;
}

export interface StateStore {
  load(): Promise<SyncState | null>;
  save(state: SyncState): Promise<void>;
}

export interface SyncConfig {
  url: string;
  token: string;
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

export interface SyncClientDeps {
  files: FileStore;
  state: StateStore;
  fetch: FetchLike;
  /** Returns current epoch milliseconds. */
  now: () => number;
  /** Returns a fresh unique opId (UUID). */
  newId: () => string;
  /** HTTP request timeout in milliseconds (default 30 000). */
  timeoutMs?: number;
  /** Page size for `/v1/pull` and `/v1/state` (default protocol defaults; smaller in tests). */
  pageLimit?: number;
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
  pendingOutbox: number;
  cursor: number;
}

export class SyncError extends Error {
  readonly status: number | null;
  readonly code: SyncErrorCode | "network" | "invalid_response" | "protocol_mismatch";
  /** True for network failures and 5xx responses, where exponential back-off applies. */
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: {
      status: number | null;
      code: SyncErrorCode | "network" | "invalid_response" | "protocol_mismatch";
      retryable: boolean;
    },
  ) {
    super(message);
    this.name = "SyncError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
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
 * (network errors and 5xx), starting at 30 s and capped at 10 min.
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
  sync(config: SyncConfig): Promise<SyncCycleResult> {
    const run = this.queue.then(() => this.runCycle(config));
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
      const code: SyncErrorCode | "invalid_response" =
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

  /** Step 1: read every synced file and remember each file's version token. */
  private async readDisk(): Promise<{
    diskFiles: Record<string, JsonValue>;
    versions: Map<string, string>;
    diskRecords: Record<string, MappedRecord>;
  }> {
    const rawPaths = await this.deps.files.list();
    const paths = rawPaths.filter(isSyncedPath).sort(compareCodeUnits);
    const diskFiles: Record<string, JsonValue> = {};
    const versions = new Map<string, string>();

    for (const p of paths) {
      const read = await this.deps.files.read(p);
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

  /** Step 3: push outbox in batches, removing ops only after a push answers them. */
  private async pushOutbox(config: SyncConfig, state: SyncState): Promise<number> {
    let pushed = 0;
    while (state.outbox.length > 0) {
      const batch = nextPushBatch(state.outbox);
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
      await this.saveState(state);
    }
    return pushed;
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
  ): Promise<{ written: string[]; deleted: string[]; conflicts: string[] }> {
    const targetRecords = computeTargetRecords(state.server, state.outbox);
    const targetFiles = filesFromRecords(targetRecords);

    const allPaths = [...new Set([...Object.keys(diskFiles), ...Object.keys(targetFiles)])].sort(
      compareCodeUnits,
    );

    const written: string[] = [];
    const deleted: string[] = [];
    const conflicts: string[] = [];
    const writeErrors: string[] = [];
    let baseChanged = false;

    for (const path of allPaths) {
      const hasDisk = Object.prototype.hasOwnProperty.call(diskFiles, path);
      const hasTarget = Object.prototype.hasOwnProperty.call(targetFiles, path);

      if (hasTarget) {
        const targetContent = targetFiles[path]!;
        if (hasDisk && deepEqual(targetContent, diskFiles[path])) {
          continue;
        }
        const expectedVersion = hasDisk ? (versions.get(path) ?? null) : null;
        const res = await this.deps.files.write(path, targetContent, expectedVersion);
        if (res.ok) {
          written.push(path);
          // Set base for this file to the exact records of what was written to disk.
          replaceFileInBase(state.base, path, recordsFromFile(path, targetContent));
          baseChanged = true;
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

    return { written, deleted, conflicts };
  }

  private async runCycle(config: SyncConfig): Promise<SyncCycleResult> {
    const loaded = await this.deps.state.load();
    if (loaded) this.pendingCount = loaded.outbox.length;

    // Step 1: read every synced file -> D, remembering each file's version token.
    const { diskFiles, versions, diskRecords } = await this.readDisk();
    const clientTime = new Date(this.deps.now()).toISOString();

    let state: SyncState;
    let bootstrapped: "seed" | "state" | null = null;
    let captured = 0;
    let pushed = 0;
    let pulled = 0;
    let resynced = false;

    if (!loaded || !loaded.initialized) {
      // First run (no state).
      const whoami = await this.requestJson<WhoamiResponse>(config, "/v1/whoami");
      if (whoami.protocol !== SYNC_PROTOCOL_VERSION) {
        throw new SyncError(
          `Unsupported sync protocol version ${whoami.protocol} (expected ${SYNC_PROTOCOL_VERSION})`,
          { status: 200, code: "protocol_mismatch", retryable: false },
        );
      }

      if (whoami.head === 0) {
        // Seed: push every local record as a put, in batches, then pull normally.
        bootstrapped = "seed";
        const seedOps: OpInput[] = Object.keys(diskRecords)
          .sort(compareCodeUnits)
          .map((k) => {
            const rec = diskRecords[k]!;
            return {
              opId: this.deps.newId(),
              collection: rec.collection,
              recordId: rec.recordId,
              kind: "put",
              body: cloneJson(rec.body),
              clientTime,
            };
          });
        captured = seedOps.length;
        state = {
          version: 1,
          initialized: true,
          base: cloneBase(diskRecords),
          server: {},
          outbox: seedOps,
          cursor: 0,
        };
        await this.saveState(state);

        pushed = await this.pushOutbox(config, state);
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
          base: cloneBase(diskRecords),
          server: snap.server,
          outbox: [],
          cursor: snap.cursor,
        };
        const initialPull = await this.pullInto(config, state, { persist: false });
        pulled += initialPull.pulled;
        resynced = initialPull.resynced;

        const diskOnlyOps: OpInput[] = [];
        for (const k of Object.keys(diskRecords).sort(compareCodeUnits)) {
          const remote = state.server[k];
          if (!remote || remote.deleted) {
            const rec = diskRecords[k]!;
            diskOnlyOps.push({
              opId: this.deps.newId(),
              collection: rec.collection,
              recordId: rec.recordId,
              kind: "put",
              body: cloneJson(rec.body),
              clientTime,
            });
          }
        }
        captured = diskOnlyOps.length;
        state.outbox = diskOnlyOps;
        state.initialized = true;
        await this.saveState(state);

        if (state.outbox.length > 0) {
          pushed = await this.pushOutbox(config, state);
          const afterPushPull = await this.pullInto(config, state, { persist: true });
          pulled += afterPushPull.pulled;
          resynced = resynced || afterPushPull.resynced;
        }
      }
    } else {
      state = loaded;

      // Step 2: Capture diff(base, D) -> ops, append to outbox, persist, set base = D.
      // Never diff against server or T — only against base.
      const newOps = diffRecords(state.base, diskRecords, this.deps.newId, clientTime);
      captured = newOps.length;
      if (newOps.length > 0) {
        state.outbox = [...state.outbox, ...newOps];
        state.base = cloneBase(diskRecords);
        await this.saveState(state);
      }

      // Step 3: Push outbox in batches.
      pushed = await this.pushOutbox(config, state);

      // Step 4: Pull from cursor until more is false (handling 410 resync).
      const pullRes = await this.pullInto(config, state, { persist: true });
      pulled = pullRes.pulled;
      resynced = pullRes.resynced;
    }

    // Steps 5 & 6: Target T = server + pending outbox; write changed files conditionally.
    const { written, deleted, conflicts } = await this.applyTargetToDisk(state, diskFiles, versions);

    return {
      bootstrapped,
      resynced,
      captured,
      pushed,
      pulled,
      written,
      deleted,
      conflicts,
      pendingOutbox: state.outbox.length,
      cursor: state.cursor,
    };
  }
}
