// Explicit .ts extensions: this file also runs under plain Node tests and mobile WebView.
import { LISTS_PATH, TASKS_PATH, normalizeLists, normalizeTasks, type ListsFile, type TasksFile } from "./local-tasks.ts";
import {
  MIRROR_PATH,
  applySync,
  cancelDeletion,
  expectDeletion,
  keepDeleted,
  normalizeMirror,
  resolveVanished,
  type KeptSummary,
  type MirrorFile,
  type SyncResponse,
} from "./todoist-mirror.ts";
import {
  OUTBOX_PATH,
  cancelPendingClose,
  forgetUnsent,
  isTempId,
  normalizeOutbox,
  replay,
  settle,
  wireCommand,
  type CommandStatus,
  type OutboxCommand,
  type OutboxFile,
} from "./todoist-outbox.ts";
import { REMINDERS_PATH, normalizeReminders, type RemindersFile } from "./reminders.ts";
import type { Okuma, Yazma } from "./tipler.ts";

/**
 * Platform-independent Todoist mirror + outbox engine.
 *
 * Talks to storage only through `TodoistDataStore` (`oku` / `yaz`), so both
 * desktop (`src/main/todoist-sync-core.ts` over `veri-cekirdek.ts`) and mobile
 * (`mobile/src/phone-todoist.ts` over `VirtualFolder`) share the exact same
 * Todoist sync logic without importing Node or Electron.
 */

export interface TodoistDataStore {
  oku<T = unknown>(yol: string): Promise<Okuma<T>>;
  yaz(yol: string, icerik: unknown, mtime: number | null): Promise<Yazma>;
}

/** Runs one sync of Argos's Todoist copy against the data store. */
export interface SyncApi {
  sync(syncToken: string): Promise<SyncResponse>;
  isGone(kind: "tasks" | "projects", id: string): Promise<boolean>;
}

/** More vanished ids than this after a token reset is not a deletion spree; it is left alone. */
const MAX_VANISHED_CHECKS = 30;

async function readMirror(store: TodoistDataStore): Promise<{ mirror: MirrorFile; mtime: number | null }> {
  const r = await store.oku<MirrorFile>(MIRROR_PATH);
  return { mirror: normalizeMirror(r.veri), mtime: r.mtime };
}

async function writeMirror(store: TodoistDataStore, mirror: MirrorFile, mtime: number | null): Promise<void> {
  const w = await store.yaz(MIRROR_PATH, mirror, mtime);
  if (!w.ok) throw new Error(w.sebep === "hata" ? w.mesaj : "Todoist kopyası yazılırken değişti");
}

export interface SyncResult {
  kept: KeptSummary;
  /** Whether the copy's content changed, i.e. the screens have something new to show. */
  changed: boolean;
}

export async function syncOnceWithStore(store: TodoistDataStore, api: SyncApi, now: string): Promise<SyncResult> {
  const { mirror: prev, mtime } = await readMirror(store);
  let outcome = applySync(prev, await api.sync(prev.syncToken ?? "*"));

  const vanished = [...outcome.vanishedProjects, ...outcome.vanishedItems];
  if (vanished.length > 0 && vanished.length <= MAX_VANISHED_CHECKS) {
    const goneProjects = new Set<string>();
    const goneItems = new Set<string>();
    for (const id of outcome.vanishedProjects) if (await api.isGone("projects", id)) goneProjects.add(id);
    for (const id of outcome.vanishedItems) if (await api.isGone("tasks", id)) goneItems.add(id);
    outcome = resolveVanished(prev, outcome, goneProjects, goneItems);
  }

  // What Todoist deleted goes into the Argos files before the copy forgets it.
  let summary: KeptSummary = { lists: [], tasks: 0 };
  if (outcome.deletedProjects.length > 0 || outcome.deletedItems.length > 0) {
    summary = await writeKept(store, outcome, now);
  }

  if (outcome.changed) await writeMirror(store, outcome.mirror, mtime);
  return { kept: summary, changed: outcome.changed };
}

/**
 * Read → add → write for both Argos files. A conflict (the task screen wrote
 * meanwhile) retries on the new state; kept ids are fixed, so a retry after
 * one file was already written adds nothing twice.
 */
async function writeKept(
  store: TodoistDataStore,
  outcome: Parameters<typeof keepDeleted>[2],
  now: string,
): Promise<KeptSummary> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const listsRead = await store.oku<ListsFile>(LISTS_PATH);
    const tasksRead = await store.oku<TasksFile>(TASKS_PATH);
    const next = keepDeleted(normalizeLists(listsRead.veri), normalizeTasks(tasksRead.veri), outcome, now);
    const t = await store.yaz(TASKS_PATH, next.tasks, tasksRead.mtime);
    if (!t.ok) {
      if (t.sebep === "hata") throw new Error(t.mesaj);
      continue;
    }
    const l = await store.yaz(LISTS_PATH, next.lists, listsRead.mtime);
    if (l.ok) return next.summary;
    if (l.sebep === "hata") throw new Error(l.mesaj);
  }
  throw new Error("Argos dosyaları yazılırken sürekli değişti");
}

/* --- the outbox ------------------------------------------------------------------ */

/** The Sync API's answer to a batch of commands. */
export interface CommandsResponse {
  sync_status: Record<string, CommandStatus>;
  temp_id_mapping: Record<string, string>;
}

export interface OutboxApi extends SyncApi {
  send(commands: Record<string, unknown>[]): Promise<CommandsResponse>;
}

export async function readOutboxWithStore(
  store: TodoistDataStore,
): Promise<{ outbox: OutboxFile; mtime: number | null }> {
  const r = await store.oku<OutboxFile>(OUTBOX_PATH);
  return { outbox: normalizeOutbox(r.veri), mtime: r.mtime };
}

/**
 * Read → change → write on the outbox, again on the new state if someone
 * wrote meanwhile (a queued write and a send can cross).
 */
export async function changeOutboxWithStore(
  store: TodoistDataStore,
  f: (o: OutboxFile) => OutboxFile,
): Promise<OutboxFile> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { outbox, mtime } = await readOutboxWithStore(store);
    const next = f(outbox);
    const w = await store.yaz(OUTBOX_PATH, next, mtime);
    if (w.ok) return next;
    if (w.sebep === "hata") throw new Error(w.mesaj);
  }
  throw new Error("Bekleyen işler dosyası yazılırken sürekli değişti");
}

/** What the screens see: the server copy with the queued writes on top. */
export async function readViewWithStore(store: TodoistDataStore): Promise<MirrorFile> {
  const [{ mirror }, { outbox }] = await Promise.all([readMirror(store), readOutboxWithStore(store)]);
  return replay(mirror, outbox);
}

export const enqueueWithStore = (store: TodoistDataStore, c: OutboxCommand): Promise<OutboxFile> =>
  changeOutboxWithStore(store, (o) => ({ ...o, commands: [...o.commands, c] }));

/** Commands per request; the Sync API takes up to 100. */
const BATCH = 50;

export interface FlushResult {
  sync: SyncResult;
  sent: number;
  /** Tasks added offline that Todoist named in this send. */
  named: number;
  rejected: { command: OutboxCommand; error: string }[];
}

/**
 * Sends what is queued, then syncs. Order matters for what the screens see
 * meanwhile: new Todoist ids are recorded first, then the copy is synced
 * (it now holds the confirmed writes), and only then do the confirmed
 * commands leave the queue, so no write ever blinks off the screen.
 * A network failure throws with everything still queued.
 */
export async function flushAndSyncWithStore(
  store: TodoistDataStore,
  api: OutboxApi,
  now: string,
): Promise<FlushResult> {
  const { outbox } = await readOutboxWithStore(store);
  const batch = outbox.commands.slice(0, BATCH);
  let statuses: Record<string, CommandStatus> = {};
  let named = 0;
  if (batch.length > 0) {
    const res = await api.send(batch.map((c) => wireCommand(outbox, c)));
    statuses = res.sync_status ?? {};
    const mapping = res.temp_id_mapping ?? {};
    named = Object.keys(mapping).length;
    if (named > 0) {
      await changeOutboxWithStore(store, (o) => ({ ...o, tempIds: { ...o.tempIds, ...mapping } }));
      await rekeyReminders(store, mapping);
    }
  }

  const sync = await syncOnceWithStore(store, api, now);
  if (batch.length === 0) return { sync, sent: 0, named: 0, rejected: [] };

  let rejected: FlushResult["rejected"] = [];
  await changeOutboxWithStore(store, (o) => {
    const r = settle(o, batch.map((c) => c.uuid), statuses, {});
    rejected = r.rejected;
    return r.outbox;
  });
  // A refused delete is not a deletion to expect any more.
  const refusedDeletes = rejected
    .filter((r) => r.command.type === "item_delete" || r.command.type === "project_delete")
    .map((r) => `${r.command.type === "item_delete" ? "item" : "project"}:${String(r.command.args.id)}`);
  if (refusedDeletes.length > 0) {
    const m = await readMirror(store);
    await writeMirror(store, cancelDeletion(m.mirror, refusedDeletes), m.mtime);
  }
  const sent = batch.filter((c) => statuses[c.uuid] === "ok").length;
  return { sync: { ...sync, changed: sync.changed || sent > 0 || rejected.length > 0 }, sent, named, rejected };
}

/** Argos's reminders on a task added offline follow it to its Todoist id. */
async function rekeyReminders(store: TodoistDataStore, mapping: Record<string, string>): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await store.oku<RemindersFile>(REMINDERS_PATH);
    const file = normalizeReminders(r.veri);
    if (!Object.keys(mapping).some((t) => file.todoist[t])) return;
    const todoist = { ...file.todoist };
    for (const [temp, id] of Object.entries(mapping)) {
      if (!todoist[temp]) continue;
      todoist[id] = todoist[temp]!;
      delete todoist[temp];
    }
    const w = await store.yaz(REMINDERS_PATH, { ...file, todoist }, r.mtime);
    if (w.ok || w.sebep === "hata") return;
  }
}

/**
 * Deletes a task or project from Argos. It leaves the view at once and is
 * queued for Todoist; the copy records the id first so the sync that
 * reports the deletion does not keep it. A task Todoist never saw (added
 * offline) is just forgotten.
 */
export async function deleteFromArgosWithStore(
  store: TodoistDataStore,
  kind: "item" | "project",
  id: string,
  command: OutboxCommand,
): Promise<void> {
  const { outbox } = await readOutboxWithStore(store);
  const realId = outbox.tempIds[id] ?? id;
  if (kind === "item" && isTempId(realId)) {
    await changeOutboxWithStore(store, (o) => forgetUnsent(o, realId));
    return;
  }
  const m = await readMirror(store);
  await writeMirror(store, expectDeletion(m.mirror, [`${kind}:${realId}`]), m.mtime);
  await enqueueWithStore(store, command);
}

/** Undo of a close: drops it if still queued; otherwise false, and the caller queues a reopen. */
export async function cancelQueuedCloseWithStore(store: TodoistDataStore, id: string): Promise<boolean> {
  let cancelled = false;
  await changeOutboxWithStore(store, (o) => {
    const next = cancelPendingClose(o, id);
    cancelled = next !== null;
    return next ?? o;
  });
  return cancelled;
}
