/**
 * Sync client test: `node araclar/sync-client-test.mts`
 *
 * Runs the sync client (`src/ortak/sync-client.ts`, `src/ortak/sync-mapping.ts`)
 * and desktop stores (`src/main/sync-store.ts` over `veri-cekirdek.ts`) against
 * the real server storage (`sync/src/core.ts` on `node:sqlite` in memory),
 * `deviceFor` (`sync/src/auth.ts`), and `validatePush` (`src/ortak/sync-protocol.ts`).
 * Two simulated devices, two temporary folders, no network.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  type OpInput,
} from "../src/ortak/sync-protocol.ts";
import {
  deepEqual,
  filesFromRecords,
  isSyncedPath,
  recordsFromFiles,
} from "../src/ortak/sync-mapping.ts";
import {
  SyncClient,
  SyncError,
  backoffDelayMs,
  nextPushBatch,
  type FetchInit,
  type FetchLike,
  type FetchResponse,
  type FileStore,
  type MassDeleteGuard,
  type SyncConfig,
} from "../src/ortak/sync-client.ts";
import { createJsonStateStore, createNodeFileStore } from "../src/main/sync-store.ts";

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

/* --- in-memory server harness (real SyncStore + deviceFor + validatePush) --- */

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
const PHONE_CONFIG: SyncConfig = { url: `${SERVER_URL}/`, token: PHONE_TOKEN };

interface ServerHarness {
  store: SyncStore;
  fetch: FetchLike;
  counts: { whoami: number; push: number; pull: number; state: number };
  /** Optional interceptor called before/after handling a request for fault injection. */
  hook: ((method: string, path: string, after?: () => FetchResponse, bodyText?: string) => FetchResponse | Promise<FetchResponse> | null) | null;
  nowMs: number;
}

function createServerHarness(): ServerHarness {
  const store = new SyncStore(memorySql());
  const counts = { whoami: 0, push: 0, pull: 0, state: 0 };
  const harness: ServerHarness = {
    store,
    counts,
    hook: null,
    nowMs: Date.parse("2026-12-17T10:00:00.000Z"),
    fetch: async (input: string, init?: FetchInit): Promise<FetchResponse> => {
      const url = new URL(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = init?.headers?.Authorization ?? null;

      const jsonRes = (body: unknown, status = 200): FetchResponse => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(body),
      });

      const handle = (): FetchResponse => {
        const device = deviceFor(auth, TOKENS_JSON);
        if (!device) return jsonRes({ error: "unauthorized", message: "missing or unknown token" }, 401);

        if (method === "GET" && url.pathname === "/v1/whoami") {
          counts.whoami++;
          return jsonRes({
            device,
            protocol: SYNC_PROTOCOL_VERSION,
            head: store.head(),
            floor: store.floor(),
          });
        }

        if (method === "POST" && url.pathname === "/v1/push") {
          counts.push++;
          const text = init?.body ?? "";
          if (new TextEncoder().encode(text).byteLength > LIMITS.pushBytes) {
            return jsonRes({ error: "too_large", message: "over 1 MB" }, 413);
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            return jsonRes({ error: "bad_request", message: "invalid JSON" }, 400);
          }
          const v = validatePush(parsed);
          if (!v.ok) return jsonRes({ error: "bad_request", message: v.reason }, 400);
          return jsonRes(store.push(device, v.ops, harness.nowMs));
        }

        if (method === "GET" && url.pathname === "/v1/pull") {
          counts.pull++;
          const since = Number(url.searchParams.get("since") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? String(LIMITS.pullDefault));
          try {
            return jsonRes(store.pull(since, limit));
          } catch (e) {
            if (e instanceof ResyncRequired) {
              return jsonRes({ error: "resync_required", message: e.message }, 410);
            }
            throw e;
          }
        }

        if (method === "GET" && url.pathname === "/v1/state") {
          counts.state++;
          const limit = Number(url.searchParams.get("limit") ?? String(LIMITS.stateDefault));
          const prefix = url.searchParams.get("prefix") ?? undefined;
          const after = url.searchParams.get("after") ?? undefined;
          return jsonRes(store.state({ prefix, after, limit }));
        }

        return jsonRes({ error: "not_found", message: "no such endpoint" }, 404);
      };

      if (harness.hook) {
        const intercepted = await harness.hook(method, url.pathname, handle, init?.body);
        if (intercepted) return intercepted;
      }
      return handle();
    },
  };
  return harness;
}

/* --- filesystem helpers ----------------------------------------------------- */

function writeJson(root: string, rel: string, data: unknown): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function readJson<T = JsonValue>(root: string, rel: string): T {
  const full = join(root, ...rel.split("/"));
  return JSON.parse(readFileSync(full, "utf8")) as T;
}

async function readAllSynced(root: string): Promise<Record<string, JsonValue>> {
  const store = createNodeFileStore(root);
  const paths = await store.list();
  const out: Record<string, JsonValue> = {};
  for (const p of paths) {
    const r = await store.read(p);
    if (r) out[p] = r.content;
  }
  return out;
}

interface Device {
  root: string;
  dataDir: string;
  statePath: string;
  config: SyncConfig;
  client: SyncClient;
  recreate: (opts?: {
    fetch?: FetchLike;
    fileStore?: FileStore;
    pageLimit?: number;
    getRootId?: () => string;
    massDeleteGuard?: MassDeleteGuard;
  }) => SyncClient;
}

function createDevice(
  name: string,
  config: SyncConfig,
  server: ServerHarness,
  opts: { pageLimit?: number; getRootId?: () => string; massDeleteGuard?: MassDeleteGuard } = {},
): Device {
  const root = mkdtempSync(join(tmpdir(), `argos-sync-${name}-`));
  const dataDir = join(root, "data");
  const statePath = join(root, "userData", "sync-state.json");
  mkdirSync(dataDir, { recursive: true });

  const make = (
    over: {
      fetch?: FetchLike;
      fileStore?: FileStore;
      pageLimit?: number;
      getRootId?: () => string;
      massDeleteGuard?: MassDeleteGuard;
    } = {},
  ) =>
    new SyncClient({
      files: over.fileStore ?? createNodeFileStore(dataDir),
      state: createJsonStateStore(statePath),
      fetch: over.fetch ?? server.fetch,
      now: () => server.nowMs,
      newId: () => randomUUID(),
      getRootId: over.getRootId ?? opts.getRootId ?? (() => dataDir),
      massDeleteGuard: over.massDeleteGuard ?? opts.massDeleteGuard,
      pageLimit: over.pageLimit ?? opts.pageLimit,
    });

  const dev: Device = {
    root,
    dataDir,
    statePath,
    config,
    client: make(),
    recreate(over) {
      dev.client = make(over);
      return dev.client;
    },
  };
  return dev;
}

/* --- realistic Argos data fixtures ------------------------------------------ */

function sampleDataFolder(): Record<string, JsonValue> {
  return {
    "W50.json": {
      hafta: 50,
      yil: 2026,
      baslik: "Aralık ortası",
      durum: "aktif",
      ofisGunleri: [2, 4],
      gunler: [
        { no: 1, ad: "Pzt", tarih: "14.12", isoTarih: "2026-12-14" },
        { no: 2, ad: "Sal", tarih: "15.12", isoTarih: "2026-12-15" },
      ],
      slotlar: [
        { id: "W50-D1-09", gun: 1, saat: "09:00", sureDk: 90, alan: "Tez", konu: "Literatür", durum: "yapildi" },
        { id: "W50-D2-14", gun: 2, saat: "14:00", sureDk: 60, alan: "Spor", konu: "Koşu", durum: "planli", esnek: true },
      ],
      seanslar: [
        { id: "s-1", tip: "pomodoro", baslangic: "2026-12-14T09:05:00Z", sureDk: 25, odakSlot: "W50-D1-09", alan: "Tez" },
        { id: "s-2", tip: "kronometre", baslangic: "2026-12-14T11:00:00Z", sureDk: 40, odakSlot: null, odakMetin: "Okuma" },
      ],
      gunlukAliskanliklar: [
        {
          ad: "İngilizce",
          siklik: { tip: "gunler", gunler: [1, 2, 3, 4, 5] },
          beklenenGunler: [1, 2, 3, 4, 5],
          gunler: { "1": true, "2": false },
        },
        {
          ad: "Kitap",
          siklik: { tip: "haftada", adet: 3 },
          gunler: { "1": true },
        },
      ],
      kullanilmisIdler: ["W50-D1-09", "W50-D2-14"],
      sosyalKota: { haftaSonu: false, haftaIci: true },
      degisiklikGunlugu: [{ tarih: "2026-12-14", not: "Slot eklendi" }],
    },
    "kurallar.json": {
      alanlar: ["Tez", "Spor", "İngilizce"],
      sabitAlanlar: ["Tez"],
      rotasyonHavuzu: ["Spor", "İngilizce"],
      rotasyonAdedi: 2,
      hatirla: { gunlukAdet: 3 },
      gunlukAliskanliklar: [
        { ad: "İngilizce", siklik: { tip: "gunler", gunler: [1, 2, 3, 4, 5] } },
      ],
    },
    "tasks/tasks.json": {
      version: 1,
      tasks: [
        {
          id: "t-1",
          listId: "l-1",
          title: "Makale oku",
          description: "Bölüm 3",
          due: "2026-12-18",
          recurrence: null,
          priority: 2,
          important: true,
          reminders: [{ id: "r-1", kind: "relative", minutesBefore: 30 }],
          order: 0,
          createdAt: "2026-12-10T08:00:00.000Z",
          completedAt: null,
        },
        {
          id: "t-2",
          listId: "l-1",
          title: "Fatura öde",
          description: "",
          due: null,
          recurrence: null,
          priority: 4,
          important: false,
          reminders: [],
          order: 1,
          createdAt: "2026-12-11T09:00:00.000Z",
          completedAt: null,
        },
      ],
    },
    "hobiler/oyunlar.json": {
      alan: "oyunlar",
      ad: "Oyunlar",
      durumlar: [
        { ad: "oynuyorum", renk: "#4c63b6" },
        { ad: "bitti", renk: "#3f7d58" },
      ],
      maddeler: [
        {
          id: "o-1",
          ad: "Hollow Knight",
          durum: "bitti",
          not: "Harika",
          eklendi: "2026-01-10",
          kategoriler: ["Metroidvania"],
        },
        {
          id: "o-2",
          ad: "Hades II",
          durum: "oynuyorum",
          not: "",
          eklendi: "2026-12-01",
        },
      ],
    },
    "roadmap/ai.json": {
      slug: "ai",
      alan: "Tez",
      hedef: "Makine Öğrenmesi",
      hedefId: "h-ml",
      suAnAsama: 1,
      asamalar: [
        {
          ad: "Temeller",
          tahminiSaat: 20,
          adimlar: [
            { metin: "Lineer cebir", yapildi: true },
            { metin: "Olasılık", yapildi: false },
          ],
        },
      ],
    },
    "harcama/tanimlar.json": {
      ayarlar: { simge: "₺", donemBaslangicGunu: 15 },
      kategoriler: [
        { id: "market", ad: "Market", tur: "gider", renk: "#5b8def", simge: "🛒", arsiv: false, sira: 1 },
        { id: "ulasim", ad: "Ulaşım", tur: "gider", renk: "#3fb950", simge: "🚌", arsiv: false, sira: 2 },
      ],
      hesaplar: [
        { id: "nakit", ad: "Nakit", tur: "nakit", renk: "#3fb950", simge: "💵", acilisKurus: 100000, referans: "", arsiv: false, sira: 1 },
      ],
      butceler: [{ kategoriId: "market", sinirKurus: 800000 }],
      duzenliler: [
        {
          id: "d-1",
          ad: "İnternet",
          kategoriId: "market",
          tur: "gider",
          kurus: 45000,
          ayinGunu: 5,
          karsiTaraf: "ISP",
          odeme: "kart",
          hesapId: "nakit",
          baslangic: "2026-01-01",
          bitis: null,
          durdu: false,
          abonelik: true,
        },
      ],
    },
    "harcama/2026-12.json": {
      ay: "2026-12",
      islemler: [
        {
          id: "h-1",
          kategoriId: "market",
          tur: "gider",
          kurus: 4500,
          tarih: "2026-12-10",
          not: "simit",
          karsiTaraf: "Fırın",
          odeme: "nakit",
          hesapId: "nakit",
          transfer: false,
        },
        {
          id: "h-2",
          kategoriId: "ulasim",
          tur: "gider",
          kurus: 2700,
          tarih: "2026-12-12",
          not: "metro",
          karsiTaraf: "İETT",
          odeme: "kart",
          hesapId: "nakit",
          transfer: false,
        },
      ],
    },
  };
}

const tempDirs: string[] = [];
function track(d: Device): Device {
  tempDirs.push(d.root);
  return d;
}

try {
  /* ------------------------------------------------------------------------ */
  console.log("mapping round-trip");
  {
    const sample = sampleDataFolder();
    const records = recordsFromFiles(sample);
    const roundTripped = filesFromRecords(records);
    check("all real-shaped Argos files round-trip deep-equal", deepEqual(roundTripped, sample));

    // Verify split arrays became file.item records and $items markers.
    check(
      "W50.json slotlar and seanslar split into file.item",
      "file.item\nW50.json#slotlar#W50-D1-09" in records &&
        "file.item\nW50.json#seanslar#s-1" in records &&
        deepEqual(records["file\nW50.json"]!.body.slotlar, { $items: ["W50-D1-09", "W50-D2-14"] }),
    );
    check(
      "non-id arrays (gunler, gunlukAliskanliklar, butceler, durumlar) stay inline",
      Array.isArray(records["file\nW50.json"]!.body.gunler) &&
        Array.isArray(records["file\nW50.json"]!.body.gunlukAliskanliklar) &&
        Array.isArray(records["file\nharcama/tanimlar.json"]!.body.butceler) &&
        Array.isArray(records["file\nhobiler/oyunlar.json"]!.body.durumlar),
    );
    check(
      "harcama/2026-12.json islemler split into file.item",
      "file.item\nharcama/2026-12.json#islemler#h-1" in records &&
        "file.item\nharcama/2026-12.json#islemler#h-2" in records,
    );

    // Non-object top-level values ($value) and empty arrays.
    const edgeFiles: Record<string, JsonValue> = {
      "list-top.json": [1, "two", { three: 3 }],
      "prim-top.json": "hello",
      "null-top.json": null,
      "empty-arr.json": { version: 1, tasks: [] },
      "dup-ids.json": { items: [{ id: "a", v: 1 }, { id: "a", v: 2 }] },
    };
    const edgeRecords = recordsFromFiles(edgeFiles);
    check(
      "non-object top-levels stored as { $value }",
      deepEqual(edgeRecords["file\nlist-top.json"]!.body, { $value: [1, "two", { three: 3 }] }) &&
        deepEqual(edgeRecords["file\nprim-top.json"]!.body, { $value: "hello" }) &&
        deepEqual(edgeRecords["file\nnull-top.json"]!.body, { $value: null }),
    );
    check(
      "empty array and duplicate-id array stay inline",
      deepEqual(edgeRecords["file\nempty-arr.json"]!.body.tasks, []) &&
        Array.isArray(edgeRecords["file\ndup-ids.json"]!.body.items),
    );
    check("edge files round-trip deep-equal", deepEqual(filesFromRecords(edgeRecords), edgeFiles));

    // Orphaned file.item appended when another device turned a split array inline.
    const orphanFiles = filesFromRecords([
      {
        collection: "file",
        recordId: "W50.json",
        body: { seanslar: [{ id: "s-1", tip: "pomodoro" }, { tip: "no-id" }] },
      },
      {
        collection: "file.item",
        recordId: "W50.json#seanslar#s-2",
        body: { id: "s-2", tip: "kronometre" },
      },
    ]);
    check(
      "orphaned file.item appended when split array became inline",
      deepEqual(orphanFiles["W50.json"], {
        seanslar: [
          { id: "s-1", tip: "pomodoro" },
          { tip: "no-id" },
          { id: "s-2", tip: "kronometre" },
        ],
      }),
    );

    // Path exclusions.
    check("synced path accepted", isSyncedPath("harcama/2026-12.json") && isSyncedPath("W50.json"));
    check("sync/ folder excluded", !isSyncedPath("sync/todoist.json") && !isSyncedPath("sync/sub/a.json"));
    check(".bak and .tmp excluded", !isSyncedPath("W50.json.bak") && !isSyncedPath("W50.json.tmp"));
    check("dot-files and dot-folders excluded", !isSyncedPath(".hidden.json") && !isSyncedPath(".git/a.json"));
    check("non-json excluded", !isSyncedPath("notes.txt") && !isSyncedPath("harcama/ekstre.csv"));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nseeding and second device bootstrap");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-seed", PC_CONFIG, server, { pageLimit: 3 }));
    const phone = track(createDevice("phone-boot", PHONE_CONFIG, server, { pageLimit: 3 }));

    const sample = sampleDataFolder();
    for (const [p, content] of Object.entries(sample)) {
      writeJson(pc.dataDir, p, content);
    }

    const r1 = await pc.client.sync(pc.config);
    check("PC seeds empty server", r1.bootstrapped === "seed" && r1.pushed > 0 && r1.written.length === 0);

    // Phone starts empty and bootstraps via paged /v1/state (pageLimit=3 forces multiple pages).
    const r2 = await phone.client.sync(phone.config);
    check("phone bootstraps from /v1/state", r2.bootstrapped === "state" && r2.pushed === 0 && r2.written.length === Object.keys(sample).length);
    check("paged /v1/state used multiple requests", server.counts.state > 1, `state calls: ${server.counts.state}`);
    check("PC and phone folders are deep-equal", deepEqual(await readAllSynced(pc.dataDir), await readAllSynced(phone.dataDir)));
    check("state file is outside data folder", !existsSync(join(pc.dataDir, "sync-state.json")) && existsSync(pc.statePath));

    // First-run merge rules: server wins on overlapping records, local-only pushed as put, nothing deleted.
    const tablet = track(createDevice("tablet-merge", PHONE_CONFIG, server, { pageLimit: 4 }));
    writeJson(tablet.dataDir, "kurallar.json", { alanlar: ["LocalOld"] });
    writeJson(tablet.dataDir, "local-only.json", { note: "only on tablet" });
    const r3 = await tablet.client.sync(tablet.config);
    check("first run pushes local-only without deleting anything", r3.bootstrapped === "state" && r3.pushed === 1 && r3.deleted.length === 0);
    check("server wins on overlapping record", deepEqual(readJson(tablet.dataDir, "kurallar.json"), sample["kurallar.json"]));
    check("local-only file survives and reaches PC", existsSync(join(tablet.dataDir, "local-only.json")));
    await pc.client.sync(pc.config);
    check("PC receives tablet's local-only file", deepEqual(readJson(pc.dataDir, "local-only.json"), { note: "only on tablet" }));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nfield-level merge and last-push-wins");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-merge", PC_CONFIG, server));
    const phone = track(createDevice("phone-merge", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "harcama/2026-12.json", sampleDataFolder()["harcama/2026-12.json"]);
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Different fields of one item edited on each side -> both kept.
    const pcMonth = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(pc.dataDir, "harcama/2026-12.json");
    pcMonth.islemler[0]!.kurus = 5200;
    writeJson(pc.dataDir, "harcama/2026-12.json", pcMonth);

    const phoneMonth = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(phone.dataDir, "harcama/2026-12.json");
    phoneMonth.islemler[0]!.not = "simit + çay";
    writeJson(phone.dataDir, "harcama/2026-12.json", phoneMonth);

    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    await pc.client.sync(pc.config);

    const pcAfter = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(pc.dataDir, "harcama/2026-12.json");
    const phoneAfter = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(phone.dataDir, "harcama/2026-12.json");
    check(
      "different fields both kept on both devices",
      pcAfter.islemler[0]!.kurus === 5200 &&
        pcAfter.islemler[0]!.not === "simit + çay" &&
        deepEqual(pcAfter, phoneAfter),
      JSON.stringify(pcAfter.islemler[0]),
    );

    // Same field edited on both sides -> later push wins on both.
    pcAfter.islemler[0]!.not = "PC note";
    writeJson(pc.dataDir, "harcama/2026-12.json", pcAfter);
    phoneAfter.islemler[0]!.not = "Phone note";
    writeJson(phone.dataDir, "harcama/2026-12.json", phoneAfter);

    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config); // later push
    await pc.client.sync(pc.config);

    const pcSame = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(pc.dataDir, "harcama/2026-12.json");
    const phoneSame = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(phone.dataDir, "harcama/2026-12.json");
    check(
      "same field: later push wins on both",
      pcSame.islemler[0]!.not === "Phone note" && deepEqual(pcSame, phoneSame),
    );

    // Field removal sends $unset (NOT null) and stays absent on both devices.
    pcSame.islemler[0]!.not = "before-remove";
    pcSame.islemler[0]!.ekstreIzi = "fp-1";
    writeJson(pc.dataDir, "harcama/2026-12.json", pcSame);
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    delete pcSame.islemler[0]!.not;
    pcSame.islemler[0]!.ekstreIzi = null;
    writeJson(pc.dataDir, "harcama/2026-12.json", pcSame);
    const pcUnsetRes = await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    const pcAfterUnset = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(pc.dataDir, "harcama/2026-12.json");
    const phoneAfterUnset = readJson<{ ay: string; islemler: Record<string, JsonValue>[] }>(phone.dataDir, "harcama/2026-12.json");
    check(
      "removed field stays absent on both devices (no rewrite on PC)",
      !("not" in pcAfterUnset.islemler[0]!) &&
        !("not" in phoneAfterUnset.islemler[0]!) &&
        pcUnsetRes.written.length === 0,
      JSON.stringify(phoneAfterUnset.islemler[0]),
    );
    check(
      "explicit null value stays null on both devices",
      pcAfterUnset.islemler[0]!.ekstreIzi === null && phoneAfterUnset.islemler[0]!.ekstreIzi === null,
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nconcurrent array additions");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-arr", PC_CONFIG, server));
    const phone = track(createDevice("phone-arr", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [{ id: "t-1", title: "Initial" }],
    });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Both devices add items offline to the same array.
    writeJson(pc.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [
        { id: "t-1", title: "Initial" },
        { id: "t-pc-b", title: "PC B" },
        { id: "t-pc-a", title: "PC A" },
      ],
    });
    writeJson(phone.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [
        { id: "t-1", title: "Initial" },
        { id: "t-ph-1", title: "Phone 1" },
      ],
    });

    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    await pc.client.sync(pc.config);

    const pcTasks = readJson<{ version: number; tasks: { id: string; title: string }[] }>(pc.dataDir, "tasks/tasks.json");
    const phoneTasks = readJson<{ version: number; tasks: { id: string; title: string }[] }>(phone.dataDir, "tasks/tasks.json");
    const expectedIds = ["t-1", "t-ph-1", "t-pc-a", "t-pc-b"];
    check(
      "both devices have all added items in the exact same deterministic order",
      deepEqual(pcTasks, phoneTasks) && deepEqual(pcTasks.tasks.map((t) => t.id), expectedIds),
      JSON.stringify(pcTasks.tasks.map((t) => t.id)),
    );

    // Subsequent cycle with no edits must push nothing and write nothing.
    const quietPc = await pc.client.sync(pc.config);
    const quietPhone = await phone.client.sync(phone.config);
    check(
      "no echo pushes or writes after concurrent array merge",
      quietPc.pushed === 0 && quietPc.written.length === 0 && quietPhone.pushed === 0 && quietPhone.written.length === 0,
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\ndelete vs patch");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-del", PC_CONFIG, server));
    const phone = track(createDevice("phone-del", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [
        { id: "t-1", title: "Keep" },
        { id: "t-2", title: "Delete me" },
      ],
    });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // PC deletes t-2, phone patches t-2 (delete pushed BEFORE patch -> delete wins).
    writeJson(pc.dataDir, "tasks/tasks.json", { version: 1, tasks: [{ id: "t-1", title: "Keep" }] });
    writeJson(phone.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [
        { id: "t-1", title: "Keep" },
        { id: "t-2", title: "Edited on phone" },
      ],
    });

    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    await pc.client.sync(pc.config);

    const pcTasks = readJson<{ version: number; tasks: { id: string }[] }>(pc.dataDir, "tasks/tasks.json");
    const phoneTasks = readJson<{ version: number; tasks: { id: string }[] }>(phone.dataDir, "tasks/tasks.json");
    check(
      "delete before patch: item stays deleted on both",
      deepEqual(pcTasks, phoneTasks) && deepEqual(pcTasks.tasks.map((t) => t.id), ["t-1"]),
    );

    // Also test patch pushed BEFORE delete -> delete wins too.
    writeJson(pc.dataDir, "tasks/tasks.json", { version: 1, tasks: [{ id: "t-1", title: "Edited" }] });
    writeJson(phone.dataDir, "tasks/tasks.json", { version: 1, tasks: [] });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    await pc.client.sync(pc.config);
    const pcEmpty = readJson<{ version: number; tasks: { id: string }[] }>(pc.dataDir, "tasks/tasks.json");
    const phoneEmpty = readJson<{ version: number; tasks: { id: string }[] }>(phone.dataDir, "tasks/tasks.json");
    check("patch before delete: item stays deleted on both", pcEmpty.tasks.length === 0 && deepEqual(pcEmpty, phoneEmpty));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\ntransaction move across months and file deletion");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-move", PC_CONFIG, server));
    const phone = track(createDevice("phone-move", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "harcama/2026-11.json", {
      ay: "2026-11",
      islemler: [{ id: "h-move", kurus: 9900, tarih: "2026-11-30", not: "kira" }],
    });
    writeJson(pc.dataDir, "W49.json", { hafta: 49, yil: 2026, baslik: "old", gunler: [], slotlar: [] });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Move transaction h-move from 2026-11 to 2026-12, and delete W49.json on PC.
    writeJson(pc.dataDir, "harcama/2026-11.json", { ay: "2026-11", islemler: [] });
    writeJson(pc.dataDir, "harcama/2026-12.json", {
      ay: "2026-12",
      islemler: [{ id: "h-move", kurus: 9900, tarih: "2026-12-01", not: "kira" }],
    });
    rmSync(join(pc.dataDir, "W49.json"));

    await pc.client.sync(pc.config);
    const rPhone = await phone.client.sync(phone.config);

    const phNov = readJson<{ islemler: { id: string }[] }>(phone.dataDir, "harcama/2026-11.json");
    const phDec = readJson<{ islemler: { id: string; tarih: string }[] }>(phone.dataDir, "harcama/2026-12.json");
    check(
      "transaction moved from 2026-11 to 2026-12 on phone",
      phNov.islemler.length === 0 && phDec.islemler.length === 1 && phDec.islemler[0]!.id === "h-move" && phDec.islemler[0]!.tarih === "2026-12-01",
    );
    check(
      "deleted file on PC is deleted on phone (with .bak)",
      !existsSync(join(phone.dataDir, "W49.json")) &&
        existsSync(join(phone.dataDir, "W49.json.bak")) &&
        rPhone.deleted.includes("W49.json"),
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nlost push answer (deduplicated retry)");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-lost", PC_CONFIG, server));
    const phone = track(createDevice("phone-lost", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"] });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Edit on PC, then drop the HTTP answer AFTER the server already persisted the push!
    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez", "Spor"] });
    const headBefore = server.store.head();
    let droppedOnce = false;
    server.hook = (method, path, handle) => {
      if (!droppedOnce && method === "POST" && path === "/v1/push") {
        droppedOnce = true;
        handle!(); // Server stores the ops!
        throw new Error("socket hang up"); // Client never sees the response!
      }
      return null;
    };

    let caught: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      caught = e;
    }
    server.hook = null;

    const headAfterDrop = server.store.head();
    check("lost push throws retryable SyncError", caught instanceof SyncError && caught.retryable);
    check("server actually stored the op despite lost response", headAfterDrop === headBefore + 1);
    check("outbox still holds the unanswered op", pc.client.getPendingCount() === 1);

    // Retry: must resend same opId, server deduplicates (head does NOT advance!).
    const retryRes = await pc.client.sync(pc.config);
    check("retry succeeds and drains outbox", retryRes.pendingOutbox === 0 && retryRes.pushed === 1);
    check("server did not duplicate the op", server.store.head() === headAfterDrop);

    await phone.client.sync(phone.config);
    check("phone gets the update cleanly", deepEqual(readJson(phone.dataDir, "kurallar.json"), { alanlar: ["Tez", "Spor"] }));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\noffline edits survive restart");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-offline", PC_CONFIG, server));
    const phone = track(createDevice("phone-offline", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "hatirla.json", { maddeler: [{ id: "m1", metin: "ilk" }] });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Go offline and make two edits across a failed sync cycle.
    server.hook = () => {
      throw new Error("ECONNREFUSED");
    };
    writeJson(pc.dataDir, "hatirla.json", {
      maddeler: [
        { id: "m1", metin: "ilk" },
        { id: "m2", metin: "çevrimdışı 1" },
      ],
    });
    let offlineErr: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      offlineErr = e;
    }
    check("offline cycle fails with network error", offlineErr instanceof SyncError && offlineErr.retryable);

    // Make a second edit while still offline, then simulate full app restart (new SyncClient instance).
    writeJson(pc.dataDir, "hatirla.json", {
      maddeler: [
        { id: "m1", metin: "ilk" },
        { id: "m2", metin: "çevrimdışı 1" },
        { id: "m3", metin: "çevrimdışı 2" },
      ],
    });

    server.hook = null;
    pc.recreate(); // Fresh SyncClient loading sync-state.json from disk!
    const afterRestart = await pc.client.sync(pc.config);
    check("restarted client flushes persisted outbox and new edit", afterRestart.pushed >= 2 && afterRestart.pendingOutbox === 0);

    await phone.client.sync(phone.config);
    check(
      "phone receives all offline edits made before restart",
      deepEqual(readJson(pc.dataDir, "hatirla.json"), readJson(phone.dataDir, "hatirla.json")) &&
        readJson<{ maddeler: { id: string }[] }>(phone.dataDir, "hatirla.json").maddeler.length === 3,
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nwrite conflict and 'never diff against server' rule");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-conflict", PC_CONFIG, server));
    const phone = track(createDevice("phone-conflict", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [{ id: "t-1", title: "Base", note: "orig" }],
    });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Phone adds t-remote and edits t-1.note remotely.
    writeJson(phone.dataDir, "tasks/tasks.json", {
      version: 1,
      tasks: [
        { id: "t-1", title: "Base", note: "remote-note" },
        { id: "t-remote", title: "From phone", note: "" },
      ],
    });
    await phone.client.sync(phone.config);

    // On PC, simulate an external editor modifying tasks/tasks.json AFTER Step 1 read
    // and BEFORE Step 6 write -> causes a conditional write conflict!
    const realStore = createNodeFileStore(pc.dataDir);
    let injectedConflict = false;
    const conflictingStore: FileStore = {
      list: () => realStore.list(),
      read: (p) => realStore.read(p),
      delete: (p, v) => realStore.delete(p, v),
      write: async (p, content, expectedVersion) => {
        if (!injectedConflict && p === "tasks/tasks.json") {
          injectedConflict = true;
          // External writer edits t-1.title and adds t-local right before our write lands!
          // Bump mtime explicitly by waiting 25ms or writing through realStore.
          await new Promise((r) => setTimeout(r, 25));
          writeJson(pc.dataDir, "tasks/tasks.json", {
            version: 1,
            tasks: [
              { id: "t-1", title: "Local title", note: "orig" },
              { id: "t-local", title: "From PC", note: "" },
            ],
          });
        }
        return realStore.write(p, content, expectedVersion);
      },
    };

    pc.recreate({ fileStore: conflictingStore });
    const c1 = await pc.client.sync(pc.config);
    check("write conflict detected and file skipped", c1.conflicts.includes("tasks/tasks.json") && c1.written.length === 0);

    // CRITICAL CHECK ("never diff against server"):
    // Now PC has pulled t-remote and t-1.note="remote-note" into `server`,
    // yet NEITHER was written to disk (disk still only has t-1 with local title + t-local).
    // On the next cycle, PC MUST diff against `base` (NOT `server`!), so:
    // - t-remote must NOT be turned into a delete op!
    // - t-1.note="orig" must NOT overwrite t-1.note="remote-note"!
    const c2 = await pc.client.sync(pc.config);
    check("next cycle succeeds without conflict", c2.conflicts.length === 0 && c2.written.includes("tasks/tasks.json"));

    await phone.client.sync(phone.config);

    const pcFinal = readJson<{ version: number; tasks: { id: string; title: string; note: string }[] }>(
      pc.dataDir,
      "tasks/tasks.json",
    );
    const phoneFinal = readJson<{ version: number; tasks: { id: string; title: string; note: string }[] }>(
      phone.dataDir,
      "tasks/tasks.json",
    );
    const t1 = pcFinal.tasks.find((t) => t.id === "t-1");
    const hasRemote = pcFinal.tasks.some((t) => t.id === "t-remote");
    const hasLocal = pcFinal.tasks.some((t) => t.id === "t-local");
    check(
      "remote item was NOT deleted and both local+remote field edits survived",
      hasRemote && hasLocal && t1?.title === "Local title" && t1?.note === "remote-note",
      JSON.stringify(pcFinal.tasks),
    );
    check("both devices converged deep-equal after conflict", deepEqual(pcFinal, phoneFinal));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\n410 resync_required (re-bootstrap, outbox kept)");
  {
    const server = createServerHarness();
    const DAY = 24 * 60 * 60 * 1000;
    const pc = track(createDevice("pc-410", PC_CONFIG, server, { pageLimit: 2 }));
    const phone = track(createDevice("phone-410", PHONE_CONFIG, server, { pageLimit: 2 }));

    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"], v: 1 });
    writeJson(pc.dataDir, "old.json", { deleteMe: true });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Phone goes offline and makes a local edit (captured into outbox when offline sync fails).
    writeJson(phone.dataDir, "phone-offline.json", { kept: "across-410" });
    server.hook = () => {
      throw new Error("offline");
    };
    try {
      await phone.client.sync(phone.config);
    } catch {
      // expected
    }
    server.hook = null;
    check("phone has pending outbox before 410", phone.client.getPendingCount() === 1);

    // Meanwhile on PC: edit kurallar.json, delete old.json, advance time > 180 days, compact!
    server.nowMs += 1 * DAY;
    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez", "Spor"], v: 2 });
    rmSync(join(pc.dataDir, "old.json"));
    await pc.client.sync(pc.config);

    server.nowMs += 200 * DAY;
    writeJson(pc.dataDir, "fresh.json", { day: 200 });
    await pc.client.sync(pc.config);

    const compacted = server.store.compact(server.nowMs, 180 * DAY);
    check("server compacted past phone cursor", compacted.dropped > 0 && compacted.floor > 2);

    // Phone comes online: pushes its outbox, hits 410 on pull, re-bootstraps from /v1/state!
    const res = await phone.client.sync(phone.config);
    check("phone detected 410 and resynced", res.resynced && res.pendingOutbox === 0);
    check("compacted remote deletion removed old.json on phone", !existsSync(join(phone.dataDir, "old.json")));
    check("phone received fresh.json and updated kurallar.json", deepEqual(readJson(phone.dataDir, "fresh.json"), { day: 200 }));
    check("phone's outbox file survived 410", deepEqual(readJson(phone.dataDir, "phone-offline.json"), { kept: "across-410" }));

    await pc.client.sync(pc.config);
    check("PC and phone are deep-equal after 410 resync", deepEqual(await readAllSynced(pc.dataDir), await readAllSynced(phone.dataDir)));
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nno-op cycle writes no file and sends no push");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-noop", PC_CONFIG, server));
    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"] });
    await pc.client.sync(pc.config);

    let writes = 0;
    let deletes = 0;
    const real = createNodeFileStore(pc.dataDir);
    pc.recreate({
      fileStore: {
        list: () => real.list(),
        read: (p) => real.read(p),
        write: (p, c, v) => {
          writes++;
          return real.write(p, c, v);
        },
        delete: (p, v) => {
          deletes++;
          return real.delete(p, v);
        },
      },
    });

    const pushesBefore = server.counts.push;
    const r = await pc.client.sync(pc.config);
    check(
      "no-op cycle: 0 pushes, 0 writes, 0 deletes",
      server.counts.push === pushesBefore && writes === 0 && deletes === 0 && r.captured === 0 && r.pulled === 0,
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nexcluded files are never read or written");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-excl", PC_CONFIG, server));
    const phone = track(createDevice("phone-excl", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"] });
    // Excluded files in PC's data folder:
    writeJson(pc.dataDir, "sync/todoist.json", { secretMirror: true });
    writeJson(pc.dataDir, ".hidden.json", { secret: true });
    writeJson(pc.dataDir, ".git/config.json", { git: true });
    writeFileSync(join(pc.dataDir, "kurallar.json.bak"), "{corrupt-not-json", "utf8");
    writeFileSync(join(pc.dataDir, "kurallar.json.tmp"), "{corrupt-not-json", "utf8");
    writeFileSync(join(pc.dataDir, "notes.txt"), "not json", "utf8");

    const readPaths: string[] = [];
    const realPc = createNodeFileStore(pc.dataDir);
    pc.recreate({
      fileStore: {
        list: () => realPc.list(),
        read: (p) => {
          readPaths.push(p);
          return realPc.read(p);
        },
        write: (p, c, v) => realPc.write(p, c, v),
        delete: (p, v) => realPc.delete(p, v),
      },
    });

    await pc.client.sync(pc.config);
    check("only kurallar.json was read", deepEqual(readPaths, ["kurallar.json"]), JSON.stringify(readPaths));

    // Even if a rogue server had a record for an excluded path, client never writes it.
    server.store.push(
      "rogue",
      [
        {
          opId: randomUUID(),
          collection: "file",
          recordId: "sync/todoist.json",
          kind: "put",
          body: { injected: true },
          clientTime: "2026-12-17T10:00:00.000Z",
        },
      ],
      server.nowMs,
    );

    await phone.client.sync(phone.config);
    check(
      "phone never writes excluded paths",
      !existsSync(join(phone.dataDir, "sync", "todoist.json")) &&
        !existsSync(join(phone.dataDir, ".hidden.json")) &&
        !existsSync(join(phone.dataDir, "notes.txt")),
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nbatching, serialization, and backoff");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-batch", PC_CONFIG, server));

    // > 500 ops in one seed (520 items + 1 file = 521 ops -> must split into 2 pushes).
    const manyItems = Array.from({ length: 520 }, (_, i) => ({
      id: `item-${String(i).padStart(4, "0")}`,
      v: i,
    }));
    writeJson(pc.dataDir, "tasks/tasks.json", { version: 1, tasks: manyItems });

    const r = await pc.client.sync(pc.config);
    check("521 ops pushed in 2 batches", r.pushed === 521 && server.counts.push === 2, `pushes=${server.counts.push}`);

    // Byte-limit batching check: 10 ops of ~150 KB each must stay under 1 MB per batch.
    const bigOps: OpInput[] = Array.from({ length: 10 }, (_, i) => ({
      opId: `big-${i}`,
      collection: "file",
      recordId: `f${i}.json`,
      kind: "put",
      body: { s: "x".repeat(150_000) },
      clientTime: "2026-12-17T10:00:00.000Z",
    }));
    const batch = nextPushBatch(bigOps);
    const batchBytes = new TextEncoder().encode(JSON.stringify({ ops: batch })).byteLength;
    check("byte-limit batch stays under 1 MB", batch.length === 6 && batchBytes <= LIMITS.pushBytes, `len=${batch.length} bytes=${batchBytes}`);

    // Strict serialization: two concurrent sync() calls never overlap.
    let active = 0;
    let maxActive = 0;
    const slowFetch: FetchLike = async (input, init) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        return await server.fetch(input, init);
      } finally {
        active--;
      }
    };
    pc.recreate({ fetch: slowFetch });
    await Promise.all([pc.client.sync(pc.config), pc.client.sync(pc.config)]);
    check("concurrent sync calls are strictly serialized", maxActive === 1, `maxActive=${maxActive}`);

    // Exponential backoff capped at 10 minutes.
    check(
      "backoff doubles and caps at 10 min",
      backoffDelayMs(1) === 30_000 &&
        backoffDelayMs(2) === 60_000 &&
        backoffDelayMs(3) === 120_000 &&
        backoffDelayMs(6) === 600_000 &&
        backoffDelayMs(20) === 600_000,
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\ndata folder change guard, missing root retry, and reset recovery");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-root", PC_CONFIG, server));
    const phone = track(createDevice("phone-root", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"] });
    writeJson(pc.dataDir, "W50.json", { hafta: 50, yil: 2026, baslik: "ok", gunler: [], slotlar: [] });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // 1) A non-existent fallback path (config temporarily unreadable after install)
    //    must fail with retryable `root_unavailable`, NOT halt with `root_changed`.
    const missingDir = join(tmpdir(), `argos-sync-missing-${randomUUID()}`);
    const pushesBeforeMissing = server.counts.push;
    pc.recreate({
      fileStore: createNodeFileStore(missingDir),
      getRootId: () => missingDir,
    });
    let missingErr: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      missingErr = e;
    }
    check(
      "non-existent fallback root is retryable root_unavailable (no halt, no push)",
      missingErr instanceof SyncError &&
        missingErr.code === "root_unavailable" &&
        missingErr.retryable &&
        server.counts.push === pushesBeforeMissing,
    );

    // Returning to the real folder on the next poll recovers seamlessly.
    pc.recreate();
    const recovered = await pc.client.sync(pc.config);
    check("next poll recovers once real dataDir resolves again", recovered.pushed === 0);

    // Queue an unpushed offline edit on PC before switching to a different existing folder.
    writeJson(pc.dataDir, "offline-before-switch.json", { kept: true });
    server.hook = () => {
      throw new Error("offline");
    };
    try {
      await pc.client.sync(pc.config);
    } catch {
      // expected
    }
    server.hook = null;
    check("unpushed edit is in outbox before folder switch", pc.client.getPendingCount() === 1);

    // 2) Switching to a DIFFERENT folder that actually exists halts with `root_changed`.
    const otherDir = mkdtempSync(join(tmpdir(), "argos-sync-other-"));
    tempDirs.push(otherDir);
    writeJson(otherDir, "new-folder-only.json", { local: 1 });
    const pushesBefore = server.counts.push;
    pc.recreate({
      fileStore: createNodeFileStore(otherDir),
      getRootId: () => otherDir,
    });

    let err: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      err = e;
    }
    check(
      "existing different data folder halts with root_changed carrying old and new roots",
      err instanceof SyncError &&
        err.code === "root_changed" &&
        !err.retryable &&
        err.details?.previousRoot === pc.dataDir &&
        err.details?.currentRoot === otherDir &&
        server.counts.push === pushesBefore,
    );

    // 3) User chooses "Bu klasörle yeniden eşitle" (resetState: true):
    //    pushes the preserved outbox first, runs first-run merge on new folder without deleting anything.
    const resetRes = await pc.client.sync(pc.config, { resetState: true });
    check(
      "resetState pushes preserved outbox, bootstraps new folder, keeps local-only file",
      resetRes.bootstrapped === "state" &&
        resetRes.pendingOutbox === 0 &&
        existsSync(join(otherDir, "kurallar.json")) &&
        existsSync(join(otherDir, "W50.json")) &&
        existsSync(join(otherDir, "offline-before-switch.json")) &&
        existsSync(join(otherDir, "new-folder-only.json")),
    );
    // Subsequent normal cycle on the new folder succeeds without halting.
    const nextOnNew = await pc.client.sync(pc.config);
    check("normal cycle succeeds on new folder after reset", nextOnNew.pushed === 0);

    await phone.client.sync(phone.config);
    check(
      "phone receives both preserved outbox edit and new-folder-only file",
      deepEqual(readJson(phone.dataDir, "offline-before-switch.json"), { kept: true }) &&
        deepEqual(readJson(phone.dataDir, "new-folder-only.json"), { local: 1 }),
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\nmass deletion guard and halt recovery (allow-once + restore)");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-mass", PC_CONFIG, server));
    const phone = track(createDevice("phone-mass", PHONE_CONFIG, server));

    for (let i = 0; i < 10; i++) {
      writeJson(pc.dataDir, `f${i}.json`, { i });
    }
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Deleting 4 of 10 files (40% > 25%) must be blocked before touching outbox.
    for (let i = 0; i < 4; i++) rmSync(join(pc.dataDir, `f${i}.json`));
    const pushesBefore = server.counts.push;
    let ratioErr: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      ratioErr = e;
    }
    check(
      "ratio guard blocks deleting >25% of files, keeps outbox empty, and carries blockedPaths",
      ratioErr instanceof SyncError &&
        ratioErr.code === "mass_delete_blocked" &&
        deepEqual(ratioErr.details?.blockedPaths, ["f0.json", "f1.json", "f2.json", "f3.json"]) &&
        server.counts.push === pushesBefore &&
        pc.client.getPendingCount() === 0,
    );

    // If an extra file (f4.json) disappears between the halt and the confirmation,
    // confirming only f0..f3 MUST halt again with the updated 5-file list!
    rmSync(join(pc.dataDir, "f4.json"));
    let expandedErr: unknown = null;
    try {
      await pc.client.sync(pc.config, {
        allowMassDelete: { paths: ["f0.json", "f1.json", "f2.json", "f3.json"] },
      });
    } catch (e) {
      expandedErr = e;
    }
    check(
      "larger delete set than confirmed halts again with the updated blockedPaths",
      expandedErr instanceof SyncError &&
        expandedErr.code === "mass_delete_blocked" &&
        deepEqual(expandedErr.details?.blockedPaths, ["f0.json", "f1.json", "f2.json", "f3.json", "f4.json"]) &&
        server.counts.push === pushesBefore &&
        pc.client.getPendingCount() === 0,
    );

    // Recovery A ("Silmeleri gönder"): confirming the exact set lets those deletes through.
    const allowedRes = await pc.client.sync(pc.config, {
      allowMassDelete: { paths: ["f0.json", "f1.json", "f2.json", "f3.json", "f4.json"] },
    });
    await phone.client.sync(phone.config);
    check(
      "allowMassDelete permits the exact confirmed set and syncs them to phone",
      allowedRes.pushed === 5 &&
        !existsSync(join(phone.dataDir, "f0.json")) &&
        !existsSync(join(phone.dataDir, "f4.json")) &&
        existsSync(join(phone.dataDir, "f5.json")),
    );

    // Guard is active again on subsequent cycles; test Recovery B ("Sunucudan geri yükle")
    // with an unpushed edit in outbox!
    writeJson(pc.dataDir, "f9.json", { i: 9, editedOffline: true });
    server.hook = () => {
      throw new Error("offline");
    };
    try {
      await pc.client.sync(pc.config);
    } catch {
      // expected
    }
    server.hook = null;
    check("offline edit sits in outbox before mass delete", pc.client.getPendingCount() === 1);

    // Now 3 of the remaining 5 files (60% > 25%) vanish locally!
    for (let i = 5; i < 8; i++) rmSync(join(pc.dataDir, `f${i}.json`));
    let secondErr: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      secondErr = e;
    }
    check(
      "mass-delete guard is active again after allowMassDelete",
      secondErr instanceof SyncError && secondErr.code === "mass_delete_blocked" && pc.client.getPendingCount() === 1,
    );

    // User chooses "Sunucudan geri yükle" (resetState: true):
    // pushes the preserved outbox edit (f9.json) AND restores f5..f7 from the server!
    const restoreRes = await pc.client.sync(pc.config, { resetState: true });
    await phone.client.sync(phone.config);
    check(
      "restore-from-server pushes preserved outbox and brings missing files back",
      restoreRes.bootstrapped === "state" &&
        restoreRes.pendingOutbox === 0 &&
        existsSync(join(pc.dataDir, "f5.json")) &&
        existsSync(join(pc.dataDir, "f6.json")) &&
        existsSync(join(pc.dataDir, "f7.json")) &&
        deepEqual(readJson(pc.dataDir, "f9.json"), { i: 9, editedOffline: true }) &&
        deepEqual(readJson(phone.dataDir, "f9.json"), { i: 9, editedOffline: true }),
    );

    // Count guard (override maxFiles=3, maxRatio=0.9 to test absolute count limit).
    pc.recreate({ massDeleteGuard: { maxFiles: 3, maxRatio: 0.9, minDeletedFiles: 3 } });
    for (let i = 5; i < 9; i++) rmSync(join(pc.dataDir, `f${i}.json`)); // 4 > 3
    let countErr: unknown = null;
    try {
      await pc.client.sync(pc.config);
    } catch (e) {
      countErr = e;
    }
    check(
      "count guard blocks deleting > maxFiles even under ratio and carries blockedPaths",
      countErr instanceof SyncError &&
        countErr.code === "mass_delete_blocked" &&
        deepEqual(countErr.details?.blockedPaths, ["f5.json", "f6.json", "f7.json", "f8.json"]) &&
        pc.client.getPendingCount() === 0,
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\npre-outbox validateOp and 4xx push quarantine");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-val", PC_CONFIG, server));
    const phone = track(createDevice("phone-val", PHONE_CONFIG, server));

    // Seed with one valid file and one oversized file (>256 KB body, fails validateOp).
    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"] });
    writeJson(pc.dataDir, "huge.json", { blob: "x".repeat(270_000) });

    const r1 = await pc.client.sync(pc.config);
    check(
      "oversized file is skipped by validateOp while valid files seed",
      r1.skipped.length === 1 &&
        r1.skipped[0]!.path === "huge.json" &&
        r1.pushed === 1 &&
        r1.pendingOutbox === 0,
      JSON.stringify(r1.skipped),
    );
    await phone.client.sync(phone.config);
    check(
      "phone receives valid file and not oversized file",
      existsSync(join(phone.dataDir, "kurallar.json")) && !existsSync(join(phone.dataDir, "huge.json")),
    );

    // Phone edits kurallar.json while huge.json is still oversized on PC -> PC still syncs kurallar.json.
    writeJson(phone.dataDir, "kurallar.json", { alanlar: ["Tez", "Spor"] });
    await phone.client.sync(phone.config);
    const r2 = await pc.client.sync(pc.config);
    check(
      "PC still pulls remote changes while oversized file stays skipped",
      r2.skipped.some((s) => s.path === "huge.json") &&
        deepEqual(readJson(pc.dataDir, "kurallar.json"), { alanlar: ["Tez", "Spor"] }),
    );

    // Shrink huge.json below 256 KB -> syncs cleanly now.
    writeJson(pc.dataDir, "huge.json", { blob: "small" });
    const r3 = await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    check(
      "repaired oversized file syncs on next cycle",
      r3.skipped.length === 0 && deepEqual(readJson(phone.dataDir, "huge.json"), { blob: "small" }),
    );

    // Simulate a server-side 400 on one op inside a multi-op push batch:
    // bad.json (already synced as { x: 1 }) is edited to { x: 2 }; server rejects
    // it with 400. bad.json must be quarantined and skipped (NOT reverted to
    // { x: 1 } on this cycle OR the next!), while good.json pushes and
    // remote.json pulls. Once bad.json is edited again, it syncs normally.
    writeJson(pc.dataDir, "bad.json", { x: 1 });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    writeJson(phone.dataDir, "remote.json", { from: "phone" });
    await phone.client.sync(phone.config);
    await new Promise((r) => setTimeout(r, 25));
    writeJson(pc.dataDir, "bad.json", { x: 2 });
    writeJson(pc.dataDir, "good.json", { y: 2 });

    server.hook = (method, path, _after, bodyText) => {
      if (method === "POST" && path === "/v1/push" && bodyText?.includes("bad.json")) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "bad_request", message: "simulated rejection" }),
        };
      }
      return null;
    };

    const r4 = await pc.client.sync(pc.config);
    server.hook = null;
    check(
      "400 quarantines bad op, skips bad.json without reverting, pushes valid ops, and pulls remote",
      r4.rejected.length === 1 &&
        r4.rejected[0]!.path === "bad.json" &&
        r4.skipped.some((s) => s.path === "bad.json") &&
        r4.pushed === 1 &&
        r4.pendingOutbox === 0 &&
        deepEqual(readJson(pc.dataDir, "bad.json"), { x: 2 }) &&
        deepEqual(readJson(pc.dataDir, "remote.json"), { from: "phone" }),
      JSON.stringify({ rejected: r4.rejected, skipped: r4.skipped, bad: readJson(pc.dataDir, "bad.json") }),
    );

    // Next cycle with bad.json untouched: still skipped, still NOT reverted to { x: 1 }, no push.
    const r5 = await pc.client.sync(pc.config);
    check(
      "quarantined file stays skipped on next cycle and is NOT overwritten with server copy",
      r5.skipped.some((s) => s.path === "bad.json") &&
        r5.pushed === 0 &&
        deepEqual(readJson(pc.dataDir, "bad.json"), { x: 2 }),
    );

    await phone.client.sync(phone.config);
    check(
      "good.json reached phone while bad.json stayed at { x: 1 } on phone",
      deepEqual(readJson(phone.dataDir, "good.json"), { y: 2 }) &&
        deepEqual(readJson(phone.dataDir, "bad.json"), { x: 1 }),
    );

    // Once user edits bad.json on PC, it un-quarantines and syncs cleanly.
    await new Promise((r) => setTimeout(r, 25));
    writeJson(pc.dataDir, "bad.json", { x: 3 });
    const r6 = await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    check(
      "edited quarantined file un-quarantines and syncs to phone",
      r6.skipped.length === 0 && deepEqual(readJson(phone.dataDir, "bad.json"), { x: 3 }),
    );
  }

  /* ------------------------------------------------------------------------ */
  console.log("\ncorrupt file skipped without stalling other files");
  {
    const server = createServerHarness();
    const pc = track(createDevice("pc-corrupt", PC_CONFIG, server));
    const phone = track(createDevice("phone-corrupt", PHONE_CONFIG, server));

    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez"] });
    writeJson(pc.dataDir, "bozuk.json", { ok: true, v: 1 });
    await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);

    // Corrupt bozuk.json on PC, edit kurallar.json on PC, and edit bozuk.json + add hatirla.json on phone.
    writeFileSync(join(pc.dataDir, "bozuk.json"), "{not valid json", "utf8");
    writeJson(pc.dataDir, "kurallar.json", { alanlar: ["Tez", "Müzik"] });
    writeJson(phone.dataDir, "bozuk.json", { ok: true, v: 2 });
    writeJson(phone.dataDir, "hatirla.json", { maddeler: [{ id: "m1", metin: "selam" }] });
    await phone.client.sync(phone.config);

    const r1 = await pc.client.sync(pc.config);
    check(
      "corrupt file is skipped while other files push and pull",
      r1.skipped.length === 1 &&
        r1.skipped[0]!.path === "bozuk.json" &&
        deepEqual(readJson(pc.dataDir, "hatirla.json"), { maddeler: [{ id: "m1", metin: "selam" }] }) &&
        readFileSync(join(pc.dataDir, "bozuk.json"), "utf8") === "{not valid json",
    );

    // Server must NOT have deleted bozuk.json!
    await phone.client.sync(phone.config);
    check(
      "corrupt file was NOT deleted on server and phone got kurallar.json",
      deepEqual(readJson(phone.dataDir, "bozuk.json"), { ok: true, v: 2 }) &&
        deepEqual(readJson(phone.dataDir, "kurallar.json"), { alanlar: ["Tez", "Müzik"] }),
    );

    // Once user repairs bozuk.json on PC, it resumes syncing cleanly.
    writeJson(pc.dataDir, "bozuk.json", { ok: true, v: 1, fixed: true });
    const r2 = await pc.client.sync(pc.config);
    await phone.client.sync(phone.config);
    check(
      "repaired file resumes syncing cleanly without losing remote v:2",
      r2.skipped.length === 0 &&
        deepEqual(readJson(pc.dataDir, "bozuk.json"), { ok: true, v: 2, fixed: true }) &&
        deepEqual(readJson(phone.dataDir, "bozuk.json"), { ok: true, v: 2, fixed: true }),
      JSON.stringify(readJson(pc.dataDir, "bozuk.json")),
    );
  }
} finally {
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
