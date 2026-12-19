// Explicit .ts extensions: this file also runs under plain Node (araclar/mobile-bridge-test.mts).
import type { JsonValue } from "../../src/ortak/sync-protocol.ts";
import { cloneJson, isSyncedPath } from "../../src/ortak/sync-mapping.ts";
import type {
  FileDeleteResult,
  FileReadResult,
  FileStore,
  FileWriteResult,
} from "../../src/ortak/sync-client.ts";
import type { DegisimOlayi, Okuma, Yazma } from "../../src/ortak/tipler.ts";

/**
 * Virtual data folder for the phone app.
 *
 * Pure TypeScript (no Capacitor, Node, or DOM imports) backed by a pluggable
 * `FileBackend` (Capacitor `Filesystem` on Android, in-memory in tests).
 *
 * Provides BOTH:
 * - `ArgosApi["veri"]` (`oku`, `yaz`, `listele`, `sil`) for the existing renderer
 * - Task A's `FileStore` (`exists`, `list`, `read`, `write`, `delete`) for `SyncClient`
 *
 * Every file carries a strictly monotonic numeric `mtime` token so conflict
 * checks (`beklenenMtime`) never suffer from Android's 1-second filesystem
 * timestamp granularity. Per-file writes and deletes are serialized on one
 * promise queue just like `src/main/veri-cekirdek.ts`.
 */

export interface StoredFile {
  content: JsonValue;
  mtime: number;
}

/**
 * Placeholder for a JSON file that exists on storage but could not be read or
 * parsed during hydration. Kept in the virtual folder instead of dropped so
 * sync skips it rather than pushing a delete across every device.
 */
export interface CorruptFile {
  corrupt: string;
  mtime: number;
}

export type StoredEntry = StoredFile | CorruptFile;

export function isCorruptEntry(entry: StoredEntry): entry is CorruptFile {
  return "corrupt" in entry;
}

export interface FileBackend {
  /** Whether the backing data root exists on storage. */
  exists(): Promise<boolean>;
  /** Loads all stored files on first hydration (`/-separated` relative paths). */
  loadAll(): Promise<Map<string, StoredEntry>>;
  /** Persists one file durably. */
  saveFile(path: string, file: StoredFile): Promise<void>;
  /** Removes one file durably (idempotent when already absent). */
  deleteFile(path: string): Promise<void>;
  /**
   * Moves the file at `path` out of the synced set, keeping its bytes as
   * `backupPath` (a name that does not end in `.json`, so it is never listed
   * or synced again).
   */
  setAside(path: string, backupPath: string): Promise<void>;
}

export interface RawFsEntry {
  name: string;
  type: "file" | "directory";
  mtime?: number;
}

/** Minimal filesystem primitives used by `createAtomicFileBackend`. */
export interface RawFsIo {
  existsDir(): Promise<boolean>;
  ensureDir(): Promise<void>;
  readdir(relDir: string): Promise<RawFsEntry[]>;
  readText(relPath: string): Promise<string>;
  writeText(relPath: string, text: string): Promise<void>;
  rename(fromRelPath: string, toRelPath: string): Promise<void>;
  deleteFile(relPath: string): Promise<void>;
}

/**
 * Builds an atomic `FileBackend` over raw filesystem primitives:
 * - `saveFile` writes `<path>.tmp` then renames over `<path>` so an
 *   interrupted write never leaves a truncated target file.
 * - `loadAll` promotes orphaned valid `x.json.tmp` files (left if a crash
 *   happens after Android deletes the destination before `renameTo`), keeps
 *   unreadable `.json` / orphaned `.json.tmp` files as `CorruptFile` entries
 *   so sync skips them rather than pushing deletes, deletes a `.tmp` only when
 *   its target exists, and propagates subfolder `readdir` errors.
 */
export function createAtomicFileBackend(io: RawFsIo, now: () => number = () => Date.now()): FileBackend {
  async function walk(relDir: string, out: Map<string, StoredEntry>): Promise<void> {
    let entries: RawFsEntry[];
    try {
      entries = await io.readdir(relDir);
    } catch (err) {
      if (relDir === "" && !(await io.existsDir())) return;
      throw err;
    }

    const fileNames = new Set(entries.filter((e) => e.type === "file").map((e) => e.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.type === "directory") {
        await walk(childRel, out);
      } else if (entry.name.endsWith(".json")) {
        const mtime = typeof entry.mtime === "number" && entry.mtime > 0 ? entry.mtime : now();
        try {
          const text = await io.readText(childRel);
          const content = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as JsonValue;
          out.set(childRel, { content, mtime });
        } catch (err) {
          out.set(childRel, {
            corrupt: err instanceof Error ? err.message : String(err),
            mtime,
          });
        }
      } else if (entry.name.endsWith(".json.tmp")) {
        const targetName = entry.name.slice(0, -4);
        const targetRel = relDir ? `${relDir}/${targetName}` : targetName;
        if (fileNames.has(targetName)) {
          await io.deleteFile(childRel).catch(() => undefined);
        } else {
          // Android's Filesystem.rename deletes the destination before renameTo;
          // a crash between those calls leaves only `x.json.tmp`.
          const mtime = typeof entry.mtime === "number" && entry.mtime > 0 ? entry.mtime : now();
          let content: JsonValue;
          try {
            const text = await io.readText(childRel);
            content = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as JsonValue;
          } catch (err) {
            out.set(targetRel, {
              corrupt: err instanceof Error ? err.message : String(err),
              mtime,
            });
            continue;
          }
          // The content is good even if the rename fails: keep it, and the next
          // hydration (or the next save of this path) puts the file in place.
          await io.rename(childRel, targetRel).catch(() => undefined);
          out.set(targetRel, { content, mtime });
        }
      } else if (entry.name.endsWith(".tmp")) {
        const targetName = entry.name.slice(0, -4);
        if (fileNames.has(targetName)) {
          await io.deleteFile(childRel).catch(() => undefined);
        }
      }
    }
  }

  return {
    async exists(): Promise<boolean> {
      return io.existsDir();
    },

    async loadAll(): Promise<Map<string, StoredEntry>> {
      await io.ensureDir();
      const map = new Map<string, StoredEntry>();
      await walk("", map);
      return map;
    },

    async saveFile(path: string, file: StoredFile): Promise<void> {
      await io.ensureDir();
      const tmpPath = `${path}.tmp`;
      const payload = JSON.stringify(file.content, null, 2) + "\n";
      await io.writeText(tmpPath, payload);
      await io.rename(tmpPath, path);
    },

    async deleteFile(path: string): Promise<void> {
      try {
        await io.deleteFile(path);
      } catch {
        // Already absent.
      }
    },

    async setAside(path: string, backupPath: string): Promise<void> {
      await io.rename(path, backupPath);
    },
  };
}

/** Pure in-memory `FileBackend` for unit/integration tests. */
export class InMemoryFileBackend implements FileBackend {
  private readonly files = new Map<string, StoredEntry>();
  private rootPresent = true;

  setExists(value: boolean): void {
    this.rootPresent = value;
  }

  /** Marks a path as an unreadable/corrupt file on storage (for tests). */
  setCorrupt(path: string, error: string, mtime = Date.now()): void {
    this.files.set(path, { corrupt: error, mtime });
  }

  /** Direct read/write helper for test inspection. */
  snapshot(): Map<string, StoredEntry> {
    const out = new Map<string, StoredEntry>();
    for (const [k, v] of this.files) {
      out.set(k, isCorruptEntry(v) ? { ...v } : { content: cloneJson(v.content), mtime: v.mtime });
    }
    return out;
  }

  async exists(): Promise<boolean> {
    return this.rootPresent;
  }

  async loadAll(): Promise<Map<string, StoredEntry>> {
    return this.snapshot();
  }

  async saveFile(path: string, file: StoredFile): Promise<void> {
    this.files.set(path, { content: cloneJson(file.content), mtime: file.mtime });
  }

  async deleteFile(path: string): Promise<void> {
    this.files.delete(path);
  }

  /** Files moved aside with `setAside`, by backup path (for tests). */
  readonly asideFiles = new Map<string, StoredEntry>();

  async setAside(path: string, backupPath: string): Promise<void> {
    const entry = this.files.get(path);
    if (!entry) throw new Error(`ENOENT: ${path}`);
    this.asideFiles.set(backupPath, entry);
    this.files.delete(path);
  }
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Normalizes a relative file path and locks it inside the virtual data folder,
 * mirroring `tamYol` in `src/main/veri-cekirdek.ts`.
 */
export function normalizePath(raw: string): string {
  if (!raw || typeof raw !== "string") throw new Error("yol boş");
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new Error("mutlak yol kabul edilmez");
  }
  const normalized = raw.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") throw new Error("yol veri klasörünün dışında");
    clean.push(part);
  }
  if (clean.length === 0) throw new Error("yol boş");
  return clean.join("/");
}

/** Normalizes a relative folder path for `listele` ("." / "" -> root ""). */
export function normalizeFolder(raw: string): string {
  if (!raw || raw === "." || raw === "./") return "";
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new Error("mutlak yol kabul edilmez");
  }
  const normalized = raw.replace(/\\/g, "/");
  const clean: string[] = [];
  for (const part of normalized.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") throw new Error("yol veri klasörünün dışında");
    clean.push(part);
  }
  return clean.join("/");
}

function toJsonValue(value: unknown): JsonValue {
  // Match desktop `JSON.stringify` + `JSON.parse`: strips `undefined` properties.
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export interface VirtualFolderOptions {
  backend: FileBackend;
  now?: () => number;
  /** Called when the local UI writes or deletes a synced file (not called for sync engine writes). */
  onLocalWrite?: (path: string) => void;
}

export class VirtualFolder {
  private readonly backend: FileBackend;
  private readonly now: () => number;
  private readonly onLocalWrite?: (path: string) => void;
  private readonly listeners = new Set<(event: DegisimOlayi) => void>();
  private readonly queues = new Map<string, Promise<void>>();
  private cache: Map<string, StoredEntry> | null = null;
  private loading: Promise<Map<string, StoredEntry>> | null = null;

  constructor(opts: VirtualFolderOptions) {
    this.backend = opts.backend;
    this.now = opts.now ?? (() => Date.now());
    this.onLocalWrite = opts.onLocalWrite;
  }

  private async ensureLoaded(): Promise<Map<string, StoredEntry>> {
    if (this.cache) return this.cache;
    if (!this.loading) {
      this.loading = this.backend
        .loadAll()
        .then((map) => {
          this.cache = map;
          return map;
        })
        .catch((err) => {
          // Reset so the next call retries instead of staying stuck on a failed load.
          this.loading = null;
          throw err;
        });
    }
    return this.loading;
  }

  /** Serializes mutations to the same path, matching `veri-cekirdek.ts`. */
  private enqueue<T>(path: string, work: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(path) ?? Promise.resolve();
    const run = prev.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(path, tail);
    void tail.then(() => {
      if (this.queues.get(path) === tail) this.queues.delete(path);
    });
    return run;
  }

  private emit(olay: DegisimOlayi): void {
    for (const fn of this.listeners) {
      try {
        fn(olay);
      } catch {
        // One listener failing must not break other screens.
      }
    }
  }

  /** Subscribes to file change events (equivalent to `degisimDinle` on desktop). */
  subscribe(fn: (olay: DegisimOlayi) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /* --- ArgosApi["veri"] surface -------------------------------------------- */

  async oku<T = unknown>(yol: string): Promise<Okuma<T>> {
    const norm = normalizePath(yol);
    const map = await this.ensureLoaded();
    const entry = map.get(norm);
    if (!entry) return { veri: null, mtime: null, yol: norm };
    if (isCorruptEntry(entry)) {
      throw new Error(`Dosya okunamadı (${norm}): ${entry.corrupt}`);
    }
    return { veri: cloneJson(entry.content) as T, mtime: entry.mtime, yol: norm };
  }

  yaz(yol: string, icerik: unknown, beklenenMtime: number | null): Promise<Yazma> {
    return this.writeInternal(yol, icerik, beklenenMtime, "local");
  }

  async listele(goreceKlasor: string): Promise<string[]> {
    const folder = normalizeFolder(goreceKlasor);
    const map = await this.ensureLoaded();
    const prefix = folder ? `${folder}/` : "";
    const out: string[] = [];
    for (const path of map.keys()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.includes("/") || !rest.endsWith(".json")) continue;
      out.push(rest);
    }
    return out.sort((a, b) => a.localeCompare(b, "tr"));
  }

  /** Paths of synced files that exist on storage but cannot be read. */
  async corruptPaths(): Promise<string[]> {
    const map = await this.ensureLoaded();
    return [...map.entries()]
      .filter(([path, entry]) => isCorruptEntry(entry) && isSyncedPath(path))
      .map(([path]) => path)
      .sort(compareCodeUnits);
  }

  /** Unreadable files that sync may replace with the server's version (see `allowCorruptOverwrite`). */
  private readonly corruptOverwrite = new Set<string>();

  /**
   * Lets the next sync writes replace these unreadable files (each one's bytes
   * are kept as `<path>.<time>.corrupt` first). Pair with `adoptServer` for the
   * same paths, and clear it with `clearCorruptOverwrite` after the cycle.
   */
  allowCorruptOverwrite(paths: string[]): void {
    for (const p of paths) this.corruptOverwrite.add(normalizePath(p));
  }

  clearCorruptOverwrite(): void {
    this.corruptOverwrite.clear();
  }

  /**
   * Moves a file out of the synced set, keeping its bytes as
   * `<path>.<time>.corrupt`. Not a local edit: it triggers no sync. Only for a
   * file `base` no longer holds (for example after an `adoptServer` cycle
   * found no server copy), or the next cycle would push a delete for it.
   * Returns the backup path.
   */
  async setAside(yol: string): Promise<string> {
    const norm = normalizePath(yol);
    return this.enqueue(norm, async () => {
      const map = await this.ensureLoaded();
      if (!map.has(norm)) throw new Error(`Dosya yok: ${norm}`);
      const backup = `${norm}.${this.now()}.corrupt`;
      await this.backend.setAside(norm, backup);
      map.delete(norm);
      this.emit({ yol: norm, tur: "silindi" });
      return backup;
    });
  }

  async sil(yol: string): Promise<{ ok: boolean }> {
    const norm = normalizePath(yol);
    return this.enqueue(norm, async () => {
      const map = await this.ensureLoaded();
      const existed = map.has(norm);
      await this.backend.deleteFile(norm);
      map.delete(norm);
      if (existed) {
        this.emit({ yol: norm, tur: "silindi" });
        if (isSyncedPath(norm)) this.onLocalWrite?.(norm);
      }
      return { ok: true };
    });
  }

  private writeInternal(
    yol: string,
    icerik: unknown,
    beklenenMtime: number | null,
    origin: "local" | "sync",
  ): Promise<Yazma> {
    if (icerik === undefined) {
      return Promise.resolve({ ok: false, sebep: "hata", mesaj: "yazılacak içerik yok" });
    }
    let norm: string;
    try {
      norm = normalizePath(yol);
    } catch (e) {
      return Promise.resolve({
        ok: false,
        sebep: "hata",
        mesaj: e instanceof Error ? e.message : String(e),
      });
    }

    return this.enqueue(norm, async () => {
      try {
        const map = await this.ensureLoaded();
        let existing = map.get(norm);
        if (existing && isCorruptEntry(existing)) {
          // Only sync may replace an unreadable file, and only one the user chose
          // to replace with the server's version; its bytes are kept aside first.
          if (origin !== "sync" || beklenenMtime !== null || !this.corruptOverwrite.has(norm)) {
            return {
              ok: false,
              sebep: "hata",
              mesaj: `Bozuk dosya üzerine yazılamadı (${norm}): ${existing.corrupt}`,
            };
          }
          await this.backend.setAside(norm, `${norm}.${this.now()}.corrupt`);
          map.delete(norm);
          existing = undefined;
        }
        const diskMtime = existing?.mtime ?? null;
        if (diskMtime !== beklenenMtime) {
          return {
            ok: false,
            sebep: "cakisma",
            guncel: {
              veri: existing ? cloneJson(existing.content) : null,
              mtime: diskMtime,
              yol: norm,
            },
          };
        }

        const content = toJsonValue(icerik);
        const nextMtime = Math.max(this.now(), (diskMtime ?? 0) + 1);
        const record: StoredFile = { content, mtime: nextMtime };
        await this.backend.saveFile(norm, record);
        map.set(norm, record);

        this.emit({ yol: norm, tur: existing ? "degisti" : "eklendi" });
        if (origin === "local" && isSyncedPath(norm)) {
          this.onLocalWrite?.(norm);
        }
        return { ok: true, mtime: nextMtime };
      } catch (e) {
        return {
          ok: false,
          sebep: "hata",
          mesaj: e instanceof Error ? e.message : String(e),
        };
      }
    });
  }

  /* --- Task A FileStore surface (for SyncClient unchanged) ----------------- */

  asFileStore(): FileStore {
    return {
      exists: () => this.backend.exists(),

      list: async (): Promise<string[]> => {
        if (!(await this.backend.exists())) {
          const err = new Error("Data folder does not exist") as Error & { code?: string };
          err.code = "ENOENT";
          throw err;
        }
        const map = await this.ensureLoaded();
        return [...map.keys()].filter(isSyncedPath).sort(compareCodeUnits);
      },

      read: async (path: string): Promise<FileReadResult | null> => {
        const norm = normalizePath(path);
        const map = await this.ensureLoaded();
        const entry = map.get(norm);
        if (!entry) return null;
        if (isCorruptEntry(entry)) {
          throw new Error(`Unreadable file (${norm}): ${entry.corrupt}`);
        }
        return { content: cloneJson(entry.content), version: String(entry.mtime) };
      },

      write: async (
        path: string,
        content: JsonValue,
        expectedVersion: string | null,
      ): Promise<FileWriteResult> => {
        const expectedMtime = expectedVersion === null ? null : Number(expectedVersion);
        const res = await this.writeInternal(path, content, expectedMtime, "sync");
        if (res.ok) return { ok: true, version: String(res.mtime) };
        if (res.sebep === "cakisma") return { ok: false, conflict: true };
        return { ok: false, conflict: false, error: res.mesaj };
      },

      delete: async (path: string, expectedVersion: string): Promise<FileDeleteResult> => {
        const norm = normalizePath(path);
        return this.enqueue(norm, async () => {
          const map = await this.ensureLoaded();
          const existing = map.get(norm);
          if (!existing) return { ok: true };
          if (String(existing.mtime) !== expectedVersion) {
            return { ok: false, conflict: true };
          }
          try {
            await this.backend.deleteFile(norm);
            map.delete(norm);
            this.emit({ yol: norm, tur: "silindi" });
            return { ok: true };
          } catch (e) {
            return {
              ok: false,
              conflict: false,
              error: e instanceof Error ? e.message : String(e),
            };
          }
        });
      },
    };
  }
}
