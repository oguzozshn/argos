import { Capacitor, CapacitorHttp, registerPlugin } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { LocalNotifications } from "@capacitor/local-notifications";
import { Share } from "@capacitor/share";
import { StatusBar, Style } from "@capacitor/status-bar";
import type { FetchInit, FetchLike, FetchResponse, StateStore, SyncState } from "../../src/ortak/sync-client";
import { BASLIK_RENKLERI } from "../../src/ortak/tipler";
import type { SecureStore } from "./phone-sync";
import { buildNativeFetchResponse, nativeHttpError } from "./phone-todoist";
import {
  createAtomicFileBackend,
  type FileBackend,
  type StoredEntry,
} from "./virtual-store";

/**
 * Native Capacitor implementations for Android storage, Keystore-backed
 * secrets, native HTTP (bypassing Todoist CORS), local notifications, and
 * status bar theming.
 */

/* --- Android Keystore secure storage --------------------------------------- */

interface ArgosSecureStoragePlugin {
  get(opts: { key: string }): Promise<{ value: string | null }>;
  set(opts: { key: string; value: string }): Promise<void>;
  remove(opts: { key: string }): Promise<void>;
  authenticate(opts: { title?: string; subtitle?: string }): Promise<{ verified: boolean; noLock?: boolean }>;
}

const ArgosSecureStorage = registerPlugin<ArgosSecureStoragePlugin>("ArgosSecureStorage");

/**
 * Stores tokens in Android Keystore-encrypted private storage on native Android.
 * When previewed in a desktop browser (`!Capacitor.isNativePlatform()`), falls
 * back to in-memory/session storage (never plain persistent Preferences on Android).
 */
export function createSecureStore(): SecureStore {
  if (Capacitor.isNativePlatform()) {
    return {
      async get(key: string): Promise<string | null> {
        const res = await ArgosSecureStorage.get({ key });
        return res.value ?? null;
      },
      async set(key: string, value: string): Promise<void> {
        await ArgosSecureStorage.set({ key, value });
      },
      async remove(key: string): Promise<void> {
        await ArgosSecureStorage.remove({ key });
      },
    };
  }

  // Non-native browser preview fallback (never runs on Android APK).
  const mem = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      try {
        return window.sessionStorage.getItem(key) ?? mem.get(key) ?? null;
      } catch {
        return mem.get(key) ?? null;
      }
    },
    async set(key: string, value: string): Promise<void> {
      mem.set(key, value);
      try {
        window.sessionStorage.setItem(key, value);
      } catch {
        // Ignore storage restrictions.
      }
    },
    async remove(key: string): Promise<void> {
      mem.delete(key);
      try {
        window.sessionStorage.removeItem(key);
      } catch {
        // Ignore storage restrictions.
      }
    },
  };
}

/* --- Capacitor Filesystem virtual data folder ------------------------------ */

const DATA_ROOT = "data";
const STATE_FILE = "sync-state.json";
const STATE_TMP = "sync-state.json.tmp";

/**
 * Durable atomic `FileBackend` backed by Capacitor `Filesystem` under `Directory.Data/data`.
 * Files survive restarts and app updates and are not subject to WebView cache eviction.
 * Writes go through `<path>.tmp` + `Filesystem.rename`. On hydration an orphaned `x.json.tmp`
 * whose target is missing is promoted to `x.json` (or kept as corrupt if it does not parse),
 * and a `.tmp` is deleted only when its target exists. Unreadable `.json` files stay in the
 * map as corrupt entries so sync skips them instead of pushing deletes across devices.
 */
export function createCapacitorFileBackend(): FileBackend {
  if (!Capacitor.isNativePlatform()) {
    // Browser preview fallback using localStorage snapshot.
    const KEY = "argos.mobile.preview.files";
    const loadMap = (): Map<string, StoredEntry> => {
      try {
        const raw = window.localStorage.getItem(KEY);
        if (!raw) return new Map();
        const obj = JSON.parse(raw) as Record<string, StoredEntry>;
        return new Map(Object.entries(obj));
      } catch {
        return new Map();
      }
    };
    const saveMap = (map: Map<string, StoredEntry>) => {
      try {
        window.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(map)));
      } catch {
        // Ignore quota errors in browser preview.
      }
    };
    return {
      exists: async () => true,
      loadAll: async () => loadMap(),
      saveFile: async (path, file) => {
        const m = loadMap();
        m.set(path, file);
        saveMap(m);
      },
      deleteFile: async (path) => {
        const m = loadMap();
        m.delete(path);
        saveMap(m);
      },
      setAside: async (path, backupPath) => {
        const m = loadMap();
        const entry = m.get(path);
        if (!entry) throw new Error(`ENOENT: ${path}`);
        m.delete(path);
        saveMap(m);
        try {
          window.localStorage.setItem(`${KEY}:${backupPath}`, JSON.stringify(entry));
        } catch {
          // Ignore quota errors in browser preview.
        }
      },
    };
  }

  let ensured = false;
  const ensureDir = async (): Promise<void> => {
    if (ensured) return;
    try {
      await Filesystem.mkdir({ path: DATA_ROOT, directory: Directory.Data, recursive: true });
    } catch {
      // Already exists.
    }
    ensured = true;
  };

  return createAtomicFileBackend({
    async existsDir(): Promise<boolean> {
      await ensureDir();
      try {
        const info = await Filesystem.stat({ path: DATA_ROOT, directory: Directory.Data });
        return info.type === "directory";
      } catch {
        return false;
      }
    },

    ensureDir,

    async readdir(relDir: string) {
      const dirPath = relDir ? `${DATA_ROOT}/${relDir}` : DATA_ROOT;
      const listing = await Filesystem.readdir({ path: dirPath, directory: Directory.Data });
      return listing.files.map((entry) => ({
        name: entry.name,
        type: entry.type === "directory" ? ("directory" as const) : ("file" as const),
        mtime: typeof entry.mtime === "number" ? entry.mtime : undefined,
      }));
    },

    async readText(relPath: string): Promise<string> {
      const read = await Filesystem.readFile({
        path: `${DATA_ROOT}/${relPath}`,
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      });
      return typeof read.data === "string" ? read.data : await read.data.text();
    },

    async writeText(relPath: string, text: string): Promise<void> {
      await Filesystem.writeFile({
        path: `${DATA_ROOT}/${relPath}`,
        directory: Directory.Data,
        data: text,
        encoding: Encoding.UTF8,
        recursive: true,
      });
    },

    async rename(fromRelPath: string, toRelPath: string): Promise<void> {
      await Filesystem.rename({
        from: `${DATA_ROOT}/${fromRelPath}`,
        to: `${DATA_ROOT}/${toRelPath}`,
        directory: Directory.Data,
      });
    },

    async deleteFile(relPath: string): Promise<void> {
      await Filesystem.deleteFile({ path: `${DATA_ROOT}/${relPath}`, directory: Directory.Data });
    },
  });
}

/**
 * Atomic `StateStore` persisted at `Directory.Data/sync-state.json` (outside `data/`).
 */
export function createCapacitorStateStore(): StateStore {
  if (!Capacitor.isNativePlatform()) {
    const KEY = "argos.mobile.preview.sync-state";
    return {
      async load(): Promise<SyncState | null> {
        try {
          const raw = window.localStorage.getItem(KEY);
          return raw ? (JSON.parse(raw) as SyncState) : null;
        } catch {
          return null;
        }
      },
      async save(state: SyncState): Promise<void> {
        try {
          window.localStorage.setItem(KEY, JSON.stringify(state));
        } catch {
          // Ignore quota errors in browser preview.
        }
      },
    };
  }

  return {
    async load(): Promise<SyncState | null> {
      try {
        const res = await Filesystem.readFile({
          path: STATE_FILE,
          directory: Directory.Data,
          encoding: Encoding.UTF8,
        });
        const text = typeof res.data === "string" ? res.data : await res.data.text();
        const parsed = JSON.parse(text) as SyncState;
        if (!parsed || parsed.version !== 1) return null;
        return parsed;
      } catch {
        return null;
      }
    },

    async save(state: SyncState): Promise<void> {
      await Filesystem.writeFile({
        path: STATE_TMP,
        directory: Directory.Data,
        data: JSON.stringify(state) + "\n",
        encoding: Encoding.UTF8,
      });
      await Filesystem.rename({
        from: STATE_TMP,
        to: STATE_FILE,
        directory: Directory.Data,
      });
    },
  };
}

/* --- Native HTTP (bypasses CORS for Todoist and sync server on Android) ---- */

function headersToRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v;
    });
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k] = v;
  } else {
    Object.assign(out, headers);
  }
  return out;
}

/**
 * `FetchLike` using Capacitor's native HTTP stack on Android (bypasses CORS
 * completely) and standard `fetch` in browser previews.
 */
export const nativeFetchLike: FetchLike = async (
  input: string,
  init?: FetchInit,
): Promise<FetchResponse> => {
  if (!Capacitor.isNativePlatform()) {
    return globalThis.fetch(input, init);
  }
  const res = await CapacitorHttp.request({
    url: input,
    method: init?.method ?? "GET",
    headers: init?.headers ?? {},
    ...(init?.body !== undefined ? { data: init.body } : {}),
    responseType: "text",
    connectTimeout: 20_000,
    readTimeout: 30_000,
  });
  const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? "");
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    text: async () => text,
  };
};

let todoistFetchInstalled = false;

/**
 * Routes `fetch("https://api.todoist.com/...")` through `CapacitorHttp` on
 * native Android so `src/main/todoist-cekirdek.ts` runs unchanged without
 * hitting WebView CORS restrictions.
 */
export function installNativeTodoistFetch(): void {
  if (todoistFetchInstalled || !Capacitor.isNativePlatform()) return;
  todoistFetchInstalled = true;
  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith("https://api.todoist.com/")) {
      return originalFetch(input, init);
    }

    const headers = headersToRecord(init?.headers);
    let data: string | undefined;
    if (init?.body instanceof URLSearchParams) {
      data = init.body.toString();
    } else if (typeof init?.body === "string") {
      data = init.body;
    }

    let res: Awaited<ReturnType<typeof CapacitorHttp.request>>;
    try {
      res = await CapacitorHttp.request({
        url,
        method: init?.method ?? "GET",
        headers,
        ...(data !== undefined ? { data } : {}),
        responseType: "text",
        connectTimeout: 20_000,
        readTimeout: 30_000,
      });
    } catch (err) {
      // Throw what `fetch` would, so quick add knows whether Todoist was reached.
      throw nativeHttpError(err);
    }
    return buildNativeFetchResponse(res.status, res.data);
  }) as typeof fetch;
}

/* --- Verifying the phone's owner ------------------------------------------- */

/**
 * Fingerprint, face or screen lock before Günlük opens. True when verified or
 * when the phone has no lock to check; the browser preview always passes.
 */
export async function verifyDeviceUser(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return true;
  const res = await ArgosSecureStorage.authenticate({ title: "Günlük", subtitle: "Açmak için kimliğini doğrula" });
  return res.verified === true;
}

/* --- Sharing generated files ---------------------------------------------- */

/**
 * Writes a generated file (a CSV export) to the app cache and opens the
 * Android share sheet with it, so it can go to Drive, mail or Files.
 */
export async function shareGeneratedFile(name: string, content: string, mime: string): Promise<void> {
  const safeName = name.replace(/[\\/:*?"<>|]+/g, "-");
  if (!Capacitor.isNativePlatform()) {
    // Browser preview: download it like the desktop does.
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = safeName;
    a.click();
    URL.revokeObjectURL(url);
    return;
  }
  const written = await Filesystem.writeFile({
    path: `exports/${safeName}`,
    directory: Directory.Cache,
    data: content,
    encoding: Encoding.UTF8,
    recursive: true,
  });
  try {
    await Share.share({ title: safeName, files: [written.uri], dialogTitle: "Dosyayı paylaş" });
  } catch (e) {
    // Closing the share sheet without picking an app is not an error.
    if (!/cancel/i.test(e instanceof Error ? e.message : String(e))) throw e;
  }
}

/* --- Local Notifications & Status Bar -------------------------------------- */

let notifId = 1000;

export async function notifyLocal(title: string, body: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== "granted") {
      const req = await LocalNotifications.requestPermissions();
      if (req.display !== "granted") return;
    }
    await LocalNotifications.schedule({
      notifications: [
        {
          id: ++notifId,
          title,
          body,
          schedule: { at: new Date(Date.now() + 250) },
        },
      ],
    });
  } catch {
    // Notification permission denied or unavailable; never crash the timer.
  }
}

export async function applyStatusBarTheme(tema: "acik" | "koyu"): Promise<void> {
  const color = BASLIK_RENKLERI[tema].color;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", color);
  if (!Capacitor.isNativePlatform()) return;
  try {
    await StatusBar.setBackgroundColor({ color });
    await StatusBar.setStyle({ style: tema === "koyu" ? Style.Dark : Style.Light });
  } catch {
    // Ignore on platforms where StatusBar overlay is unsupported.
  }
}
