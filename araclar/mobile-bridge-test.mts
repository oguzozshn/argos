/**
 * Mobile bridge test: `node araclar/mobile-bridge-test.mts`
 *
 * Tests the phone's virtual data folder (`VirtualFolder`), `ArgosApi` bridge
 * (`createPhoneBridge`), and `PhoneSyncController` (reusing Task A's `SyncClient`
 * unchanged) against the real `SyncStore` on `node:sqlite` in memory together
 * with a simulated PC folder. No Capacitor runtime, no network.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deviceFor } from "../sync/src/auth.ts";
import { ResyncRequired, SyncStore, type Sql } from "../sync/src/core.ts";
import {
  LIMITS,
  SYNC_PROTOCOL_VERSION,
  validatePush,
  type JsonValue,
} from "../src/ortak/sync-protocol.ts";
import { deepEqual } from "../src/ortak/sync-mapping.ts";
import {
  SyncClient,
  type FetchInit,
  type FetchLike,
  type FetchResponse,
  type SyncConfig,
} from "../src/ortak/sync-client.ts";
import type { DegisimOlayi } from "../src/ortak/tipler.ts";
import { createJsonStateStore, createNodeFileStore } from "../src/main/sync-store.ts";
import { InMemoryFileBackend, VirtualFolder } from "../mobile/src/virtual-store.ts";
import {
  InMemorySecureStore,
  InMemoryStateStore,
  PhoneSyncController,
  saveCredentials,
} from "../mobile/src/phone-sync.ts";
import { PhoneTodoistController } from "../mobile/src/phone-todoist.ts";
import { createPhoneBridge } from "../mobile/src/phone-bridge.ts";

let passed = 0;
let failed = 0;
function check(name: string, cond: unknown, extra = ""): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${extra ? " — " + extra : ""}`);
  }
}

/* --- in-memory sync server (same real SyncStore as sync-client-test.mts) ---- */

function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  let depth = 0;
  return {
    all: <T,>(query: string, ...params: (string | number | null)[]) =>
      db.prepare(query).all(...params) as T[],
    transaction: <T,>(f: () => T): T => {
      if (depth > 0) return f();
      depth++;
      db.exec("BEGIN");
      try {
        const r = f();
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
}

const PC_TOKEN = "p".repeat(40);
const PHONE_TOKEN = "f".repeat(40);
const TOKENS_JSON = JSON.stringify({ pc: PC_TOKEN, phone: PHONE_TOKEN });
const SERVER_URL = "https://sync.argos.test";
const PC_CONFIG: SyncConfig = { url: SERVER_URL, token: PC_TOKEN };

function createServerHarness() {
  const store = new SyncStore(memorySql());
  let nowMs = Date.parse("2026-12-19T12:00:00.000Z");

  const fetch: FetchLike = async (input: string, init?: FetchInit): Promise<FetchResponse> => {
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const auth = init?.headers?.Authorization ?? null;
    const jsonRes = (body: unknown, status = 200): FetchResponse => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });

    const device = deviceFor(auth, TOKENS_JSON);
    if (!device) return jsonRes({ error: "unauthorized", message: "missing or unknown token" }, 401);

    if (method === "GET" && url.pathname === "/v1/whoami") {
      return jsonRes({
        device,
        protocol: SYNC_PROTOCOL_VERSION,
        head: store.head(),
        floor: store.floor(),
      });
    }
    if (method === "POST" && url.pathname === "/v1/push") {
      const text = init?.body ?? "";
      if (new TextEncoder().encode(text).byteLength > LIMITS.pushBytes) {
        return jsonRes({ error: "too_large", message: "over 1 MB" }, 413);
      }
      const v = validatePush(JSON.parse(text));
      if (!v.ok) return jsonRes({ error: "bad_request", message: v.reason }, 400);
      return jsonRes(store.push(device, v.ops, nowMs));
    }
    if (method === "GET" && url.pathname === "/v1/pull") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? String(LIMITS.pullDefault));
      try {
        return jsonRes(store.pull(since, limit));
      } catch (e) {
        if (e instanceof ResyncRequired) return jsonRes({ error: "resync_required", message: e.message }, 410);
        throw e;
      }
    }
    if (method === "GET" && url.pathname === "/v1/state") {
      const limit = Number(url.searchParams.get("limit") ?? String(LIMITS.stateDefault));
      const prefix = url.searchParams.get("prefix") ?? undefined;
      const after = url.searchParams.get("after") ?? undefined;
      return jsonRes(store.state({ prefix, after, limit }));
    }
    return jsonRes({ error: "not_found", message: "no such endpoint" }, 404);
  };

  return { store, fetch, now: () => nowMs, advance: (ms: number) => (nowMs += ms) };
}

function writeJson(root: string, rel: string, data: unknown): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function readJson<T = JsonValue>(root: string, rel: string): T {
  const full = join(root, ...rel.split("/"));
  return JSON.parse(readFileSync(full, "utf8")) as T;
}

const tempRoots: string[] = [];

try {
  /* ------------------------------------------------------------------------ */
  console.log("virtual folder & veri.* semantics");
  {
    const backend = new InMemoryFileBackend();
    const localWrites: string[] = [];
    const events: DegisimOlayi[] = [];
    let clock = 1_700_000_000_000;
    const folder = new VirtualFolder({
      backend,
      now: () => clock,
      onLocalWrite: (p) => localWrites.push(p),
    });
    const unsub = folder.subscribe((ev) => events.push(ev));

    // Missing file is not an error.
    const missing = await folder.oku("yok.json");
    check("missing file returns veri: null, mtime: null", missing.veri === null && missing.mtime === null);

    // Path traversal is refused.
    let refused = false;
    try {
      await folder.oku("../disari.json");
    } catch {
      refused = true;
    }
    check("path traversal rejected on oku", refused);
    const badWrite = await folder.yaz("../disari.json", { a: 1 }, null);
    check("path traversal rejected on yaz", !badWrite.ok && badWrite.sebep === "hata");

    // Write new file + monotonic mtime even when clock does not advance.
    const w1 = await folder.yaz("kurallar.json", { alanlar: ["Tez"] }, null);
    check("new file written", w1.ok && w1.mtime === clock);
    const w2 = await folder.yaz("kurallar.json", { alanlar: ["Tez", "Spor"] }, w1.ok ? w1.mtime : null);
    check("second write at same clock tick bumps mtime strictly", w2.ok && w1.ok && w2.mtime > w1.mtime);

    // Conflict check on stale mtime.
    const conflict = await folder.yaz("kurallar.json", { alanlar: ["Stale"] }, w1.ok ? w1.mtime : null);
    check(
      "stale mtime returns cakisma with latest content",
      !conflict.ok &&
        conflict.sebep === "cakisma" &&
        deepEqual(conflict.guncel.veri as JsonValue, { alanlar: ["Tez", "Spor"] }),
    );

    // Listing: only direct .json files in the given folder, sorted tr-TR.
    await folder.yaz("harcama/2026-12.json", { ay: "2026-12", islemler: [] }, null);
    await folder.yaz("harcama/tanimlar.json", { ayarlar: { simge: "₺" } }, null);
    await folder.yaz("sync/todoist.json", { privateMirror: true }, null);
    const rootList = await folder.listele(".");
    const harcamaList = await folder.listele("harcama");
    check("root listing returns only direct json files", deepEqual(rootList, ["kurallar.json"]));
    check("subfolder listing returns its json files", deepEqual(harcamaList, ["2026-12.json", "tanimlar.json"]));
    check("sync/ writes do not trigger onLocalWrite", !localWrites.includes("sync/todoist.json"));

    // FileStore writes emit degisimDinle events (for screen refresh) without triggering onLocalWrite.
    const writesBefore = localWrites.length;
    const eventsBefore = events.length;
    const fsStore = folder.asFileStore();
    const syncW = await fsStore.write("W50.json", { hafta: 50 }, null);
    check("FileStore write emits eklendi event and skips onLocalWrite", syncW.ok && localWrites.length === writesBefore && events.length === eventsBefore + 1 && events[events.length - 1]!.tur === "eklendi");

    // Delete via veri.sil emits silindi.
    const del = await folder.sil("W50.json");
    check("sil deletes file and emits silindi", del.ok && (await folder.oku("W50.json")).veri === null && events[events.length - 1]!.tur === "silindi");

    // FileStore.exists() reflects backend availability.
    backend.setExists(false);
    check("FileStore.exists reflects missing root", (await fsStore.exists?.()) === false);
    backend.setExists(true);
    unsub();
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nphone bridge API & stubs");
  {
    const folder = new VirtualFolder({ backend: new InMemoryFileBackend() });
    const secrets = new InMemorySecureStore();
    const todoist = new PhoneTodoistController({ folder, secrets, newId: () => randomUUID() });
    let settingsOpened = 0;
    let lastNotif: { title: string; body: string } | null = null;
    const bridge = createPhoneBridge({
      folder,
      todoist,
      openSettings: () => settingsOpened++,
      notify: async (title, body) => {
        lastNotif = { title, body };
      },
    });

    const env = await bridge.ortam();
    check("ortam reports android mobile platform", env.platform === "android" && env.mobil === true && env.dataDirVar);
    check("klasorSec is a safe null no-op", (await bridge.klasorSec()) === null);
    check("botAl returns empty array", (await bridge.botAl()).length === 0);
    await bridge.gizliSec();
    check("gizliSec opens phone settings", settingsOpened === 1);
    await bridge.bildirimGoster("Mola bitti", "Odağa dön");
    check("bildirimGoster forwards to native notifier", lastNotif !== null && (lastNotif as { title: string }).title === "Mola bitti");
    let backupErr = "";
    try {
      await bridge.yedekAc();
    } catch (e) {
      backupErr = e instanceof Error ? e.message : String(e);
    }
    check("yedekAc returns Turkish desktop-only message", backupErr.includes("masaüstünde"));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nfull sync cycle: simulated PC <-> SyncStore <-> phone bridge");
  {
    const server = createServerHarness();

    // Simulated PC device on a real temp directory.
    const pcRoot = mkdtempSync(join(tmpdir(), "argos-pc-vs-phone-"));
    tempRoots.push(pcRoot);
    const pcDataDir = join(pcRoot, "data");
    const pcStatePath = join(pcRoot, "userData", "sync-state.json");
    mkdirSync(pcDataDir, { recursive: true });

    const pcClient = new SyncClient({
      files: createNodeFileStore(pcDataDir),
      state: createJsonStateStore(pcStatePath),
      fetch: server.fetch,
      now: server.now,
      newId: () => randomUUID(),
      getRootId: () => pcDataDir,
    });

    // Seed PC with multi-module Argos files.
    writeJson(pcDataDir, "W50.json", {
      hafta: 50,
      yil: 2026,
      baslik: "Aralık",
      gunler: [{ no: 1, ad: "Pzt", tarih: "14.12", isoTarih: "2026-12-14" }],
      slotlar: [{ id: "W50-D1-09", gun: 1, saat: "09:00", sureDk: 60, alan: "Tez", konu: "Okuma", durum: "planli" }],
    });
    writeJson(pcDataDir, "kurallar.json", { alanlar: ["Tez", "Spor"], hatirla: { gunlukAdet: 3 } });
    writeJson(pcDataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [{ id: "t-1", listId: "l-1", title: "Makale oku", description: "", due: "2026-12-20", priority: 2 }],
    });
    writeJson(pcDataDir, "hobiler/oyunlar.json", {
      alan: "oyunlar",
      ad: "Oyunlar",
      durumlar: [{ ad: "oynuyorum", renk: "#4c63b6" }],
      maddeler: [{ id: "o-1", ad: "Hades II", durum: "oynuyorum", not: "", eklendi: "2026-12-01" }],
    });
    writeJson(pcDataDir, "harcama/2026-12.json", {
      ay: "2026-12",
      islemler: [{ id: "h-1", kategoriId: "market", tur: "gider", kurus: 4500, tarih: "2026-12-15", not: "simit" }],
    });
    await pcClient.sync(PC_CONFIG);

    // Phone device backed by VirtualFolder + InMemoryFileBackend + PhoneSyncController + ArgosApi bridge.
    const phoneBackend = new InMemoryFileBackend();
    const phoneSecrets = new InMemorySecureStore();
    await saveCredentials(phoneSecrets, { syncUrl: SERVER_URL, syncToken: PHONE_TOKEN });
    const phoneFolder = new VirtualFolder({ backend: phoneBackend, now: server.now });
    const phoneSync = new PhoneSyncController({
      folder: phoneFolder,
      state: new InMemoryStateStore(),
      secrets: phoneSecrets,
      fetch: server.fetch,
      now: server.now,
      newId: () => randomUUID(),
      pageLimit: 3,
    });
    const phoneTodoist = new PhoneTodoistController({
      folder: phoneFolder,
      secrets: phoneSecrets,
      newId: () => randomUUID(),
    });
    const phoneBridge = createPhoneBridge({ folder: phoneFolder, todoist: phoneTodoist });

    const phoneEvents: DegisimOlayi[] = [];
    phoneBridge.degisimDinle((ev) => phoneEvents.push(ev));

    // Phone stores its private Todoist mirror under sync/ — must never sync to server or PC.
    await phoneBridge.veri.yaz("sync/todoist.json", { version: 1, syncToken: "phone-only" }, null);

    // Bootstrap phone from server.
    const bootRes = await phoneSync.syncNow({ rethrow: true });
    check("phone bootstraps all 5 PC files", bootRes?.bootstrapped === "state" && bootRes.written.length === 5);
    check("degisimDinle emitted events for every synced file", phoneEvents.filter((e) => e.yol !== "sync/todoist.json").length === 5);
    check(
      "phone reads identical data via window.argos.veri.oku",
      deepEqual((await phoneBridge.veri.oku("harcama/2026-12.json")).veri as JsonValue, readJson(pcDataDir, "harcama/2026-12.json")) &&
        deepEqual((await phoneBridge.veri.oku("tasks/tasks.json")).veri as JsonValue, readJson(pcDataDir, "tasks/tasks.json")),
    );

    // Concurrent edits: phone edits harcama/2026-12.json (not) + adds a task; PC edits kurus + adds a task.
    const phoneMonth = await phoneBridge.veri.oku<{ ay: string; islemler: Record<string, JsonValue>[] }>("harcama/2026-12.json");
    phoneMonth.veri!.islemler[0]!.not = "simit + çay";
    const pmWrite = await phoneBridge.veri.yaz("harcama/2026-12.json", phoneMonth.veri, phoneMonth.mtime);
    check("phone UI write succeeds", pmWrite.ok);

    const phoneTasks = await phoneBridge.veri.oku<{ version: number; tasks: Record<string, JsonValue>[] }>("tasks/tasks.json");
    phoneTasks.veri!.tasks.push({ id: "t-phone", listId: "l-1", title: "Telefondan görev", description: "", due: null, priority: 4 });
    await phoneBridge.veri.yaz("tasks/tasks.json", phoneTasks.veri, phoneTasks.mtime);

    const pcMonth = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(pcDataDir, "harcama/2026-12.json");
    pcMonth.islemler[0]!.kurus = 5500;
    writeJson(pcDataDir, "harcama/2026-12.json", pcMonth);

    const pcTasks = readJson<{ version: number; tasks: Record<string, JsonValue>[] }>(pcDataDir, "tasks/tasks.json");
    pcTasks.tasks.push({ id: "t-pc", listId: "l-1", title: "PC görevi", description: "", due: null, priority: 3 });
    writeJson(pcDataDir, "tasks/tasks.json", pcTasks);

    // Sync PC -> Phone -> PC: both must converge deep-equal!
    await pcClient.sync(PC_CONFIG);
    await phoneSync.syncNow({ rethrow: true });
    await pcClient.sync(PC_CONFIG);

    const pcFinalMonth = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(pcDataDir, "harcama/2026-12.json");
    const phoneFinalMonth = (await phoneBridge.veri.oku<{ ay: string; islemler: Record<string, JsonValue>[] }>("harcama/2026-12.json")).veri!;
    check(
      "field-level merge converged on PC and phone",
      pcFinalMonth.islemler[0]!.kurus === 5500 &&
        pcFinalMonth.islemler[0]!.not === "simit + çay" &&
        deepEqual(pcFinalMonth as unknown as JsonValue, phoneFinalMonth as unknown as JsonValue),
    );

    const pcFinalTasks = readJson<{ version: number; tasks: { id: string }[] }>(pcDataDir, "tasks/tasks.json");
    const phoneFinalTasks = (await phoneBridge.veri.oku<{ version: number; tasks: { id: string }[] }>("tasks/tasks.json")).veri!;
    check(
      "concurrent task additions converged identically on PC and phone",
      pcFinalTasks.tasks.length === 3 &&
        deepEqual(pcFinalTasks as unknown as JsonValue, phoneFinalTasks as unknown as JsonValue),
    );

    // Verify phone's private sync/todoist.json never leaked to PC.
    const pcHasTodoist = (await createNodeFileStore(pcDataDir).list()).includes("sync/todoist.json");
    check("phone private sync/todoist.json was never synced to PC", !pcHasTodoist);

    // Verify phone mass_delete_blocked halt + restoreFromServer + confirmMassDelete.
    await phoneBridge.veri.sil("W50.json");
    await phoneBridge.veri.sil("kurallar.json");
    await phoneBridge.veri.sil("hobiler/oyunlar.json");
    await phoneSync.syncNow();
    const halted = phoneSync.getStatus().halted;
    check(
      "phone halts on mass_delete_blocked with sorted blockedPaths",
      halted?.code === "mass_delete_blocked" &&
        deepEqual(halted.details?.blockedPaths, ["W50.json", "hobiler/oyunlar.json", "kurallar.json"]),
    );

    // "Sunucudan geri yükle" brings all 3 files back!
    await phoneSync.restoreFromServer();
    check(
      "restoreFromServer restores missing files and clears halt",
      phoneSync.getStatus().halted === null &&
        (await phoneBridge.veri.oku("W50.json")).veri !== null &&
        (await phoneBridge.veri.oku("kurallar.json")).veri !== null,
    );

    // Delete 3 files again, confirm exact list -> pushes deletes to PC!
    await phoneBridge.veri.sil("W50.json");
    await phoneBridge.veri.sil("kurallar.json");
    await phoneBridge.veri.sil("hobiler/oyunlar.json");
    await phoneSync.syncNow();
    await phoneSync.confirmMassDelete(["W50.json", "hobiler/oyunlar.json", "kurallar.json"]);
    await pcClient.sync(PC_CONFIG);
    check(
      "confirmMassDelete pushes confirmed deletes to server and PC",
      phoneSync.getStatus().halted === null &&
        !(await createNodeFileStore(pcDataDir).list()).includes("W50.json"),
    );
  }
} finally {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
