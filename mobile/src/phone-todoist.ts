// Explicit .ts extensions: this file also runs under plain Node (araclar/mobile-bridge-test.mts).
import type { ArgosApi, TodoistDurum, TodoistSyncStatus } from "../../src/ortak/tipler.ts";
import { bugunIso } from "../../src/ortak/plan.ts";
import type * as q from "../../src/ortak/todoist-outbox.ts";
import { deleteItem, deleteProject } from "../../src/ortak/todoist-outbox.ts";
import { createTodoistHandler, type TodoistCore, type TodoistHandler } from "../../src/ortak/todoist-handler.ts";
import {
  deleteFromArgosWithStore,
  flushAndSyncWithStore,
  type TodoistDataStore,
} from "../../src/ortak/todoist-sync-core.ts";
import * as cekirdek from "../../src/main/todoist-cekirdek.ts";
import { SECRET_KEYS, type SecureStore } from "./phone-sync.ts";
import type { VirtualFolder } from "./virtual-store.ts";

/**
 * Phone Todoist controller implementing `ArgosApi["todoist"]` + change events.
 *
 * The calls themselves are the desktop's (`src/ortak/todoist-handler.ts`);
 * this class adds the phone's token, scheduling and status, and stores the
 * private mirror and outbox in `VirtualFolder` under `sync/` (which Task A's
 * sync core never syncs).
 */

export interface PhoneTodoistDeps {
  folder: VirtualFolder;
  secrets: SecureStore;
  newId: () => string;
  now?: () => Date;
  /** The Todoist client; tests pass a stub. */
  core?: TodoistCore & Pick<typeof cekirdek, "syncChanges" | "isGone" | "sendCommands">;
}

const POLL_MS = 60_000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Converts a native HTTP plugin response into a Fetch `Response`.
 * Passes `null` as the body for 204/205/304 (e.g. Todoist close/reopen/delete)
 * because `new Response(text, { status: 204 })` throws `TypeError` per the Fetch spec.
 */
export function buildNativeFetchResponse(status: number, data: unknown): Response {
  if (NULL_BODY_STATUSES.has(status)) {
    return new Response(null, { status });
  }
  const text = typeof data === "string" ? data : JSON.stringify(data ?? "");
  return new Response(text, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * Maps a `CapacitorHttp` failure to what `fetch` would throw, so the shared
 * layer can tell "never reached Todoist" (a `TypeError`, see
 * `isNetworkFailure`) from everything else. A request that could not connect
 * (no network, DNS, refused, connect timeout) never reached Todoist; a read
 * timeout may have, so it is not reported as offline.
 */
export function nativeHttpError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /connect timed out|failed to connect|unable to resolve host|no address associated|network is unreachable|connection refused|software caused connection abort|ENETUNREACH|ECONNREFUSED|ENOTFOUND|UnknownHost|ConnectException|NoRouteToHost|not connected to the internet/i.test(
      msg,
    )
  ) {
    return new TypeError(`Network request failed: ${msg}`);
  }
  if (/timed out|timeout/i.test(msg)) {
    return new Error(`Todoist zaman aşımı: ${msg}`);
  }
  return err instanceof Error ? err : new Error(msg);
}

export class PhoneTodoistController {
  private readonly dataStore: TodoistDataStore;
  private readonly secrets: SecureStore;
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly core: NonNullable<PhoneTodoistDeps["core"]>;
  private readonly handler: TodoistHandler;

  private readonly changeListeners = new Set<() => void>();
  private readonly statusListeners = new Set<(s: TodoistSyncStatus) => void>();

  private queue: Promise<unknown> = Promise.resolve();
  private waitingSync: Promise<boolean> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private status: TodoistSyncStatus = { online: true, lastSyncAt: null, error: null };

  constructor(deps: PhoneTodoistDeps) {
    this.dataStore = {
      oku: <T = unknown>(yol: string) => deps.folder.oku<T>(yol),
      yaz: (yol: string, icerik: unknown, mtime: number | null) => deps.folder.yaz(yol, icerik, mtime),
    };
    this.secrets = deps.secrets;
    this.newId = deps.newId;
    this.now = deps.now ?? (() => new Date());
    this.core = deps.core ?? cekirdek;
    this.handler = createTodoistHandler({
      store: this.dataStore,
      token: () => this.getToken(),
      core: this.core,
      clock: () => this.clock(),
      today: () => bugunIso(this.now()),
      queued: () => void this.syncNow({ notify: false }),
      afterDirectWrite: () => void this.syncNow({ notify: false }),
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private clock(): q.Clock {
    const d = this.now();
    return { uuid: this.newId, now: d.toISOString(), today: bugunIso(d) };
  }

  private async getToken(): Promise<string | null> {
    const raw = await this.secrets.get(SECRET_KEYS.todoistToken);
    return raw?.trim() || null;
  }

  private notifyChanged(): void {
    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private setStatus(next: TodoistSyncStatus): void {
    const wasOnline = this.status.online;
    this.status = next;
    for (const fn of this.statusListeners) {
      try {
        fn(next);
      } catch {
        // Ignore subscriber errors.
      }
    }
    if (!wasOnline && next.online) this.notifyChanged();
  }

  start(): void {
    if (this.timer) return;
    void this.syncNow();
    this.timer = setInterval(() => void this.syncNow(), POLL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  onChanged(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => {
      this.changeListeners.delete(fn);
    };
  }

  async syncNow(opts: { notify?: boolean } = {}): Promise<boolean> {
    const token = await this.getToken();
    if (!token) return false;
    if (this.waitingSync) return this.waitingSync;
    const run = this.serial(async () => {
      this.waitingSync = null;
      try {
        const api = {
          sync: (syncToken: string) => this.core.syncChanges(token, syncToken),
          isGone: (kind: "tasks" | "projects", id: string) => this.core.isGone(token, kind, id),
          send: (commands: Record<string, unknown>[]) => this.core.sendCommands(token, commands),
        };
        const { sync, rejected, named } = await flushAndSyncWithStore(
          this.dataStore,
          api,
          this.now().toISOString(),
        );
        this.setStatus({ online: true, lastSyncAt: this.now().toISOString(), error: null });
        if ((sync.changed && opts.notify !== false) || rejected.length > 0 || named > 0) {
          this.notifyChanged();
        }
        return sync.changed;
      } catch (e) {
        this.setStatus({
          online: false,
          lastSyncAt: this.status.lastSyncAt,
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      }
    });
    this.waitingSync = run;
    return run;
  }

  asApi(): ArgosApi["todoist"] {
    const h = this.handler;
    return {
      durum: async (): Promise<TodoistDurum> => ({
        anahtarVar: (await this.getToken()) !== null,
        gizliYolu: "Ayarlar → Todoist anahtarı",
      }),
      projeler: h.projeler,
      gorevler: h.gorevler,
      bugunVeGecikmis: h.bugunVeGecikmis,
      tarihAraligi: h.tarihAraligi,
      onemliler: h.onemliler,
      onemliYap: h.onemliYap,
      allTasks: h.allTasks,
      recurringTasks: h.recurringTasks,
      updateTask: h.updateTask,
      // In the queue like a sync, since both write the copy (as todoist-sync.ts on the desktop).
      deleteTask: async (id: string): Promise<void> => {
        await this.serial(() => deleteFromArgosWithStore(this.dataStore, "item", id, deleteItem(id, this.clock())));
        void this.syncNow({ notify: false });
      },
      deleteProject: async (id: string): Promise<void> => {
        await this.serial(() =>
          deleteFromArgosWithStore(this.dataStore, "project", id, deleteProject(id, this.clock())),
        );
        void this.syncNow({ notify: false });
      },
      sync: () => this.syncNow(),
      syncStatus: async () => this.status,
      onSyncStatus: (fn: (s: TodoistSyncStatus) => void) => {
        this.statusListeners.add(fn);
        return () => {
          this.statusListeners.delete(fn);
        };
      },
      moveTask: h.moveTask,
      setProjectFavorite: h.setProjectFavorite,
      updateProject: h.updateProject,
      ekle: h.ekle,
      kapat: h.kapat,
      ac: h.ac,
      tarihVer: h.tarihVer,
      hizliEkle: h.hizliEkle,
    };
  }
}
