// Explicit .ts extensions: this file also runs under plain Node (araclar/todoist-mirror-test.mts).
import type { MirrorFile } from "../ortak/todoist-mirror.ts";
import type { OutboxCommand, OutboxFile } from "../ortak/todoist-outbox.ts";
import {
  cancelQueuedCloseWithStore,
  changeOutboxWithStore,
  deleteFromArgosWithStore,
  enqueueWithStore,
  flushAndSyncWithStore,
  readOutboxWithStore,
  readViewWithStore,
  syncOnceWithStore,
  type CommandsResponse,
  type FlushResult,
  type OutboxApi,
  type SyncApi,
  type SyncResult,
  type TodoistDataStore,
} from "../ortak/todoist-sync-core.ts";
import { oku, yaz } from "./veri-cekirdek.ts";

export type { CommandsResponse, FlushResult, OutboxApi, SyncApi, SyncResult };

const nodeStore = (root: string): TodoistDataStore => ({
  oku: <T = unknown>(yol: string) => oku<T>(root, yol),
  yaz: (yol: string, icerik: unknown, mtime: number | null) => yaz(root, yol, icerik, mtime),
});

export const syncOnce = (root: string, api: SyncApi, now: string): Promise<SyncResult> =>
  syncOnceWithStore(nodeStore(root), api, now);

export const readOutbox = (root: string): Promise<{ outbox: OutboxFile; mtime: number | null }> =>
  readOutboxWithStore(nodeStore(root));

export const changeOutbox = (root: string, f: (o: OutboxFile) => OutboxFile): Promise<OutboxFile> =>
  changeOutboxWithStore(nodeStore(root), f);

export const readView = (root: string): Promise<MirrorFile> => readViewWithStore(nodeStore(root));

export const enqueue = (root: string, c: OutboxCommand): Promise<OutboxFile> =>
  enqueueWithStore(nodeStore(root), c);

export const flushAndSync = (root: string, api: OutboxApi, now: string): Promise<FlushResult> =>
  flushAndSyncWithStore(nodeStore(root), api, now);

export const deleteFromArgos = (
  root: string,
  kind: "item" | "project",
  id: string,
  command: OutboxCommand,
): Promise<void> => deleteFromArgosWithStore(nodeStore(root), kind, id, command);

export const cancelQueuedClose = (root: string, id: string): Promise<boolean> =>
  cancelQueuedCloseWithStore(nodeStore(root), id);
