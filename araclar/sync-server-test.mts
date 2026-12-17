/**
 * Sync server test: `node araclar/sync-server-test.mts`
 *
 * Runs the server's storage (`sync/src/core.ts`) on `node:sqlite` in memory,
 * the protocol's validation and `applyOp`, and the token check. No network,
 * no Cloudflare.
 */

import { DatabaseSync } from "node:sqlite";
import { deviceFor } from "../sync/src/auth.ts";
import { ResyncRequired, SyncStore, type Sql } from "../sync/src/core.ts";
import {
  applyOp,
  validateOp,
  validatePush,
  type JsonObject,
  type OpInput,
  type RecordState,
} from "../src/ortak/sync-protocol.ts";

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
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  let depth = 0;
  return {
    all: <T,>(query: string, ...params: (string | number | null)[]) => db.prepare(query).all(...params) as T[],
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

let n = 0;
const T = "2026-12-17T10:00:00.000Z";
const put = (collection: string, recordId: string, body: JsonObject): OpInput => ({
  opId: `op-${++n}`,
  collection,
  recordId,
  kind: "put",
  body,
  clientTime: T,
});
const patch = (collection: string, recordId: string, body: JsonObject): OpInput => ({
  opId: `op-${++n}`,
  collection,
  recordId,
  kind: "patch",
  body,
  clientTime: T,
});
const del = (collection: string, recordId: string): OpInput => ({
  opId: `op-${++n}`,
  collection,
  recordId,
  kind: "delete",
  clientTime: T,
});

const record = (s: SyncStore, collection: string, recordId: string): RecordState | undefined => {
  let after: string | undefined;
  for (;;) {
    const page = s.state({ after, limit: 1000 });
    const r = page.records.find((x) => x.collection === collection && x.recordId === recordId);
    if (r || !page.next) return r;
    after = page.next;
  }
};

console.log("validation");
{
  check("a put is valid", validateOp(put("harcama.islem", "a", { kurus: 100 })) === null);
  check("a delete is valid", validateOp(del("harcama.islem", "a")) === null);
  check("unknown kind", validateOp({ ...put("x", "a", {}), kind: "merge" }) !== null);
  check("collection with uppercase", validateOp(put("Harcama.islem", "a", { a: 1 })) !== null);
  check("collection with a trailing dot", validateOp(put("harcama.", "a", { a: 1 })) !== null);
  check("collection with underscore", validateOp(put("hobi_liste.oyun", "a", { a: 1 })) === null);
  check("recordId with a newline", validateOp(put("x", "a\nb", { a: 1 })) !== null);
  check("empty recordId", validateOp(put("x", "", { a: 1 })) !== null);
  check("put without body", validateOp({ ...put("x", "a", {}), body: undefined }) !== null);
  check("body as array", validateOp({ ...put("x", "a", {}), body: [1] }) !== null);
  check("delete with body", validateOp({ ...del("x", "a"), body: { a: 1 } }) !== null);
  check("empty patch", validateOp(patch("x", "a", {})) !== null);
  check("patch with only $unset", validateOp(patch("x", "a", { $unset: ["not"] })) === null);
  check("patch with an empty $unset", validateOp(patch("x", "a", { $unset: [] })) !== null);
  check("$unset not an array", validateOp(patch("x", "a", { $unset: "not" })) !== null);
  check("$unset with a non-string", validateOp(patch("x", "a", { $unset: [1] })) !== null);
  check("$unset with an empty name", validateOp(patch("x", "a", { $unset: [""] })) !== null);
  check("$unset repeating a name", validateOp(patch("x", "a", { $unset: ["a", "a"] })) !== null);
  check("a field both set and unset", validateOp(patch("x", "a", { not: "x", $unset: ["not"] })) !== null);
  check("$unset naming itself", validateOp(patch("x", "a", { $unset: ["$unset"] })) !== null);
  check("$unset of a name on Object.prototype", validateOp(patch("x", "a", { $unset: ["toString"] })) === null);
  check("$unset on a put", validateOp(put("x", "a", { a: 1, $unset: ["b"] })) !== null);
  check("bad clientTime", validateOp({ ...put("x", "a", { a: 1 }), clientTime: "yesterday" }) !== null);
  check("body over 256 KB", validateOp(put("x", "a", { s: "x".repeat(257_000) })) !== null);
  check("body under 256 KB", validateOp(put("x", "a", { s: "x".repeat(200_000) })) === null);
  check("push needs ops", !validatePush({}).ok);
  check("push with no ops", !validatePush({ ops: [] }).ok);
  check("push over 500 ops", !validatePush({ ops: Array.from({ length: 501 }, (_, i) => put("x", `r${i}`, { i })) }).ok);
  const twice = put("x", "a", { a: 1 });
  check("repeated opId in one push", !validatePush({ ops: [twice, twice] }).ok);
  const bad = validatePush({ ops: [put("x", "a", { a: 1 }), { ...del("x", "b"), body: {} }] });
  check("refusal names the op", !bad.ok && bad.reason.startsWith("ops[1]"), JSON.stringify(bad));
}

console.log("applyOp");
{
  const op = (seq: number, i: OpInput) => ({ ...i, seq, device: "pc", serverTime: 0 });
  const a = applyOp(null, op(1, put("x", "r", { a: 1, b: 1 })));
  check("put creates", same(a, { collection: "x", recordId: "r", seq: 1, deleted: false, body: { a: 1, b: 1 } }));
  const b = applyOp(a, op(2, patch("x", "r", { b: 2, c: 3 })));
  check("patch sets only its fields", same(b.body, { a: 1, b: 2, c: 3 }) && b.seq === 2);
  check("an older op changes nothing", applyOp(b, op(2, patch("x", "r", { a: 9 }))) === b);
  const c = applyOp(b, op(3, del("x", "r")));
  check("delete leaves a tombstone", c.deleted && c.body === null && c.seq === 3);
  check("patch after delete is ignored", applyOp(c, op(4, patch("x", "r", { a: 5 }))) === c);
  const d = applyOp(c, op(5, put("x", "r", { z: 1 })));
  check("put after delete brings it back", !d.deleted && same(d.body, { z: 1 }));
  const e = applyOp(null, op(6, patch("x", "new", { a: 1 })));
  check("patch on an unseen record creates it", !e.deleted && same(e.body, { a: 1 }));
  const g = applyOp(b, op(8, patch("x", "r", { a: 2, $unset: ["c"] })));
  check("$unset removes a field", same(g.body, { a: 2, b: 2 }) && !("c" in g.body!) && g.seq === 8);
  check("$unset keeps null values", same(applyOp(b, op(9, patch("x", "r", { b: null }))).body, { a: 1, b: null, c: 3 }));
  check("$unset of a missing field changes nothing else", same(applyOp(b, op(10, patch("x", "r", { $unset: ["zz"] }))).body, b.body));
  const h = applyOp(null, op(11, patch("x", "new2", { a: 1, $unset: ["b"] })));
  check("$unset on an unseen record", same(h.body, { a: 1 }));
  check("$unset never stored as a field", !("$unset" in g.body!) && !("$unset" in h.body!));
  const proto = applyOp(null, op(12, JSON.parse('{"opId":"p","collection":"x","recordId":"p","kind":"patch","body":{"__proto__":{"polluted":true}},"clientTime":"2026-12-17T10:00:00Z"}')));
  check("a __proto__ field stays a field", ({} as Record<string, unknown>).polluted === undefined && Object.getPrototypeOf(proto.body) === Object.prototype);
  const body = { a: 1 };
  const f = applyOp(null, op(7, put("x", "r", body)));
  body.a = 2;
  check("put copies its body", f.body!.a === 1);
}

console.log("push");
{
  const s = new SyncStore(memorySql());
  check("empty log: head 0", s.head() === 0 && s.floor() === 0);
  const first = put("harcama.islem", "i1", { kurus: 100, not: "simit" });
  const r1 = s.push("phone", [first, patch("harcama.islem", "i1", { not: "simit + çay" })], 1000);
  check("seqs given in order", same(r1.results.map((r) => r.seq), [1, 2]) && r1.head === 2);
  check("record built", same(record(s, "harcama.islem", "i1")?.body, { kurus: 100, not: "simit + çay" }));
  const r2 = s.push("phone", [first, put("harcama.islem", "i2", { kurus: 5 })], 2000);
  check(
    "a repeated opId keeps its seq",
    r2.results[0]!.duplicate && r2.results[0]!.seq === 1 && !r2.results[1]!.duplicate && r2.results[1]!.seq === 3,
  );
  check("a repeated op is not applied again", same(record(s, "harcama.islem", "i1")?.body, { kurus: 100, not: "simit + çay" }));
  const ops = s.pull(0).ops;
  check("the log holds each op once", ops.length === 3);
  check("device comes from the caller", ops.every((o) => o.device === "phone"));
  check("server time stored", ops[0]!.serverTime === 1000 && ops[2]!.serverTime === 2000);
  check("delete stored without body", (() => {
    s.push("pc", [del("harcama.islem", "i2")], 3000);
    const last = s.pull(3).ops[0]!;
    return last.kind === "delete" && !("body" in last);
  })());

  // Two devices edit one record without seeing each other.
  s.push("pc", [patch("harcama.islem", "i1", { kurus: 150 })], 4000);
  s.push("phone", [patch("harcama.islem", "i1", { not: "poğaça" })], 4001);
  check("different fields both survive", same(record(s, "harcama.islem", "i1")?.body, { kurus: 150, not: "poğaça" }));
  s.push("pc", [patch("harcama.islem", "i1", { not: "PC" })], 4002);
  s.push("phone", [patch("harcama.islem", "i1", { not: "telefon" })], 4003);
  check("same field: the later push wins", record(s, "harcama.islem", "i1")?.body?.not === "telefon");
  s.push("pc", [patch("harcama.islem", "i1", { $unset: ["not"] })], 4004);
  const unset = record(s, "harcama.islem", "i1")?.body;
  check("$unset through the store removes the field", unset != null && !("not" in unset) && unset.kurus === 150);
  check("$unset kept in the log for other devices", same(s.pull(0, 1000).ops.at(-1)?.body, { $unset: ["not"] }));
}

console.log("all or nothing");
{
  const sql = memorySql();
  const t = new SyncStore(sql);
  t.push("pc", [put("x", "a", { a: 1 })], 0);
  const broken = { ...put("x", "b", { b: 1 }), kind: "bogus" } as unknown as OpInput;
  try {
    t.push("pc", [put("x", "c", { c: 1 }), broken], 0);
  } catch {
    // expected
  }
  check("the earlier ops of a failed push are rolled back", t.head() === 1 && !record(t, "x", "c"));
}

console.log("pull");
{
  const s = new SyncStore(memorySql());
  s.push("pc", Array.from({ length: 7 }, (_, i) => put("x", `r${i}`, { i })), 0);
  const p1 = s.pull(0, 3);
  check("a page of 3", p1.ops.length === 3 && p1.more && p1.head === 7);
  const p2 = s.pull(p1.ops[2]!.seq, 3);
  const p3 = s.pull(p2.ops[2]!.seq, 3);
  check("pages continue from the cursor", p2.ops[0]!.seq === 4 && p3.ops.length === 1 && !p3.more);
  check("nothing after head", s.pull(7).ops.length === 0 && !s.pull(7).more);
  check("limit is capped at 1000", s.pull(0, 5000).ops.length === 7);
  check("limit 0 still returns one", s.pull(0, 0).ops.length === 1);
}

console.log("state");
{
  const s = new SyncStore(memorySql());
  s.push(
    "pc",
    [
      put("harcama.islem", "b", { v: 1 }),
      put("harcama.islem", "a", { v: 1 }),
      put("harcama.kategori", "k", { v: 1 }),
      put("harcamaX.islem", "z", { v: 1 }),
      put("hobi.oyun", "o", { v: 1 }),
      put("harcama.islem", "gone", { v: 1 }),
      del("harcama.islem", "gone"),
    ],
    0,
  );
  const all = s.state();
  check("deleted records left out", !all.records.some((r) => r.recordId === "gone"));
  check(
    "ordered by collection, then id",
    same(
      all.records.map((r) => `${r.collection}/${r.recordId}`),
      ["harcama.islem/a", "harcama.islem/b", "harcama.kategori/k", "harcamaX.islem/z", "hobi.oyun/o"],
    ),
  );
  const pre = s.state({ prefix: "harcama." });
  check("prefix narrows", pre.records.length === 3 && pre.records.every((r) => r.collection.startsWith("harcama.")));
  const u = new SyncStore(memorySql());
  u.push("pc", [put("a_b.x", "1", { v: 1 }), put("aXb.x", "2", { v: 1 })], 0);
  check("underscore in a prefix is literal", u.state({ prefix: "a_b." }).records.length === 1);
  const p1 = s.state({ limit: 2 });
  const p2 = s.state({ limit: 2, after: p1.next });
  const p3 = s.state({ limit: 2, after: p2.next });
  check(
    "pages cover everything once",
    same([...p1.records, ...p2.records, ...p3.records].map((r) => r.recordId), ["a", "b", "k", "z", "o"]) && !p3.next,
  );
  let refused = false;
  try {
    s.state({ after: "not-a-cursor" });
  } catch (e) {
    refused = e instanceof RangeError;
  }
  check("a foreign cursor is refused", refused);
}

console.log("a new device catches up while others push");
{
  const s = new SyncStore(memorySql());
  for (let i = 0; i < 10; i++) s.push("pc", [put("x", `r${i}`, { v: 0, i })], 0);

  // The phone starts from nothing: state in pages of 4, the PC pushing in between.
  const phone = new Map<string, RecordState>();
  const first = s.state({ limit: 4 });
  const cursor = first.head;
  let page = first;
  for (let k = 0; ; k++) {
    for (const r of page.records) phone.set(`${r.collection}/${r.recordId}`, r);
    if (k === 0) s.push("pc", [patch("x", "r0", { v: 1 }), patch("x", "r9", { v: 1 }), del("x", "r5")], 0);
    if (k === 1) s.push("pc", [put("x", "r10", { v: 1 }), patch("x", "r9", { v: 2 })], 0);
    if (!page.next) break;
    page = s.state({ limit: 4, after: page.next });
  }
  // …then pulls from the head of the first page.
  for (const op of s.pull(cursor, 1000).ops) {
    const key = `${op.collection}/${op.recordId}`;
    phone.set(key, applyOp(phone.get(key) ?? null, op));
  }
  const server = new Map(s.state({ limit: 1000 }).records.map((r) => [`${r.collection}/${r.recordId}`, r]));
  // Compared in one order: the phone's map is in arrival order, the server's in key order.
  const byKey = (a: RecordState, b: RecordState) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0);
  const live = [...phone.values()].filter((r) => !r.deleted).sort(byKey);
  check(
    "the phone ends with the server's records",
    same(live, [...server.values()].sort(byKey)),
    JSON.stringify(live.map((r) => r.body)),
  );

  // Pulling the same page twice changes nothing.
  const again = new Map(phone);
  for (const op of s.pull(cursor, 1000).ops) {
    const key = `${op.collection}/${op.recordId}`;
    again.set(key, applyOp(again.get(key) ?? null, op));
  }
  check("a retried pull is harmless", same([...again.values()], [...phone.values()]));
}

console.log("compaction");
{
  const s = new SyncStore(memorySql());
  const DAY = 24 * 60 * 60 * 1000;
  s.push("pc", [put("x", "old", { v: 1 }), put("x", "gone", { v: 1 })], 0);
  s.push("pc", [del("x", "gone")], 1 * DAY);
  s.push("pc", [put("x", "new", { v: 1 })], 200 * DAY);
  const r = s.compact(200 * DAY, 180 * DAY);
  check("old ops dropped", r.dropped === 3 && r.floor === 3, JSON.stringify(r));
  check("head unchanged", s.head() === 4);
  check("records they built stay", record(s, "x", "old")?.body?.v === 1);
  let resync = false;
  try {
    s.pull(2);
  } catch (e) {
    resync = e instanceof ResyncRequired;
  }
  check("a cursor below the floor must resync", resync);
  check("a cursor at the floor is served", s.pull(3).ops.length === 1);
  check("tombstones purged", (() => {
    // A delete of "gone" is no longer in the log; the tombstone must not be either.
    const t = s.state({ limit: 1000 }).records.map((x) => x.recordId);
    return !t.includes("gone");
  })());

  const t = new SyncStore(memorySql());
  t.push("pc", [put("x", "a", { v: 1 })], 0);
  t.push("pc", [put("x", "b", { v: 1 })], 0);
  const r2 = t.compact(1000 * DAY, 180 * DAY);
  check("the newest op is always kept", r2.floor === 1 && t.head() === 2 && t.pull(1).ops.length === 1);
  check("compacting again finds nothing", t.compact(1000 * DAY, 180 * DAY).dropped === 0);
  const empty = new SyncStore(memorySql());
  check("compacting an empty log", empty.compact(1000 * DAY).dropped === 0 && empty.head() === 0);
}

console.log("tokens");
{
  const pc = "p".repeat(40);
  const phone = "f".repeat(40);
  const tokens = JSON.stringify({ pc, phone, short: "s".repeat(10), "Bad Name": "b".repeat(40) });
  check("pc token", deviceFor(`Bearer ${pc}`, tokens) === "pc");
  check("phone token", deviceFor(`Bearer ${phone}`, tokens) === "phone");
  check("unknown token", deviceFor(`Bearer ${"x".repeat(40)}`, tokens) === null);
  check("a short token is ignored", deviceFor(`Bearer ${"s".repeat(10)}`, tokens) === null);
  check("a bad device name is ignored", deviceFor(`Bearer ${"b".repeat(40)}`, tokens) === null);
  check("no Bearer prefix", deviceFor(pc, tokens) === null);
  check("no header", deviceFor(null, tokens) === null);
  check("secret missing", deviceFor(`Bearer ${pc}`, undefined) === null);
  check("secret not JSON", deviceFor(`Bearer ${pc}`, "pc=abc") === null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
