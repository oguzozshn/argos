// Explicit .ts extensions: this file also runs under plain Node (araclar/sync-client-test.mts).
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { JsonValue } from "../ortak/sync-protocol.ts";
import { isSyncedPath } from "../ortak/sync-mapping.ts";
import type {
  FileDeleteResult,
  FileReadResult,
  FileStore,
  FileWriteResult,
  StateStore,
  SyncState,
} from "../ortak/sync-client.ts";
import { jsonCoz, oku, silKosullu, yaz, yenidenAdlandir } from "./veri-cekirdek.ts";

/**
 * Node/desktop implementations of `FileStore` (over `veri-cekirdek.ts`) and
 * `StateStore` (atomic JSON file). Electron-free so tests run them directly on
 * plain Node with temporary folders.
 */

export interface NodeFileStoreHooks {
  /** Called right after a file is written (new mtime) or deleted (null). */
  onWrite?: (path: string, mtime: number | null) => void;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function walkSyncedJson(rootDir: string, currentDir: string, relPrefix: string, out: string[]): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    // Skip dot-files and dot-folders (`.git`, `.DS_Store`, etc.).
    if (entry.name.startsWith(".")) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      // Skip the top-level `sync/` folder (Todoist mirror and outbox).
      if (!relPrefix && entry.name === "sync") continue;
      await walkSyncedJson(rootDir, join(currentDir, entry.name), rel, out);
    } else if (entry.isFile() && isSyncedPath(rel)) {
      out.push(rel);
    }
  }
}

/**
 * `FileStore` backed by Argos's data folder through `veri-cekirdek.ts`
 * (atomic writes, `.bak` backups, mtime conflict checks).
 *
 * Accepts either a fixed root path or a getter (desktop passes `dataDir` so it
 * follows runtime folder resolution).
 */
export function createNodeFileStore(
  root: string | (() => string),
  hooks?: NodeFileStoreHooks,
): FileStore {
  const getRoot = typeof root === "function" ? root : () => root;

  return {
    async exists(): Promise<boolean> {
      try {
        return (await stat(getRoot())).isDirectory();
      } catch {
        return false;
      }
    },

    async list(): Promise<string[]> {
      const rootDir = getRoot();
      const files: string[] = [];
      // Do not swallow ENOENT on rootDir: a missing data folder must abort the
      // cycle instead of looking like every file was deleted.
      await walkSyncedJson(rootDir, rootDir, "", files);
      return files.sort(compareCodeUnits);
    },

    async read(path: string): Promise<FileReadResult | null> {
      const o = await oku<JsonValue>(getRoot(), path);
      // `mtime === null` distinguishes ENOENT from a file whose JSON content is `null`.
      if (o.mtime === null) return null;
      return { content: o.veri as JsonValue, version: String(o.mtime) };
    },

    async write(path: string, content: JsonValue, expectedVersion: string | null): Promise<FileWriteResult> {
      const expectedMtime = expectedVersion === null ? null : Number(expectedVersion);
      const res = await yaz(getRoot(), path, content, expectedMtime);
      if (res.ok) {
        hooks?.onWrite?.(path, res.mtime);
        return { ok: true, version: String(res.mtime) };
      }
      if (res.sebep === "cakisma") {
        return { ok: false, conflict: true };
      }
      return { ok: false, conflict: false, error: res.mesaj };
    },

    async delete(path: string, expectedVersion: string): Promise<FileDeleteResult> {
      try {
        // The mtime check runs inside `veri-cekirdek`'s per-file write queue so
        // Argos's own writers cannot race with it. An external process (e.g.
        // app.py) could still write in the tiny window between stat and rm,
        // which `sil` mitigates by always saving a `.bak` copy first.
        const res = await silKosullu(getRoot(), path, Number(expectedVersion));
        if (!res.ok) return { ok: false, conflict: true };
        hooks?.onWrite?.(path, null);
        return { ok: true };
      } catch (e) {
        return { ok: false, conflict: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

let stateTmpSeq = 0;

/**
 * Atomic JSON file `StateStore` (e.g. `sync-state.json` in Electron `userData`).
 * Writes to a sibling `.tmp` file and renames with Windows lock retries.
 */
export function createJsonStateStore(statePath: string): StateStore {
  return {
    async load(): Promise<SyncState | null> {
      let text: string;
      try {
        text = await readFile(statePath, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
      const parsed = jsonCoz<SyncState>(text);
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
        throw new Error(`Invalid sync state file: ${statePath}`);
      }
      return parsed;
    },

    async save(state: SyncState): Promise<void> {
      await mkdir(dirname(statePath), { recursive: true });
      const tmp = `${statePath}.${process.pid}-${++stateTmpSeq}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(state) + "\n", "utf8");
        await yenidenAdlandir(tmp, statePath);
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw e;
      }
    },
  };
}
