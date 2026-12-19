import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { TodoistDurum } from "../ortak/tipler";
import { bugunIso } from "../ortak/plan";
import { createTodoistHandler } from "../ortak/todoist-handler";
import type { TodoistDataStore } from "../ortak/todoist-sync-core";
import { ayar, ayarKaydet } from "./ayar";
import { jsonCoz, oku, yaz } from "./veri-cekirdek";
import * as cekirdek from "./todoist-cekirdek";
import { dataDir } from "./veri";
import { TodoistHata } from "./todoist-cekirdek";

/**
 * Çekirdeğin (todoist-cekirdek.ts) Electron'a bağlanan ince kabuğu: anahtarı
 * bulur ve her çağrıya geçirir.
 *
 * API anahtarı BU DOSYADAN çıkmaz — arayüz yalnızca sonuçları görür.
 */

/** Anahtar dosyasının yolu; ayarlanabilir, varsayılan eski deponun yanı. */
export const gizliYolu = (): string =>
  ayar("gizliYolu", "../personnal_assistant/gizli.json", process.env.ARGOS_GIZLI);

/**
 * Kullanıcının seçtiği anahtar dosyasını kalıcı ayara yazar.
 *
 * Sıfırlanacak bir şey yok: `gizliYolu` her çağrıda diskten okunuyor.
 */
export async function gizliAyarla(yol: string): Promise<void> {
  await ayarKaydet("gizliYolu", yol.split("\\").join("/"));
}

/** Anahtarı her çağrıda diskten okur: dosya değişince yeniden başlatmak gerekmesin. */
function anahtar(): string | null {
  try {
    const f = gizliYolu();
    if (!existsSync(f)) return null;
    const g = jsonCoz<{ todoistToken?: string }>(readFileSync(f, "utf8"));
    return g.todoistToken?.trim() || null;
  } catch {
    return null;
  }
}

function jeton(): string {
  const t = anahtar();
  if (!t) throw new TodoistHata("Todoist anahtarı yok");
  return t;
}

export function durum(): TodoistDurum {
  return { anahtarVar: anahtar() !== null, gizliYolu: gizliYolu() };
}

/* --- reads and queued writes: src/ortak/todoist-handler.ts --------------------
 * A write is applied to the view at once and waits in the outbox until
 * Todoist confirms it, so it works offline. Once the copy has been filled
 * (see todoist-sync.ts), every read the screens make is answered from it.
 * The same layer runs on the phone (mobile/src/phone-todoist.ts).
 */

/** Set by todoist-sync.ts: a queued write asks for a send. */
let onQueued: () => void = () => undefined;
export function whenQueued(f: () => void): void {
  onQueued = f;
}

/** The data folder is read on every call: it can change in settings. */
const dataStore: TodoistDataStore = {
  oku: <T = unknown>(yol: string) => oku<T>(dataDir(), yol),
  yaz: (yol: string, icerik: unknown, mtime: number | null) => yaz(dataDir(), yol, icerik, mtime),
};

const handler = createTodoistHandler({
  store: dataStore,
  token: anahtar,
  core: cekirdek,
  clock: () => ({ uuid: randomUUID, now: new Date().toISOString(), today: bugunIso() }),
  today: () => bugunIso(),
  queued: () => onQueued(),
  // Quick add online needs no hook here: ipc.ts runs it through writeThenSync.
});

export const {
  projeler,
  gorevler,
  bugunVeGecikmis,
  tarihAraligi,
  onemliler,
  onemliYap,
  allTasks,
  recurringTasks,
  updateTask,
  moveTask,
  setProjectFavorite,
  updateProject,
  ekle,
  kapat,
  ac,
  tarihVer,
  hizliEkle,
} = handler;

export const deleteTask = (id: string): Promise<void> => cekirdek.deleteTask(jeton(), id);

export const deleteProject = (id: string): Promise<void> => cekirdek.deleteProject(jeton(), id);

export const syncChanges = (syncToken: string) => cekirdek.syncChanges(jeton(), syncToken);

export const sendCommands = (commands: Record<string, unknown>[]) => cekirdek.sendCommands(jeton(), commands);

export const isGone = (kind: "tasks" | "projects", id: string): Promise<boolean> => cekirdek.isGone(jeton(), kind, id);
