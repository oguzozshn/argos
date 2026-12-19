// Explicit .ts extensions: this file also runs under plain Node (araclar/mobile-bridge-test.mts).
import {
  SyncClient,
  SyncError,
  backoffDelayMs,
  type FetchLike,
  type SkippedFile,
  type StateStore,
  type SyncConfig,
  type SyncCycleOptions,
  type SyncCycleResult,
  type SyncHaltDetails,
  type SyncState,
} from "../../src/ortak/sync-client.ts";
import type { VirtualFolder } from "./virtual-store.ts";

/**
 * Phone sync controller built directly on Task A's `SyncClient` (unchanged).
 *
 * Pure TypeScript (no Capacitor or DOM imports): handles scheduling (start,
 * resume, 5 s after local write, 60 s foreground poll, exponential back-off),
 * secret loading via `SecureStore`, live status snapshots for the mobile
 * settings screen, and `mass_delete_blocked` halt recovery.
 */

export interface SecureStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export const SECRET_KEYS = {
  syncUrl: "argos.syncUrl",
  syncToken: "argos.syncToken",
  todoistToken: "argos.todoistToken",
} as const;

export interface PhoneCredentials {
  syncUrl: string;
  syncToken: string;
  todoistToken: string | null;
}

export class InMemorySecureStore implements SecureStore {
  private readonly map = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async remove(key: string): Promise<void> {
    this.map.delete(key);
  }
}

export class InMemoryStateStore implements StateStore {
  private state: SyncState | null = null;
  async load(): Promise<SyncState | null> {
    return this.state ? (JSON.parse(JSON.stringify(this.state)) as SyncState) : null;
  }
  async save(state: SyncState): Promise<void> {
    this.state = JSON.parse(JSON.stringify(state)) as SyncState;
  }
}

export interface SyncHaltState {
  code: "mass_delete_blocked" | "root_changed";
  message: string;
  details?: SyncHaltDetails;
}

export interface PhoneSyncStatus {
  configured: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  pendingOutbox: number;
  skipped: SkippedFile[];
  error: string | null;
  halted: SyncHaltState | null;
}

export interface PhoneSyncDeps {
  folder: VirtualFolder;
  state: StateStore;
  secrets: SecureStore;
  fetch: FetchLike;
  now?: () => number;
  newId: () => string;
  pollIntervalMs?: number;
  debounceMs?: number;
  pageLimit?: number;
}

const DEFAULT_POLL_MS = 60_000;
const DEFAULT_DEBOUNCE_MS = 5_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 10 * 60_000;

export async function loadCredentials(secrets: SecureStore): Promise<PhoneCredentials | null> {
  const [url, token, todoist] = await Promise.all([
    secrets.get(SECRET_KEYS.syncUrl),
    secrets.get(SECRET_KEYS.syncToken),
    secrets.get(SECRET_KEYS.todoistToken),
  ]);
  const syncUrl = url?.trim() ?? "";
  const syncToken = token?.trim() ?? "";
  if (!syncUrl || !syncToken) return null;
  return {
    syncUrl,
    syncToken,
    todoistToken: todoist?.trim() || null,
  };
}

export async function saveCredentials(
  secrets: SecureStore,
  creds: { syncUrl: string; syncToken: string; todoistToken?: string | null },
): Promise<void> {
  await secrets.set(SECRET_KEYS.syncUrl, creds.syncUrl.trim());
  await secrets.set(SECRET_KEYS.syncToken, creds.syncToken.trim());
  const td = creds.todoistToken?.trim() ?? "";
  if (td) await secrets.set(SECRET_KEYS.todoistToken, td);
  else await secrets.remove(SECRET_KEYS.todoistToken);
}

export async function clearCredentials(secrets: SecureStore): Promise<void> {
  await Promise.all([
    secrets.remove(SECRET_KEYS.syncUrl),
    secrets.remove(SECRET_KEYS.syncToken),
    secrets.remove(SECRET_KEYS.todoistToken),
  ]);
}

/** The status error when the server could not be reached; the header shows it as offline. */
export const OFFLINE_MESSAGE = "Sunucuya ulaşılamadı";

function formatSyncError(e: unknown): string {
  if (e instanceof SyncError) {
    if (e.code === "root_unavailable") return "Veri klasörüne ulaşılamadı";
    if (e.code === "root_changed") return "Veri klasörü değişti";
    if (e.code === "mass_delete_blocked") return "Çok fazla silme algılandı";
    if (e.code === "network") return OFFLINE_MESSAGE;
    if (e.status === 401 || e.code === "unauthorized") return "Yetki hatası (401) — anahtarı kontrol et";
    if (e.status !== null) return `Sunucu hatası (${e.status})`;
  }
  return e instanceof Error ? e.message : String(e);
}

export class PhoneSyncController {
  private readonly client: SyncClient;
  private readonly folder: VirtualFolder;
  private readonly secrets: SecureStore;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly listeners = new Set<(s: PhoneSyncStatus) => void>();

  private running = false;
  private inForeground = true;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private activeCycles = 0;

  private status: PhoneSyncStatus = {
    configured: false,
    syncing: false,
    lastSyncAt: null,
    pendingOutbox: 0,
    skipped: [],
    error: null,
    halted: null,
  };

  constructor(deps: PhoneSyncDeps) {
    this.folder = deps.folder;
    this.secrets = deps.secrets;
    this.now = deps.now ?? (() => Date.now());
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.client = new SyncClient({
      files: deps.folder.asFileStore(),
      state: deps.state,
      fetch: deps.fetch,
      now: this.now,
      newId: deps.newId,
      // The phone has one stable virtual data folder, so `root_changed` should never occur.
      getRootId: () => "phone",
      pageLimit: deps.pageLimit,
    });
  }

  getStatus(): PhoneSyncStatus {
    return this.status;
  }

  subscribe(fn: (s: PhoneSyncStatus) => void): () => void {
    this.listeners.add(fn);
    fn(this.status);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private setStatus(patch: Partial<PhoneSyncStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const fn of this.listeners) {
      try {
        fn(this.status);
      } catch {
        // Ignore UI subscriber errors.
      }
    }
  }

  private clearTimers(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private scheduleNextPoll(): void {
    if (!this.running || !this.inForeground || this.status.halted) return;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    const delay =
      this.consecutiveFailures > 0
        ? backoffDelayMs(this.consecutiveFailures, BACKOFF_BASE_MS, BACKOFF_CAP_MS)
        : this.pollIntervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.syncNow();
    }, delay);
  }

  /** Starts periodic foreground sync and triggers an immediate cycle. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.inForeground = true;
    void this.syncNow();
  }

  /** Stops timers (e.g. when entering background or signing out). */
  stop(): void {
    this.running = false;
    this.clearTimers();
  }

  /** Called from Capacitor `App` `appStateChange` / `resume`. */
  setForeground(isActive: boolean): void {
    this.inForeground = isActive;
    if (!isActive) {
      this.clearTimers();
      return;
    }
    if (this.running && !this.status.halted) {
      this.consecutiveFailures = 0;
      void this.syncNow();
    }
  }

  /** Called by `VirtualFolder.onLocalWrite`: triggers a sync 5 s after a local edit. */
  notifyLocalWrite(): void {
    if (!this.running || !this.inForeground || this.status.halted) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow();
    }, this.debounceMs);
  }

  /** Runs one sync cycle (throws on error when `rethrow` is true, e.g. during initial setup). */
  async syncNow(opts?: SyncCycleOptions & { rethrow?: boolean }): Promise<SyncCycleResult | null> {
    // Do not run ordinary cycles while halted until the user chooses a recovery action.
    if (this.status.halted && !opts?.allowMassDelete && !opts?.resetState) {
      return null;
    }

    const creds = await loadCredentials(this.secrets);
    if (!creds) {
      this.setStatus({ configured: false, syncing: false, error: null, halted: null });
      return null;
    }

    const config: SyncConfig = { url: creds.syncUrl, token: creds.syncToken };
    this.activeCycles += 1;
    this.setStatus({ configured: true, syncing: true, error: null });

    try {
      const res = await this.client.sync(config, {
        allowMassDelete: opts?.allowMassDelete,
        resetState: opts?.resetState,
        adoptServer: opts?.adoptServer,
      });
      this.activeCycles = Math.max(0, this.activeCycles - 1);
      this.consecutiveFailures = 0;
      this.setStatus({
        configured: true,
        syncing: this.activeCycles > 0,
        lastSyncAt: new Date(this.now()).toISOString(),
        pendingOutbox: res.pendingOutbox,
        skipped: res.skipped,
        error: null,
        halted: null,
      });
      this.scheduleNextPoll();
      return res;
    } catch (e) {
      this.activeCycles = Math.max(0, this.activeCycles - 1);
      if (e instanceof SyncError && (e.code === "mass_delete_blocked" || e.code === "root_changed")) {
        this.clearTimers();
        this.setStatus({
          configured: true,
          syncing: this.activeCycles > 0,
          pendingOutbox: this.client.getPendingCount(),
          error: formatSyncError(e),
          halted: {
            code: e.code,
            message: formatSyncError(e),
            details: e.details,
          },
        });
        if (opts?.rethrow) throw e;
        return null;
      }

      const retryable = e instanceof SyncError && e.retryable;
      if (retryable) this.consecutiveFailures += 1;
      else this.consecutiveFailures = 0;

      this.setStatus({
        configured: true,
        syncing: this.activeCycles > 0,
        pendingOutbox: this.client.getPendingCount(),
        error: formatSyncError(e),
      });
      this.scheduleNextPoll();
      if (opts?.rethrow) throw e;
      return null;
    }
  }

  /** Recovery action "Silmeleri gönder": confirms the exact blocked path list once. */
  confirmMassDelete(paths: string[]): Promise<SyncCycleResult | null> {
    return this.syncNow({ allowMassDelete: { paths } });
  }

  /**
   * Recovery action "Sunucudan geri yükle": resets state and merges from the
   * server (deletes nothing). Unreadable files take the server's version too.
   */
  restoreFromServer(): Promise<SyncCycleResult | null> {
    return this.adoptServerFor(null, { resetState: true });
  }

  /**
   * "Sunucudaki sürümle değiştir" for unreadable files: each broken file is
   * kept as `<path>.<time>.corrupt` and the server's version is written in
   * its place; a file the server does not have leaves the phone. Nothing is
   * pushed for these files. If the cycle fails, nothing changed on disk.
   */
  replaceWithServer(paths: string[]): Promise<SyncCycleResult | null> {
    return this.adoptServerFor(paths, { rethrow: true });
  }

  private async adoptServerFor(
    paths: string[] | null,
    opts: { resetState?: boolean; rethrow?: boolean },
  ): Promise<SyncCycleResult | null> {
    const corrupt = await this.folder.corruptPaths();
    const targets = paths === null ? corrupt : paths.filter((p) => corrupt.includes(p));
    if (targets.length === 0) {
      return opts.resetState ? this.syncNow(opts) : null;
    }
    this.folder.allowCorruptOverwrite(targets);
    let res: SyncCycleResult | null;
    try {
      res = await this.syncNow({ ...opts, adoptServer: { paths: targets } });
    } finally {
      this.folder.clearCorruptOverwrite();
    }
    if (res) {
      // No server copy: the cycle dropped it from `base`, so it can leave the phone now.
      const still = new Set(await this.folder.corruptPaths());
      for (const p of targets) {
        if (still.has(p)) await this.folder.setAside(p);
      }
    }
    return res;
  }
}
