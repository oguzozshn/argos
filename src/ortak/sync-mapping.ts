// Explicit .ts extension: this file also runs under plain Node (araclar/sync-client-test.mts).
import {
  LIMITS,
  UNSET_KEY,
  type JsonObject,
  type JsonValue,
  type OpInput,
} from "./sync-protocol.ts";

/**
 * Pure mapping between Argos's data folder JSON files and the sync protocol's
 * `(collection, recordId)` records. See the Collections section of `sync/README.md`.
 *
 * No Node, Electron or DOM imports: runs identically on PC and mobile.
 */

export const FILE_COLLECTION = "file";
export const ITEM_COLLECTION = "file.item";

export interface MappedRecord {
  collection: string;
  recordId: string;
  body: JsonObject;
}

/** Input accepted by `filesFromRecords`: either `MappedRecord` or `RecordState`. */
export interface RecordLike {
  collection: string;
  recordId: string;
  deleted?: boolean;
  body: JsonObject | null;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Unique map key for `(collection, recordId)`. Neither may contain `\n`
 * (protocol validation refuses control characters), so the join is unambiguous.
 */
export const recordKey = (collection: string, recordId: string): string => `${collection}\n${recordId}`;

export function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep structural equality for JSON values (independent of object key order). */
export function deepEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

/** Deep-clones a JSON value so callers cannot alias internal state. */
export function cloneJson<T extends JsonValue>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => cloneJson(x)) as T;
  const out: JsonObject = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = cloneJson(val);
  }
  return out as T;
}

/**
 * Whether a `/`-separated relative path inside the data folder participates in
 * sync. Excludes:
 * - the `sync/` folder (Todoist mirror and outbox)
 * - `*.bak`, `*.tmp`, and anything not ending with `.json`
 * - files and folders starting with `.`
 * - paths that cannot be valid `recordId`s (empty, control chars, >128 chars, backslashes)
 */
export function isSyncedPath(path: string): boolean {
  if (!path || path.length > LIMITS.recordIdLength || path.includes("\\") || CONTROL_CHARS.test(path)) {
    return false;
  }
  const parts = path.split("/");
  for (const part of parts) {
    if (!part || part.startsWith(".")) return false;
  }
  if (parts.length > 1 && parts[0] === "sync") return false;
  const file = parts[parts.length - 1]!;
  return file.endsWith(".json");
}

/**
 * Whether a top-level property value qualifies as a split array:
 * non-empty array where every element is a plain object with a unique,
 * non-empty string `id` whose resulting `<path>#<key>#<id>` is a valid recordId.
 */
function isSplitArray(path: string, key: string, value: JsonValue): value is JsonObject[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (path.includes("#") || key.includes("#")) return false;
  const seen = new Set<string>();
  const prefixLen = path.length + 1 + key.length + 1;
  for (const el of value) {
    if (!isPlainObject(el)) return false;
    const id = el.id;
    if (typeof id !== "string" || id.length === 0 || CONTROL_CHARS.test(id)) return false;
    if (prefixLen + id.length > LIMITS.recordIdLength) return false;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function isValueWrapper(body: JsonObject): boolean {
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "$value";
}

function isItemsMarker(v: JsonValue): v is { $items: string[] } {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== "$items") return false;
  const items = v.$items;
  return Array.isArray(items) && items.every((x) => typeof x === "string");
}

/** Parses a `file.item` recordId (`<path>#<key>#<id>`), or returns null if malformed. */
export function parseItemRecordId(recordId: string): { path: string; key: string; id: string } | null {
  const i1 = recordId.indexOf("#");
  if (i1 <= 0) return null;
  const i2 = recordId.indexOf("#", i1 + 1);
  if (i2 <= i1 + 1 || i2 >= recordId.length - 1) return null;
  return {
    path: recordId.slice(0, i1),
    key: recordId.slice(i1 + 1, i2),
    id: recordId.slice(i2 + 1),
  };
}

/** The data-folder file path a record belongs to, or null for unknown collections. */
export function recordFilePath(collection: string, recordId: string): string | null {
  if (collection === FILE_COLLECTION) return recordId;
  if (collection === ITEM_COLLECTION) return parseItemRecordId(recordId)?.path ?? null;
  return null;
}

/** Maps a single synced file into its `file` and `file.item` records. */
export function recordsFromFile(path: string, content: JsonValue): Record<string, MappedRecord> {
  const out: Record<string, MappedRecord> = {};
  if (!isSyncedPath(path)) return out;

  if (!isPlainObject(content)) {
    out[recordKey(FILE_COLLECTION, path)] = {
      collection: FILE_COLLECTION,
      recordId: path,
      body: { $value: cloneJson(content) },
    };
    return out;
  }

  const fileBody: JsonObject = {};
  for (const [key, value] of Object.entries(content)) {
    if (isSplitArray(path, key, value)) {
      const ids: string[] = [];
      for (const el of value) {
        const id = el.id as string;
        ids.push(id);
        const rid = `${path}#${key}#${id}`;
        out[recordKey(ITEM_COLLECTION, rid)] = {
          collection: ITEM_COLLECTION,
          recordId: rid,
          body: cloneJson(el),
        };
      }
      fileBody[key] = { $items: ids };
    } else {
      fileBody[key] = cloneJson(value);
    }
  }

  out[recordKey(FILE_COLLECTION, path)] = {
    collection: FILE_COLLECTION,
    recordId: path,
    body: fileBody,
  };
  return out;
}

/** Maps a dictionary of `{ [relativePath]: jsonValue }` into sync records. */
export function recordsFromFiles(files: Record<string, JsonValue>): Record<string, MappedRecord> {
  const out: Record<string, MappedRecord> = {};
  for (const [path, content] of Object.entries(files)) {
    if (!isSyncedPath(path)) continue;
    Object.assign(out, recordsFromFile(path, content));
  }
  return out;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Reconstructs data-folder files from `file` and `file.item` records.
 *
 * For each `{ "$items": [...] }`, live items are placed in that order, unlisted
 * live items are appended sorted by id (code-unit order, deterministic across
 * platforms), and listed ids without a live record are dropped. Empty → `[]`.
 *
 * If a top-level array became `[]` or an inline array on one device (for
 * example by clearing it or adding an element without `id`) while another
 * device concurrently added live `file.item` records under that `(path, key)`,
 * those orphaned live items are appended sorted by id so they are not hidden.
 */
export function filesFromRecords(
  records: Iterable<RecordLike> | Record<string, RecordLike>,
): Record<string, JsonValue> {
  const list: Iterable<RecordLike> =
    typeof (records as Iterable<RecordLike>)[Symbol.iterator] === "function"
      ? (records as Iterable<RecordLike>)
      : Object.values(records);

  const fileBodies = new Map<string, JsonObject>();
  const itemGroups = new Map<string, Map<string, Map<string, JsonObject>>>();

  for (const rec of list) {
    if (rec.deleted || rec.body === null) continue;
    if (rec.collection === FILE_COLLECTION) {
      if (isSyncedPath(rec.recordId)) fileBodies.set(rec.recordId, rec.body);
    } else if (rec.collection === ITEM_COLLECTION) {
      const parsed = parseItemRecordId(rec.recordId);
      if (!parsed || !isSyncedPath(parsed.path)) continue;
      let byKey = itemGroups.get(parsed.path);
      if (!byKey) {
        byKey = new Map();
        itemGroups.set(parsed.path, byKey);
      }
      let byId = byKey.get(parsed.key);
      if (!byId) {
        byId = new Map();
        byKey.set(parsed.key, byId);
      }
      byId.set(parsed.id, rec.body);
    }
  }

  const files: Record<string, JsonValue> = {};
  for (const [path, fileBody] of fileBodies) {
    if (isValueWrapper(fileBody)) {
      files[path] = cloneJson(fileBody.$value!);
      continue;
    }

    const byKey = itemGroups.get(path);
    const obj: JsonObject = {};
    for (const [key, val] of Object.entries(fileBody)) {
      if (isItemsMarker(val)) {
        const group = byKey?.get(key);
        const arr: JsonValue[] = [];
        const seen = new Set<string>();
        for (const id of val.$items) {
          if (seen.has(id)) continue;
          const item = group?.get(id);
          if (item !== undefined) {
            seen.add(id);
            arr.push(cloneJson(item));
          }
        }
        if (group) {
          const extras = [...group.keys()].filter((id) => !seen.has(id)).sort(compareCodeUnits);
          for (const id of extras) {
            arr.push(cloneJson(group.get(id)!));
          }
        }
        obj[key] = arr;
      } else if (Array.isArray(val)) {
        const cloned = cloneJson(val);
        const group = byKey?.get(key);
        if (group && group.size > 0) {
          // Concurrent conversion to empty or inline array while another device added items.
          const presentIds = new Set<string>();
          for (const el of cloned) {
            if (isPlainObject(el) && typeof el.id === "string" && el.id.length > 0) {
              presentIds.add(el.id);
            }
          }
          const extras = [...group.keys()].filter((id) => !presentIds.has(id)).sort(compareCodeUnits);
          for (const id of extras) {
            cloned.push(cloneJson(group.get(id)!));
          }
        }
        obj[key] = cloned;
      } else {
        obj[key] = cloneJson(val);
      }
    }
    files[path] = obj;
  }

  return files;
}

/**
 * Diffs `base` (last known disk state) against `disk` (current disk state).
 *
 * - New record → `put` (whole body).
 * - Missing record → `delete` (no body).
 * - Changed record → `patch` with only changed top-level fields; fields that
 *   disappeared are listed in `$unset` (while `null` stays an ordinary value).
 *   (A `file` switching between a `$value` non-object wrapper and a regular
 *   object uses `put` so the whole shape is replaced cleanly.)
 */
export function diffRecords(
  base: Record<string, MappedRecord>,
  disk: Record<string, MappedRecord>,
  newOpId: () => string,
  clientTime: string,
): OpInput[] {
  const ops: OpInput[] = [];
  const allKeys = new Set([...Object.keys(base), ...Object.keys(disk)]);
  const sortedKeys = [...allKeys].sort(compareCodeUnits);

  for (const key of sortedKeys) {
    const prev = base[key];
    const next = disk[key];

    if (!prev && next) {
      ops.push({
        opId: newOpId(),
        collection: next.collection,
        recordId: next.recordId,
        kind: "put",
        body: cloneJson(next.body),
        clientTime,
      });
      continue;
    }

    if (prev && !next) {
      ops.push({
        opId: newOpId(),
        collection: prev.collection,
        recordId: prev.recordId,
        kind: "delete",
        clientTime,
      });
      continue;
    }

    if (!prev || !next) continue;

    // Switching between non-object `$value` wrapper and regular object requires
    // replacing the whole body cleanly.
    if (prev.collection === FILE_COLLECTION && isValueWrapper(prev.body) !== isValueWrapper(next.body)) {
      ops.push({
        opId: newOpId(),
        collection: next.collection,
        recordId: next.recordId,
        kind: "put",
        body: cloneJson(next.body),
        clientTime,
      });
      continue;
    }

    const patchBody: JsonObject = {};
    const unsetFields: string[] = [];
    let changed = false;

    for (const field of Object.keys(next.body)) {
      if (!Object.prototype.hasOwnProperty.call(prev.body, field) || !deepEqual(prev.body[field], next.body[field])) {
        patchBody[field] = cloneJson(next.body[field]!);
        changed = true;
      }
    }

    for (const field of Object.keys(prev.body)) {
      if (!Object.prototype.hasOwnProperty.call(next.body, field)) {
        unsetFields.push(field);
        changed = true;
      }
    }

    if (unsetFields.length > 0) {
      patchBody[UNSET_KEY] = unsetFields;
    }

    if (changed) {
      ops.push({
        opId: newOpId(),
        collection: next.collection,
        recordId: next.recordId,
        kind: "patch",
        body: patchBody,
        clientTime,
      });
    }
  }

  return ops;
}
