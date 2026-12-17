import { app, powerMonitor } from "electron";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSyncedPath } from "../ortak/sync-mapping";
import {
  SyncClient,
  SyncError,
  backoffDelayMs,
  type SyncConfig,
  type SyncCycleResult,
} from "../ortak/sync-client";
import { degisimeAbone } from "./izle";
import { syncLog } from "./sync-log";
import { createJsonStateStore, createNodeFileStore } from "./sync-store";
import { tepsiSyncDurumu } from "./tepsi";
import { gizliYolu } from "./todoist";
import { dataDir } from "./veri";
import { jsonCoz, tamYol } from "./veri-cekirdek";

/**
 * Desktop scheduling and Electron wiring for the Argos sync client.
 *
 * The sync engine lives in `src/ortak/sync-client.ts` and the Node FileStore /
 * StateStore in `src/main/sync-store.ts`. This module only handles:
 * - reading `syncUrl` and `syncToken` from `gizli.json` (token never leaves main)
 * - persisting client state in `userData/sync-state.json` (not in `data/`)
 * - triggering cycles on start, 5 s after local data changes (ignoring own writes),
 *   every 60 s, and on system resume/unlock
 * - exponential back-off on network errors and 5xx (capped at 10 min)
 * - tray status and log file (`argos-sync.log`)
 */

const POLL_INTERVAL_MS = 60_000;
const DEBOUNCE_MS = 5_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 10 * 60_000;
/** How long we remember our own file writes to suppress chokidar echoes. */
const OWN_WRITE_TTL_MS = 15_000;

let client: SyncClient | null = null;
let started = false;
let pollTimer: NodeJS.Timeout | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
let unsubWatch: (() => void) | null = null;
let wakeHandler: (() => void) | null = null;

let inFlight = false;
let runAgain = false;
let consecutiveTransientFailures = 0;
let lastSuccess: Date | null = null;
/** Tracks whether we already logged that sync settings are absent (log once). */
let absentLogged = false;
/** Files whose ops were quarantined on server 400/413 so the tray warning stays visible. */
const rejectedFiles = new Set<string>();

/** Own writes remembered by relative path -> { mtime written (null if deleted), timestamp }. */
const ownWrites = new Map<string, { mtime: number | null; at: number }>();

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type SettingsResult =
  | { kind: "ok"; config: SyncConfig }
  | { kind: "absent"; reason: string };

function readSettings(): SettingsResult {
  let filePath: string;
  try {
    filePath = gizliYolu();
  } catch (e) {
    return { kind: "absent", reason: `gizli.json path could not be resolved: ${errorMessage(e)}` };
  }
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? { kind: "absent", reason: `secrets file missing (${filePath}); sync disabled` }
      : { kind: "absent", reason: `secrets file unreadable (${filePath}): ${code ?? ""} ${errorMessage(e)}`.trim() };
  }
  let parsed: { syncUrl?: unknown; syncToken?: unknown };
  try {
    parsed = jsonCoz<{ syncUrl?: unknown; syncToken?: unknown }>(text);
  } catch (e) {
    return { kind: "absent", reason: `secrets file invalid JSON (${filePath}): ${errorMessage(e)}` };
  }
  const url = typeof parsed.syncUrl === "string" ? parsed.syncUrl.trim() : "";
  const token = typeof parsed.syncToken === "string" ? parsed.syncToken.trim() : "";
  if (!url || !token) {
    return { kind: "absent", reason: `syncUrl or syncToken absent in ${filePath}; sync disabled` };
  }
  return { kind: "ok", config: { url, token } };
}

function recordOwnWrite(path: string, mtime: number | null): void {
  const now = Date.now();
  ownWrites.set(path, { mtime, at: now });
  for (const [k, v] of ownWrites) {
    if (now - v.at > OWN_WRITE_TTL_MS) ownWrites.delete(k);
  }
}

/**
 * Checks whether a watcher event for `path` is just the delayed echo of a write
 * or delete made by our sync client. Compares the current disk mtime against
 * the mtime our write produced, so a real edit made right afterwards is never
 * swallowed.
 */
function isOwnWriteEcho(path: string): boolean {
  const entry = ownWrites.get(path);
  if (!entry) return false;
  if (Date.now() - entry.at > OWN_WRITE_TTL_MS) {
    ownWrites.delete(path);
    return false;
  }
  let diskMtime: number | null;
  try {
    diskMtime = statSync(tamYol(dataDir(), path)).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      diskMtime = null;
    } else {
      return false;
    }
  }
  if (diskMtime === entry.mtime) return true;
  ownWrites.delete(path);
  return false;
}

function formatUserError(e: unknown): string {
  if (e instanceof SyncError) {
    if (e.code === "root_changed") return "veri klasörü değişti";
    if (e.code === "mass_delete_blocked") return "çok fazla silme algılandı";
    if (e.code === "network") return "sunucuya ulaşılamadı";
    if (e.status === 401 || e.code === "unauthorized") return "yetki hatası (401)";
    if (e.status !== null) return `sunucu ${e.status}`;
  }
  return errorMessage(e);
}

function formatTrayWarning(res: SyncCycleResult): string | null {
  const parts: string[] = [];
  if (res.skipped.length > 0) {
    const names = res.skipped.slice(0, 2).map((s) => s.path);
    const more = res.skipped.length > 2 ? ` +${res.skipped.length - 2}` : "";
    parts.push(`atlandı: ${names.join(", ")}${more}`);
  }
  if (rejectedFiles.size > 0) {
    const all = [...rejectedFiles];
    const names = all.slice(0, 2);
    const more = all.length > 2 ? ` +${all.length - 2}` : "";
    parts.push(`reddedildi: ${names.join(", ")}${more}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function scheduleNextPoll(): void {
  if (!started) return;
  if (pollTimer) clearTimeout(pollTimer);
  const delay =
    consecutiveTransientFailures > 0
      ? backoffDelayMs(consecutiveTransientFailures, BACKOFF_BASE_MS, BACKOFF_CAP_MS)
      : POLL_INTERVAL_MS;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    triggerCycle("poll");
  }, delay);
}

function scheduleDebouncedChange(): void {
  if (!started) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    triggerCycle("change");
  }, DEBOUNCE_MS);
}

function triggerCycle(reason: string): void {
  if (!started || !client) return;
  if (inFlight) {
    runAgain = true;
    return;
  }
  inFlight = true;
  void executeCycle(reason).finally(() => {
    inFlight = false;
    if (started && runAgain) {
      runAgain = false;
      triggerCycle("queued");
    } else {
      scheduleNextPoll();
    }
  });
}

async function executeCycle(reason: string): Promise<void> {
  const settings = readSettings();
  if (settings.kind !== "ok") {
    tepsiSyncDurumu(null);
    consecutiveTransientFailures = 0;
    if (!absentLogged) {
      absentLogged = true;
      syncLog(settings.reason);
    }
    return;
  }
  absentLogged = false;

  const startedAt = Date.now();
  try {
    const res = await client!.sync(settings.config);
    consecutiveTransientFailures = 0;
    lastSuccess = new Date();
    for (const r of res.rejected) rejectedFiles.add(r.path ?? r.recordId);
    const warning = formatTrayWarning(res);
    tepsiSyncDurumu({
      sonBasarili: lastSuccess,
      bekleyen: res.pendingOutbox,
      hata: null,
      uyari: warning,
    });

    const elapsed = Date.now() - startedAt;
    const parts: string[] = [];
    if (res.bootstrapped) parts.push(`bootstrap=${res.bootstrapped}`);
    if (res.resynced) parts.push("resynced");
    if (res.captured > 0) parts.push(`captured=${res.captured}`);
    if (res.pushed > 0) parts.push(`pushed=${res.pushed}`);
    if (res.pulled > 0) parts.push(`pulled=${res.pulled}`);
    if (res.written.length > 0) parts.push(`written=${res.written.length}`);
    if (res.deleted.length > 0) parts.push(`deleted=${res.deleted.length}`);
    if (res.conflicts.length > 0) parts.push(`conflicts=${res.conflicts.join(",")}`);
    if (res.skipped.length > 0) {
      parts.push(`skipped=[${res.skipped.map((s) => `${s.path}: ${s.reason}`).join("; ")}]`);
    }
    if (res.rejected.length > 0) {
      parts.push(`rejected=[${res.rejected.map((r) => `${r.path ?? r.recordId}: ${r.reason}`).join("; ")}]`);
    }
    if (res.pendingOutbox > 0) parts.push(`pending=${res.pendingOutbox}`);

    // Keep the log quiet on uneventful 60 s polls; log only when something happened.
    if (parts.length > 0) {
      syncLog(`${reason}: ok ${parts.join(" ")} (cursor=${res.cursor}, ${elapsed} ms)`);
    }
  } catch (e) {
    const elapsed = Date.now() - startedAt;
    const msg = errorMessage(e);
    const shouldHalt = e instanceof SyncError && (e.code === "root_changed" || e.code === "mass_delete_blocked");
    if (shouldHalt) {
      console.error(`[sync] HALTED (${reason}):`, msg);
      syncLog(`${reason}: HALTED (${elapsed} ms) — ${msg}`);
      stopSync();
      tepsiSyncDurumu({
        sonBasarili: lastSuccess,
        bekleyen: client?.getPendingCount() ?? 0,
        hata: formatUserError(e),
        durdu: true,
      });
      return;
    }

    const retryable = e instanceof SyncError && e.retryable;
    if (retryable) {
      consecutiveTransientFailures += 1;
    } else {
      consecutiveTransientFailures = 0;
    }
    const nextBackoff = retryable
      ? ` (retry in ${Math.round(backoffDelayMs(consecutiveTransientFailures, BACKOFF_BASE_MS, BACKOFF_CAP_MS) / 1000)}s)`
      : "";
    console.error(`[sync] ${reason}:`, msg);
    syncLog(`${reason}: ERROR (${elapsed} ms) — ${msg}${nextBackoff}`);
    tepsiSyncDurumu({
      sonBasarili: lastSuccess,
      bekleyen: client?.getPendingCount() ?? 0,
      hata: formatUserError(e),
    });
  }
}

export function startSync(): void {
  if (started) return;
  started = true;
  absentLogged = false;
  consecutiveTransientFailures = 0;
  runAgain = false;

  const statePath = join(app.getPath("userData"), "sync-state.json");
  client = new SyncClient({
    files: createNodeFileStore(() => dataDir(), { onWrite: recordOwnWrite }),
    state: createJsonStateStore(statePath),
    fetch: (input, init) => globalThis.fetch(input, init),
    now: () => Date.now(),
    newId: () => randomUUID(),
    getRootId: () => dataDir(),
  });

  syncLog(`started — dataDir=${dataDir()}, state=${statePath}`);

  wakeHandler = () => {
    consecutiveTransientFailures = 0;
    triggerCycle("wake");
  };
  powerMonitor.on("resume", wakeHandler);
  powerMonitor.on("unlock-screen", wakeHandler);

  unsubWatch = degisimeAbone((path) => {
    if (!isSyncedPath(path)) return;
    if (isOwnWriteEcho(path)) return;
    scheduleDebouncedChange();
  });

  triggerCycle("start");
}

export function stopSync(): void {
  started = false;
  runAgain = false;
  if (pollTimer) clearTimeout(pollTimer);
  if (debounceTimer) clearTimeout(debounceTimer);
  pollTimer = null;
  debounceTimer = null;
  if (unsubWatch) {
    unsubWatch();
    unsubWatch = null;
  }
  if (wakeHandler) {
    powerMonitor.off("resume", wakeHandler);
    powerMonitor.off("unlock-screen", wakeHandler);
    wakeHandler = null;
  }
}
