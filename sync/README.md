# Argos sync server

Keeps Argos's devices (the PC, the phone) in step. One Cloudflare Worker and
one SQLite Durable Object holding an ordered log of operations. Fits the
Workers Free plan.

The server knows nothing about expenses or habits. It stores operations on
records named `(collection, recordId)` and builds each record's current state
from them. What a collection means is the clients' business; the collections
in use are listed under [Collections](#collections).

```
sync/src/index.ts           Worker (HTTP, tokens) and the Durable Object
sync/src/core.ts            the log and the records, on any SQLite
sync/src/auth.ts            which device a token belongs to
src/ortak/sync-protocol.ts  types, limits, validation, applyOp — shared with clients
araclar/sync-server-test.mts
```

## The model

- Each accepted operation gets a `seq`: strictly increasing, never reused.
- An operation either replaces a record (`put`), sets some of its top-level
  fields (`patch`) or deletes it (`delete`).
- **Later `seq` wins.** Two devices patching different fields of one record
  both keep their change; patching the same field, the later push wins.
- **Delete wins over patch.** A `patch` on a deleted record is ignored; only a
  `put` brings it back.
- Clients apply pulled operations with the same `applyOp` the server uses, so
  every device ends with the same record.

## API

Every `/v1/` call needs `Authorization: Bearer <token>`. The token decides
the device; a device name in a body is never trusted. Responses are JSON.
Errors are `{ "error": code, "message": text }`:

| HTTP | `error` | When |
|---|---|---|
| 400 | `bad_request` | Malformed body, op or parameter. Nothing was stored. |
| 401 | `unauthorized` | Missing or unknown token. |
| 404 | `not_found` | No such endpoint. |
| 410 | `resync_required` | The cursor is older than the log keeps. Start over from `/v1/state`. |
| 413 | `too_large` | Request body over 1 MB. |
| 500 | `internal` | Retry later. |

### `GET /v1/whoami`

```json
{ "device": "pc", "protocol": 1, "head": 1234, "floor": 0 }
```

`head` is the last `seq` given; `floor` the newest `seq` dropped by compaction.

### `POST /v1/push`

```json
{ "ops": [
  { "opId": "6f1c…", "collection": "harcama.islem", "recordId": "h-m4x9-ab12c",
    "kind": "put", "body": { "id": "h-m4x9-ab12c", "kurus": 4500, "…": "…" },
    "clientTime": "2026-12-17T10:00:00.000Z" },
  { "opId": "9a0e…", "collection": "harcama.islem", "recordId": "h-m4x9-ab12c",
    "kind": "patch", "body": { "not": "simit + çay" }, "clientTime": "…" },
  { "opId": "c3d2…", "collection": "harcama.islem", "recordId": "h-old",
    "kind": "delete", "clientTime": "…" }
] }
```

```json
{ "results": [ { "opId": "6f1c…", "seq": 41, "duplicate": false }, … ], "head": 43 }
```

- Ops are stored in the order sent. A push is all or nothing.
- `opId` is the client's, unique forever (a UUID). Sending an op again is
  harmless: it is not stored twice and comes back with `duplicate: true` and
  its first `seq`. **So a client retries a push whose answer it never got,
  with the same opIds.**
- Limits: 500 ops per push, 1 MB per request, 32 KB per op body, collection
  ≤ 64 characters matching `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$`, recordId
  and opId ≤ 128 characters without control characters.

### `GET /v1/pull?since=<seq>&limit=<n>`

Ops with `seq > since`, oldest first. `limit` defaults to 500, at most 1000.

```json
{ "ops": [ { "seq": 42, "opId": "…", "device": "phone", "collection": "…",
             "recordId": "…", "kind": "patch", "body": { … },
             "clientTime": "…", "serverTime": 1797532906264 } ],
  "head": 43, "more": false }
```

While `more` is true, pull again with `since` = the last op's `seq`. A
device's own ops come back too; applying them again is harmless.

`410 resync_required` when `since` is below `floor`: start over from state.

### `GET /v1/state?prefix=<p>&after=<cursor>&limit=<n>`

Live records (deleted ones left out), ordered by collection and id, for a
device that has nothing yet. `prefix` narrows to collections starting with it
(`harcama.`). `limit` defaults to 500, at most 1000.

```json
{ "records": [ { "collection": "harcama.islem", "recordId": "…", "seq": 41,
                 "deleted": false, "body": { … } } ],
  "head": 43, "next": "…" }
```

While `next` is present, call again with `after=<next>`.

**Starting from nothing:** keep the `head` of the **first** page, read every
page, then pull from that head. Pushes landing between pages show up in the
pull; operations are field assignments, so replaying one whose effect a later
page already showed changes nothing.

## Writing a client

1. **Outbox.** Every local change becomes an op with a fresh `opId`, stored
   on the device before it is sent. Remove it only after a push answered it.
2. **Push, then pull.** Pushing first gives local changes a later `seq` than
   anything already on the server, so the device's own edit is not lost to a
   change it has not seen yet.
3. **Apply in `seq` order with `applyOp`.** Keep each record's `seq`;
   `applyOp` skips ops it has already applied.
4. **Pending ops stay on top.** Ops still in the outbox (push failed,
   offline) are applied over what was pulled, so the screen keeps showing them.
5. **Persist the cursor** (the last applied `seq`) with the records, in one
   write, so a crash cannot apply a page twice or skip one.
6. **On 410**, drop the cursor and the server copy, start over from
   `/v1/state`, keep the outbox.
7. **Back off** on 5xx and network errors. Poll every minute or so while the
   app is open; a pull that finds nothing reads no rows.

## Collections

The record body is the object exactly as Argos stores it in its JSON file,
`id` included. Field names stay as they are (Turkish); nothing is renamed on
the wire.

| Collection | recordId | Body | File |
|---|---|---|---|
| `harcama.islem` | `Islem.id` | `Islem` | `harcama/<tarih YYYY-MM>.json` → `islemler` |
| `harcama.kategori` | `Kategori.id` | `Kategori` | `harcama/tanimlar.json` → `kategoriler` |
| `harcama.hesap` | `Hesap.id` | `Hesap` | `harcama/tanimlar.json` → `hesaplar` |
| `harcama.butce` | `Butce.kategoriId` | `Butce` | `harcama/tanimlar.json` → `butceler` |
| `harcama.duzenli` | `Duzenli.id` | `Duzenli` | `harcama/tanimlar.json` → `duzenliler` |
| `harcama.ayarlar` | `ayarlar` (one record) | `Ayarlar` | `harcama/tanimlar.json` → `ayarlar` |

Not synced yet: `harcama/ekstre.json` (category rules and import batches).
Statement import stays on the PC; the transactions it creates do sync.

A new collection needs no server change: add a row here and teach the
clients.

## Running it

```powershell
Copy-Item sync/.dev.vars.example sync/.dev.vars
npm run sync:dev          # http://127.0.0.1:8787
```

Local data lives under `.wrangler/state` and survives restarts.

## Deploying

One token per device, at least 32 characters. Removing a device's entry
later locks out only that device.

```powershell
node -e "console.log(JSON.stringify({pc: crypto.randomUUID() + crypto.randomUUID(), phone: crypto.randomUUID() + crypto.randomUUID()}))"
npx wrangler secret put SYNC_TOKENS -c sync/wrangler.toml   # paste the JSON
npm run sync:deploy
```

The PC reads its address and token from `gizli.json`
(`syncUrl`, `syncToken`), like the bot's settings.

## Retention

Once a day the Durable Object drops ops older than 180 days, and the deletion
tombstones they left. The records they built stay. A device that has been
away longer gets `410` and starts over from `/v1/state`; its outbox is kept.

## Tests

```powershell
node araclar/sync-server-test.mts
```

Runs `core.ts` on `node:sqlite` in memory: validation, `applyOp`, pushes and
duplicates, field-level merges, paging, a device catching up while another
pushes, compaction, tokens. Part of `npm test`.
