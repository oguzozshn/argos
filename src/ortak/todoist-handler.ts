// Explicit .ts extensions: this file also runs under plain Node (araclar/*-test.mts).
import type {
  TodoistGorev,
  TodoistProje,
  TodoistProjectPatch,
  TodoistTaskPatch,
} from "./tipler.ts";
import { findProjectTag, parseTodoistQuickAdd } from "./quick-add.ts";
import { TODOIST_COLORS, todoistColor } from "./task.ts";
import type { MirrorFile, MirrorItem } from "./todoist-mirror.ts";
import * as q from "./todoist-outbox.ts";
import * as store from "./todoist-store.ts";
import {
  cancelQueuedCloseWithStore,
  enqueueWithStore,
  readOutboxWithStore,
  readViewWithStore,
  type TodoistDataStore,
} from "./todoist-sync-core.ts";
import type * as Cekirdek from "../main/todoist-cekirdek.ts";

/**
 * The Todoist calls the screens make, shared by the desktop (`src/main/todoist.ts`)
 * and the phone (`mobile/src/phone-todoist.ts`). Free of Node, Electron and
 * Capacitor: storage, the token, the Todoist client and the clock come in
 * as dependencies.
 *
 * Reads come from Argos's copy once it has been filled; before the first
 * sync they still ask Todoist. Writes are applied to the copy at once and
 * wait in the outbox until Todoist confirms them, so they work offline.
 * Before the copy's first sync, or for a task outside it (the plan project),
 * a write still goes straight to Todoist.
 */

/** The Todoist client calls this layer needs (`src/main/todoist-cekirdek.ts`). */
export type TodoistCore = Pick<
  typeof Cekirdek,
  | "TodoistHata"
  | "projeler"
  | "gorevler"
  | "bugunVeGecikmis"
  | "tarihAraligi"
  | "onemliler"
  | "onemliYap"
  | "allTasks"
  | "recurringTasks"
  | "updateTask"
  | "moveTask"
  | "setProjectFavorite"
  | "updateProject"
  | "ekle"
  | "kapat"
  | "ac"
  | "tarihVer"
  | "hizliEkle"
>;

export type YeniGorev = Cekirdek.YeniGorev;

export interface TodoistHandlerDeps {
  store: TodoistDataStore;
  /** The Todoist token, or null when none is set. */
  token: () => string | null | Promise<string | null>;
  core: TodoistCore;
  /** Ids and times for queued commands. */
  clock: () => q.Clock;
  /** Today as `YYYY-MM-DD`, in local time. */
  today: () => string;
  /** A write was queued: ask for a send (offline it simply stays queued). */
  queued: () => void;
  /** A write went straight to Todoist (quick add online); the phone syncs after it. */
  afterDirectWrite?: () => void;
}

/**
 * Whether a failed call never reached Todoist, so a queued copy cannot make
 * a second task. `fetch` rejects with a `TypeError` for that ("fetch failed"
 * in Node, "Failed to fetch" in Chromium); any other `TypeError` is a bug,
 * and a timeout is not "offline" either: Todoist may have added it.
 */
export function isNetworkFailure(e: unknown): boolean {
  if (!(e instanceof TypeError)) return false;
  return /fetch failed|failed to fetch|networkerror|load failed|network request failed/i.test(e.message);
}

export function createTodoistHandler(deps: TodoistHandlerDeps) {
  const { core } = deps;

  /** Tasks closed from Argos, so an undo after the close was sent can bring them back as they were. */
  const recentlyClosed = new Map<string, MirrorItem>();

  async function jeton(): Promise<string> {
    const t = await deps.token();
    if (!t) throw new core.TodoistHata("Todoist anahtarı yok");
    return t;
  }

  async function fromStore<T>(query: (m: MirrorFile) => T, live: (token: string) => Promise<T>): Promise<T> {
    const m = await readViewWithStore(deps.store);
    return store.storeReady(m) ? query(m) : live(await jeton());
  }

  /** Queues a write to a task in the copy; null from `live` means the direct call returns nothing. */
  async function queuedItem<T extends TodoistGorev | null>(
    id: string,
    build: (item: MirrorItem, c: q.Clock) => q.OutboxCommand,
    live: (token: string) => Promise<T>,
  ): Promise<TodoistGorev | T> {
    const [view, { outbox }] = await Promise.all([readViewWithStore(deps.store), readOutboxWithStore(deps.store)]);
    const realId = outbox.tempIds[id] ?? id;
    const item = view.items[realId];
    if (!store.storeReady(view) || !item) {
      // Never hand Todoist a temp id: it only knows its own.
      if (q.isTempId(realId)) throw new core.TodoistHata("Görev bulunamadı");
      return live(await jeton());
    }
    await enqueueWithStore(deps.store, build(item, deps.clock()));
    deps.queued();
    const after = (await readViewWithStore(deps.store)).items[item.id];
    return store.taskFromStore(after ?? item);
  }

  async function queuedProject(
    id: string,
    build: (c: q.Clock) => q.OutboxCommand,
    live: (token: string) => Promise<TodoistProje>,
  ): Promise<TodoistProje> {
    const view = await readViewWithStore(deps.store);
    const project = view.projects[id];
    if (!store.storeReady(view) || !project) return live(await jeton());
    await enqueueWithStore(deps.store, build(deps.clock()));
    deps.queued();
    return store.projectFromStore((await readViewWithStore(deps.store)).projects[id] ?? project);
  }

  async function quickAddOffline(metin: string): Promise<TodoistGorev> {
    const view = await readViewWithStore(deps.store);
    if (!store.storeReady(view)) throw new core.TodoistHata("Todoist'e ulaşılamıyor");
    const projects = Object.values(view.projects);
    const line = parseTodoistQuickAdd(metin, projects, deps.today());
    if (!line.content) throw new core.TodoistHata("Görev adı boş");
    const projectId = line.projectId ?? projects.find((p) => p.inbox)?.id;
    if (!projectId) throw new core.TodoistHata("Inbox projesi bulunamadı");
    const c = q.addItem(
      { content: line.content, projectId, labels: line.labels, priority: line.priority ?? undefined, dueText: line.dueText },
      deps.clock(),
    );
    await enqueueWithStore(deps.store, c);
    deps.queued();
    return store.taskFromStore((c.effect as { item: MirrorItem }).item);
  }

  return {
    projeler: (): Promise<TodoistProje[]> => fromStore(store.storeProjects, (t) => core.projeler(t)),

    gorevler: async (projeId: string): Promise<TodoistGorev[]> => core.gorevler(await jeton(), projeId),

    bugunVeGecikmis: (): Promise<TodoistGorev[]> =>
      fromStore((m) => store.storeTodayAndOverdue(m, deps.today()), (t) => core.bugunVeGecikmis(t)),

    tarihAraligi: (bas: string, son: string): Promise<TodoistGorev[]> =>
      fromStore((m) => store.storeRange(m, bas, son), (t) => core.tarihAraligi(t, bas, son)),

    onemliler: (): Promise<TodoistGorev[]> => fromStore(store.storeImportant, (t) => core.onemliler(t)),

    onemliYap: (id: string, onemli: boolean): Promise<TodoistGorev> =>
      queuedItem(id, (item, c) => q.setImportant(item, onemli, c), (t) => core.onemliYap(t, id, onemli)),

    allTasks: (): Promise<TodoistGorev[]> => fromStore(store.storeTasks, (t) => core.allTasks(t)),

    recurringTasks: (): Promise<TodoistGorev[]> => fromStore(store.storeRecurring, (t) => core.recurringTasks(t)),

    updateTask: (id: string, patch: TodoistTaskPatch): Promise<TodoistGorev> =>
      queuedItem(
        id,
        (item, c) =>
          q.updateItem(
            item.id,
            {
              ...(patch.title !== undefined ? { content: patch.title } : {}),
              ...(patch.description !== undefined ? { description: patch.description } : {}),
              // Argos's 1 = P1 is Todoist's 4.
              ...(patch.priority !== undefined ? { priority: 5 - patch.priority } : {}),
            },
            c,
          ),
        (t) => core.updateTask(t, id, patch),
      ),

    moveTask: async (id: string, projectId: string): Promise<void> => {
      await queuedItem(id, (item, c) => q.moveItem(item.id, projectId, c), async (t) => {
        await core.moveTask(t, id, projectId);
        return null;
      });
    },

    setProjectFavorite: (id: string, favorite: boolean): Promise<TodoistProje> =>
      queuedProject(id, (c) => q.updateProject(id, { favorite }, c), (t) => core.setProjectFavorite(t, id, favorite)),

    updateProject: (id: string, patch: TodoistProjectPatch): Promise<TodoistProje> => {
      // Same checks as the direct call: refused here, not silently by Todoist later.
      if (patch.name !== undefined && !patch.name.trim()) return Promise.reject(new Error("Proje adı boş olamaz."));
      if (patch.color !== undefined && !(patch.color in TODOIST_COLORS)) {
        return Promise.reject(new Error(`Bilinmeyen Todoist rengi: ${patch.color}`));
      }
      return queuedProject(
        id,
        (c) => q.updateProject(id, { ...patch, ...(patch.color ? { colorHex: todoistColor(patch.color) } : {}) }, c),
        (t) => core.updateProject(t, id, patch),
      );
    },

    ekle: async (g: YeniGorev): Promise<TodoistGorev> => {
      const view = await readViewWithStore(deps.store);
      if (!store.storeReady(view) || !q.queueable(g.projeId) || !view.projects[g.projeId]) {
        return core.ekle(await jeton(), g);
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
        deps.clock(),
      );
      await enqueueWithStore(deps.store, c);
      deps.queued();
      return store.taskFromStore((c.effect as { item: MirrorItem }).item);
    },

    kapat: async (id: string): Promise<void> => {
      await queuedItem(
        id,
        (item, c) => {
          recentlyClosed.set(item.id, item);
          return q.closeItem(item, c);
        },
        async (t) => {
          await core.kapat(t, id);
          return null;
        },
      );
    },

    /**
     * Undo of a close. Still queued: the close is just dropped. Already sent:
     * a reopen is queued with the task as it was before the close.
     */
    ac: async (id: string): Promise<void> => {
      // A screen may still hold the temp id of a task added from it, while the
      // close was recorded under the id Todoist gave it meanwhile (issue #44).
      const { outbox } = await readOutboxWithStore(deps.store);
      const realId = outbox.tempIds[id] ?? id;
      if (
        (await cancelQueuedCloseWithStore(deps.store, realId)) ||
        (realId !== id && (await cancelQueuedCloseWithStore(deps.store, id)))
      ) {
        deps.queued();
        return;
      }
      const snapshot = recentlyClosed.get(realId) ?? recentlyClosed.get(id);
      if (!snapshot) {
        // Todoist only knows its own ids; a temp id would come back as "Invalid argument value".
        if (q.isTempId(realId)) throw new core.TodoistHata("Görev geri alınamadı: Todoist'e henüz ulaşmamıştı");
        return core.ac(await jeton(), realId);
      }
      await enqueueWithStore(deps.store, q.reopenItem(snapshot, deps.clock()));
      deps.queued();
    },

    tarihVer: (id: string, tarihMetni: string | null): Promise<TodoistGorev> =>
      queuedItem(
        id,
        (item, c) => q.setItemDue(item.id, tarihMetni?.trim() || null, item, c),
        (t) => core.tarihVer(t, id, tarihMetni),
      ),

    /**
     * Quick add. Online, Todoist's Quick Add reads the line (it knows more
     * syntax than Argos). When Todoist cannot be reached, Argos reads it
     * itself (project, labels, priority, date) and queues the task like any
     * other add. Only a network failure counts as "cannot be reached" (see
     * `isNetworkFailure`): after a timeout Todoist may have added it, and a
     * queued copy would make two.
     */
    hizliEkle: async (metin: string): Promise<TodoistGorev> => {
      // Todoist's Quick Add only knows "#Project" without spaces, so Argos finds
      // the project itself ("#GitHubPortföyü" → "GitHub Portföyü") and moves the
      // task there after Todoist added it; offline reads the tag the same way.
      const view = await readViewWithStore(deps.store);
      const tag = findProjectTag(metin, Object.values(view.projects));
      const token = await jeton();
      let gorev: TodoistGorev;
      try {
        gorev = await core.hizliEkle(token, tag ? tag.rest : metin);
      } catch (e) {
        if (!isNetworkFailure(e)) throw e;
        return quickAddOffline(metin);
      }
      if (tag && gorev.projeId !== tag.projectId) {
        try {
          await core.moveTask(token, gorev.id, tag.projectId);
          gorev = { ...gorev, projeId: tag.projectId };
        } catch (e) {
          // The task is already in Todoist: never fall back to a queued copy here.
          // Lost connection right after the add leaves it where Todoist put it.
          if (!isNetworkFailure(e)) throw e;
        }
      }
      deps.afterDirectWrite?.();
      return gorev;
    },
  };
}

export type TodoistHandler = ReturnType<typeof createTodoistHandler>;
