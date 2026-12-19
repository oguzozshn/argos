/**
 * The Todoist layer the desktop and the phone share: `node araclar/todoist-handler-test.mts`
 *
 * Pins what decides between Todoist and the queue: quick add falls back to a
 * queued copy only when Todoist was never reached, reads use the copy once it
 * is filled, and writes are queued once the task is in the copy.
 */

import { applySync, emptyMirror, MIRROR_PATH, type MirrorFile } from "../src/ortak/todoist-mirror.ts";
import { OUTBOX_PATH, type OutboxFile } from "../src/ortak/todoist-outbox.ts";
import { createTodoistHandler, isNetworkFailure, type TodoistCore } from "../src/ortak/todoist-handler.ts";
import type { TodoistDataStore } from "../src/ortak/todoist-sync-core.ts";
import type { TodoistGorev } from "../src/ortak/tipler.ts";
import * as cekirdek from "../src/main/todoist-cekirdek.ts";

let passed = 0;
let failed = 0;
function check(name: string, cond: unknown, extra = ""): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${extra ? `: ${extra}` : ""}`);
  }
}

/** In-memory files with the same mtime conflict rule as `veri.yaz`. */
function memoryStore(initial: Record<string, unknown> = {}): TodoistDataStore & { files: Map<string, { veri: unknown; mtime: number }> } {
  const files = new Map<string, { veri: unknown; mtime: number }>();
  let clock = 1000;
  for (const [k, v] of Object.entries(initial)) files.set(k, { veri: structuredClone(v), mtime: ++clock });
  return {
    files,
    oku: async <T = unknown,>(yol: string) => {
      const f = files.get(yol);
      return { veri: f ? (structuredClone(f.veri) as T) : null, mtime: f?.mtime ?? null, yol };
    },
    yaz: async (yol: string, icerik: unknown, mtime: number | null) => {
      const cur = files.get(yol)?.mtime ?? null;
      if (cur !== mtime) return { ok: false as const, sebep: "cakisma" as const, guncel: { veri: files.get(yol)?.veri ?? null, mtime: cur, yol } };
      const next = ++clock;
      files.set(yol, { veri: structuredClone(icerik), mtime: next });
      return { ok: true as const, mtime: next };
    },
  };
}

const filledMirror: MirrorFile = applySync(emptyMirror(), {
  sync_token: "t1",
  full_sync: true,
  projects: [
    { id: "P1", name: "Inbox", inbox_project: true, child_order: 0 },
    { id: "P2", name: "Okul", color: "blue", child_order: 1 },
  ],
  items: [{ id: "T1", project_id: "P1", content: "Süt al", priority: 1, child_order: 0, due: null }],
}).mirror;

const gorev = (id: string, projeId = "P1"): TodoistGorev =>
  ({ id, icerik: id, projeId } as unknown as TodoistGorev);

function setup(
  opts: { mirror?: MirrorFile | null; token?: string | null; core?: Partial<TodoistCore> } = {},
) {
  const store = memoryStore(opts.mirror === null ? {} : { [MIRROR_PATH]: opts.mirror ?? filledMirror });
  const calls: string[] = [];
  let queued = 0;
  let direct = 0;
  let n = 0;
  const handler = createTodoistHandler({
    store,
    token: () => (opts.token === undefined ? "tok" : opts.token),
    core: { ...cekirdek, ...opts.core } as TodoistCore,
    clock: () => ({ uuid: () => `u${++n}`, now: "2026-12-19T10:00:00.000Z", today: "2026-12-19" }),
    today: () => "2026-12-19",
    queued: () => void queued++,
    afterDirectWrite: () => void direct++,
  });
  const outbox = async (): Promise<OutboxFile | null> => (await store.oku<OutboxFile>(OUTBOX_PATH)).veri;
  return { handler, store, calls, outbox, queued: () => queued, direct: () => direct };
}

console.log("isNetworkFailure");
check("Node fetch failure", isNetworkFailure(new TypeError("fetch failed")));
check("Chromium fetch failure", isNetworkFailure(new TypeError("Failed to fetch")));
check("phone native HTTP failure", isNetworkFailure(new TypeError("Network request failed")));
check("a TypeError from a bug is not offline", !isNetworkFailure(new TypeError("Cannot read properties of undefined (reading 'id')")));
check("a timeout is not offline", !isNetworkFailure(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
check("a Todoist error is not offline", !isNetworkFailure(new cekirdek.TodoistHata("Bad request", 400)));

console.log("\nquick add");
{
  const t = setup({ core: { hizliEkle: async () => gorev("N1") } });
  const r = await t.handler.hizliEkle("Ekmek al");
  check("online: Todoist adds it, nothing queued", r.id === "N1" && (await t.outbox()) === null && t.queued() === 0);
  check("online: the phone hook runs after the direct write", t.direct() === 1);
}
{
  const t = setup({
    core: {
      hizliEkle: async () => {
        throw new TypeError("fetch failed");
      },
    },
  });
  const r = await t.handler.hizliEkle("Ekmek al #Okul p1");
  const ob = await t.outbox();
  check(
    "offline: queued as an add, with the project read by Argos",
    ob?.commands.length === 1 && ob.commands[0]!.type === "item_add" && r.projeId === "P2" && t.queued() === 1,
    JSON.stringify(ob?.commands),
  );
}
{
  const t = setup({
    core: {
      hizliEkle: async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'id')");
      },
    },
  });
  let threw = false;
  try {
    await t.handler.hizliEkle("Ekmek al");
  } catch {
    threw = true;
  }
  check("a TypeError that is not a network failure is thrown, nothing queued", threw && (await t.outbox()) === null);
}
{
  const t = setup({
    core: {
      hizliEkle: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    },
  });
  let threw = false;
  try {
    await t.handler.hizliEkle("Ekmek al");
  } catch {
    threw = true;
  }
  check("a timeout is thrown, nothing queued (Todoist may have added it)", threw && (await t.outbox()) === null);
}
{
  const moved: string[] = [];
  const t = setup({
    core: {
      hizliEkle: async () => gorev("N2", "P1"),
      moveTask: async (_t: string, id: string, p: string) => {
        moved.push(`${id}->${p}`);
      },
    },
  });
  const r = await t.handler.hizliEkle("Ödev #Okul");
  check("a project tag Todoist missed is moved there", r.projeId === "P2" && moved[0] === "N2->P2");
}
{
  const t = setup({
    core: {
      hizliEkle: async () => gorev("N3", "P1"),
      moveTask: async () => {
        throw new TypeError("fetch failed");
      },
    },
  });
  const r = await t.handler.hizliEkle("Ödev #Okul");
  check(
    "losing the connection during that move never queues a second copy",
    r.id === "N3" && r.projeId === "P1" && (await t.outbox()) === null,
  );
}
{
  const t = setup({ token: null });
  let msg = "";
  try {
    await t.handler.hizliEkle("Ekmek al");
  } catch (e) {
    msg = e instanceof Error ? e.message : String(e);
  }
  check("no token: says so", msg === "Todoist anahtarı yok");
}

console.log("\nreads and writes");
{
  let live = 0;
  const t = setup({
    core: {
      projeler: async () => {
        live++;
        return [];
      },
    },
  });
  const ps = await t.handler.projeler();
  check("a filled copy answers reads without Todoist", live === 0 && ps.map((p) => p.ad).join() === "Inbox,Okul");
}
{
  let live = 0;
  const t = setup({
    mirror: null,
    core: {
      projeler: async () => {
        live++;
        return [];
      },
    },
  });
  await t.handler.projeler();
  check("before the first sync, reads still ask Todoist", live === 1);
}
{
  const t = setup();
  await t.handler.kapat("T1");
  const ob = await t.outbox();
  check("closing a task in the copy is queued", ob?.commands[0]?.type === "item_close" && t.queued() === 1);
  await t.handler.ac("T1");
  const after = await t.outbox();
  check("undo before the send just drops the queued close", (after?.commands.length ?? 0) === 0);
}
{
  const t = setup();
  let msg = "";
  try {
    await t.handler.updateTask("tmp-unknown", { title: "x" });
  } catch (e) {
    msg = e instanceof Error ? e.message : String(e);
  }
  check("a temp id outside the copy is never sent to Todoist", msg === "Görev bulunamadı");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
