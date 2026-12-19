// Explicit .ts extensions: this file also runs under plain Node (araclar/mobile-bridge-test.mts).
import type {
  ArgosApi,
  TodoistDurum,
  TodoistGorev,
  TodoistProje,
  TodoistProjectPatch,
  TodoistSyncStatus,
  TodoistTaskPatch,
} from "../../src/ortak/tipler.ts";
import { bugunIso } from "../../src/ortak/plan.ts";
import { findProjectTag, parseTodoistQuickAdd } from "../../src/ortak/quick-add.ts";
import { TODOIST_COLORS, todoistColor } from "../../src/ortak/task.ts";
import type { MirrorFile, MirrorItem } from "../../src/ortak/todoist-mirror.ts";
import * as q from "../../src/ortak/todoist-outbox.ts";
import * as store from "../../src/ortak/todoist-store.ts";
import {
  cancelQueuedCloseWithStore,
  deleteFromArgosWithStore,
  enqueueWithStore,
  flushAndSyncWithStore,
  readOutboxWithStore,
  readViewWithStore,
  type TodoistDataStore,
} from "../../src/ortak/todoist-sync-core.ts";
import * as cekirdek from "../../src/main/todoist-cekirdek.ts";
import { TodoistHata, type YeniGorev } from "../../src/main/todoist-cekirdek.ts";
import { SECRET_KEYS, type SecureStore } from "./phone-sync.ts";
import type { VirtualFolder } from "./virtual-store.ts";

/**
 * Phone Todoist controller implementing `ArgosApi["todoist"]` + change events.
 *
 * Uses the exact same Electron-free Todoist cores as the desktop
 * (`src/ortak/todoist-*`, `src/ortak/todoist-sync-core.ts`,
 * `src/main/todoist-cekirdek.ts`), storing its private mirror and outbox in
 * `VirtualFolder` under `sync/` (which Task A's sync core never syncs).
 */

export interface PhoneTodoistDeps {
  folder: VirtualFolder;
  secrets: SecureStore;
  newId: () => string;
  now?: () => Date;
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

export class PhoneTodoistController {
  private readonly dataStore: TodoistDataStore;
  private readonly secrets: SecureStore;
  private readonly newId: () => string;
  private readonly now: () => Date;

  private readonly changeListeners = new Set<() => void>();
  private readonly statusListeners = new Set<(s: TodoistSyncStatus) => void>();
  private readonly recentlyClosed = new Map<string, MirrorItem>();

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

  private async requireToken(): Promise<string> {
    const t = await this.getToken();
    if (!t) throw new TodoistHata("Todoist anahtarı yok");
    return t;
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
          sync: (syncToken: string) => cekirdek.syncChanges(token, syncToken),
          isGone: (kind: "tasks" | "projects", id: string) => cekirdek.isGone(token, kind, id),
          send: (commands: Record<string, unknown>[]) => cekirdek.sendCommands(token, commands),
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

  private async fromStore<T>(query: (m: MirrorFile) => T, live: (token: string) => Promise<T>): Promise<T> {
    const m = await readViewWithStore(this.dataStore);
    if (store.storeReady(m)) return query(m);
    return live(await this.requireToken());
  }

  private async queuedItem<T extends TodoistGorev | null>(
    id: string,
    build: (item: MirrorItem, c: q.Clock) => q.OutboxCommand,
    live: (token: string) => Promise<T>,
  ): Promise<TodoistGorev | T> {
    const [view, { outbox }] = await Promise.all([
      readViewWithStore(this.dataStore),
      readOutboxWithStore(this.dataStore),
    ]);
    const realId = outbox.tempIds[id] ?? id;
    const item = view.items[realId];
    if (!store.storeReady(view) || !item) {
      if (q.isTempId(realId)) throw new TodoistHata("Görev bulunamadı");
      return live(await this.requireToken());
    }
    await enqueueWithStore(this.dataStore, build(item, this.clock()));
    void this.syncNow({ notify: false });
    const after = (await readViewWithStore(this.dataStore)).items[item.id];
    return store.taskFromStore(after ?? item);
  }

  private async queuedProject(
    id: string,
    build: (c: q.Clock) => q.OutboxCommand,
    live: (token: string) => Promise<TodoistProje>,
  ): Promise<TodoistProje> {
    const view = await readViewWithStore(this.dataStore);
    const project = view.projects[id];
    if (!store.storeReady(view) || !project) return live(await this.requireToken());
    await enqueueWithStore(this.dataStore, build(this.clock()));
    void this.syncNow({ notify: false });
    return store.projectFromStore((await readViewWithStore(this.dataStore)).projects[id] ?? project);
  }

  private async quickAddOffline(metin: string): Promise<TodoistGorev> {
    const view = await readViewWithStore(this.dataStore);
    if (!store.storeReady(view)) throw new TodoistHata("Todoist'e ulaşılamıyor");
    const projects = Object.values(view.projects);
    const line = parseTodoistQuickAdd(metin, projects, bugunIso(this.now()));
    if (!line.content) throw new TodoistHata("Görev adı boş");
    const projectId = line.projectId ?? projects.find((p) => p.inbox)?.id;
    if (!projectId) throw new TodoistHata("Inbox projesi bulunamadı");
    const c = q.addItem(
      {
        content: line.content,
        projectId,
        labels: line.labels,
        priority: line.priority ?? undefined,
        dueText: line.dueText,
      },
      this.clock(),
    );
    await enqueueWithStore(this.dataStore, c);
    void this.syncNow({ notify: false });
    return store.taskFromStore((c.effect as { item: MirrorItem }).item);
  }

  asApi(): ArgosApi["todoist"] {
    return {
      durum: async (): Promise<TodoistDurum> => ({
        anahtarVar: (await this.getToken()) !== null,
        gizliYolu: "Ayarlar → Todoist anahtarı",
      }),
      projeler: () => this.fromStore(store.storeProjects, (t) => cekirdek.projeler(t)),
      gorevler: async (projeId: string) => cekirdek.gorevler(await this.requireToken(), projeId),
      bugunVeGecikmis: () =>
        this.fromStore((m) => store.storeTodayAndOverdue(m, bugunIso(this.now())), (t) => cekirdek.bugunVeGecikmis(t)),
      tarihAraligi: (bas: string, son: string) =>
        this.fromStore((m) => store.storeRange(m, bas, son), (t) => cekirdek.tarihAraligi(t, bas, son)),
      onemliler: () => this.fromStore(store.storeImportant, (t) => cekirdek.onemliler(t)),
      onemliYap: (id: string, onemli: boolean) =>
        this.queuedItem(id, (item, c) => q.setImportant(item, onemli, c), (t) => cekirdek.onemliYap(t, id, onemli)),
      allTasks: () => this.fromStore(store.storeTasks, (t) => cekirdek.allTasks(t)),
      recurringTasks: () => this.fromStore(store.storeRecurring, (t) => cekirdek.recurringTasks(t)),
      updateTask: (id: string, patch: TodoistTaskPatch) =>
        this.queuedItem(
          id,
          (item, c) =>
            q.updateItem(
              item.id,
              {
                ...(patch.title !== undefined ? { content: patch.title } : {}),
                ...(patch.description !== undefined ? { description: patch.description } : {}),
                ...(patch.priority !== undefined ? { priority: 5 - patch.priority } : {}),
              },
              c,
            ),
          (t) => cekirdek.updateTask(t, id, patch),
        ),
      deleteTask: async (id: string): Promise<void> => {
        await this.serial(() =>
          deleteFromArgosWithStore(this.dataStore, "item", id, q.deleteItem(id, this.clock())),
        );
        void this.syncNow({ notify: false });
      },
      deleteProject: async (id: string): Promise<void> => {
        await this.serial(() =>
          deleteFromArgosWithStore(this.dataStore, "project", id, q.deleteProject(id, this.clock())),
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
      moveTask: async (id: string, projectId: string): Promise<void> => {
        await this.queuedItem(id, (item, c) => q.moveItem(item.id, projectId, c), async (t) => {
          await cekirdek.moveTask(t, id, projectId);
          return null;
        });
      },
      setProjectFavorite: (id: string, favorite: boolean) =>
        this.queuedProject(
          id,
          (c) => q.updateProject(id, { favorite }, c),
          (t) => cekirdek.setProjectFavorite(t, id, favorite),
        ),
      updateProject: (id: string, patch: TodoistProjectPatch) => {
        if (patch.name !== undefined && !patch.name.trim()) {
          return Promise.reject(new Error("Proje adı boş olamaz."));
        }
        if (patch.color !== undefined && !(patch.color in TODOIST_COLORS)) {
          return Promise.reject(new Error(`Bilinmeyen Todoist rengi: ${patch.color}`));
        }
        return this.queuedProject(
          id,
          (c) => q.updateProject(id, { ...patch, ...(patch.color ? { colorHex: todoistColor(patch.color) } : {}) }, c),
          (t) => cekirdek.updateProject(t, id, patch),
        );
      },
      ekle: async (g: YeniGorev): Promise<TodoistGorev> => {
        const view = await readViewWithStore(this.dataStore);
        if (!store.storeReady(view) || !q.queueable(g.projeId) || !view.projects[g.projeId]) {
          return cekirdek.ekle(await this.requireToken(), g);
        }
        const c = q.addItem(
          {
            content: g.icerik,
            projectId: g.projeId,
            description: g.description?.trim() || undefined,
            priority: g.oncelik,
            labels: g.labels,
            dueText: g.tarihMetni?.trim() || null,
          },
          this.clock(),
        );
        await enqueueWithStore(this.dataStore, c);
        void this.syncNow({ notify: false });
        return store.taskFromStore((c.effect as { item: MirrorItem }).item);
      },
      kapat: async (id: string): Promise<void> => {
        await this.queuedItem(
          id,
          (item, c) => {
            this.recentlyClosed.set(item.id, item);
            return q.closeItem(item, c);
          },
          async (t) => {
            await cekirdek.kapat(t, id);
            return null;
          },
        );
      },
      ac: async (id: string): Promise<void> => {
        const { outbox } = await readOutboxWithStore(this.dataStore);
        const realId = outbox.tempIds[id] ?? id;
        if (
          (await cancelQueuedCloseWithStore(this.dataStore, realId)) ||
          (realId !== id && (await cancelQueuedCloseWithStore(this.dataStore, id)))
        ) {
          void this.syncNow({ notify: false });
          return;
        }
        const snapshot = this.recentlyClosed.get(realId) ?? this.recentlyClosed.get(id);
        if (!snapshot) {
          if (q.isTempId(realId)) throw new TodoistHata("Görev geri alınamadı: Todoist'e henüz ulaşmamıştı");
          return cekirdek.ac(await this.requireToken(), realId);
        }
        await enqueueWithStore(this.dataStore, q.reopenItem(snapshot, this.clock()));
        void this.syncNow({ notify: false });
      },
      tarihVer: (id: string, tarihMetni: string | null) =>
        this.queuedItem(
          id,
          (item, c) => q.setItemDue(item.id, tarihMetni?.trim() || null, item, c),
          (t) => cekirdek.tarihVer(t, id, tarihMetni),
        ),
      hizliEkle: async (metin: string): Promise<TodoistGorev> => {
        const view = await readViewWithStore(this.dataStore);
        const tag = findProjectTag(metin, Object.values(view.projects));
        try {
          const token = await this.requireToken();
          const gorev = await cekirdek.hizliEkle(token, tag ? tag.rest : metin);
          if (!tag || gorev.projeId === tag.projectId) {
            void this.syncNow({ notify: false });
            return gorev;
          }
          await cekirdek.moveTask(token, gorev.id, tag.projectId);
          void this.syncNow({ notify: false });
          return { ...gorev, projeId: tag.projectId };
        } catch (e) {
          if (!(e instanceof TypeError)) throw e;
          return this.quickAddOffline(metin);
        }
      },
    };
  }
}
