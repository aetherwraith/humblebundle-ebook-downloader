import { Checksums } from "../types/bundle.ts";

/**
 * Lightweight dirty-key tracker for an in-memory `Record<string, Checksums>` map
 * backed by SQLite so flushes only execute row-level `UPSERT`/`DELETE` statements
 * for modified keys instead of rewriting the entire catalog.
 */
const DIRTY_KEYS_SYM = Symbol("sqliteDirtyChecksumKeys");
const DELETED_KEYS_SYM = Symbol("sqliteDeletedChecksumKeys");
const RAW_TARGET_SYM = Symbol("sqliteRawChecksumTarget");
const ENTRY_UNWRAP_SYM = Symbol("sqliteChecksumEntryUnwrap");
const BLOCKED_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type TrackedChecksumRecord = Record<string, Checksums> & {
  [DIRTY_KEYS_SYM]?: Set<string>;
  [DELETED_KEYS_SYM]?: Set<string>;
  [RAW_TARGET_SYM]?: Record<string, Checksums>;
};

export function unwrapChecksumsMap(
  checksums: Record<string, Checksums>,
): Record<string, Checksums> {
  return (checksums as TrackedChecksumRecord)[RAW_TARGET_SYM] ?? checksums;
}

export function getDirtyChecksumChanges(
  checksums: Record<string, Checksums>,
): { dirty: Set<string>; deleted: Set<string> } | undefined {
  const tracked = checksums as TrackedChecksumRecord;
  if (!tracked[DIRTY_KEYS_SYM] || !tracked[DELETED_KEYS_SYM]) return undefined;
  return {
    dirty: tracked[DIRTY_KEYS_SYM]!,
    deleted: tracked[DELETED_KEYS_SYM]!,
  };
}

export function hasDirtyChecksumChanges(
  checksums: Record<string, Checksums>,
): boolean {
  const changes = getDirtyChecksumChanges(checksums);
  if (!changes) return Object.keys(checksums).length > 0;
  return changes.dirty.size > 0 || changes.deleted.size > 0;
}

export function createTrackedChecksumMap(
  initial: Record<string, Checksums> = {},
): Record<string, Checksums> {
  const target: Record<string, Checksums> = Object.create(null);
  for (const [k, v] of Object.entries(initial)) {
    if (BLOCKED_PROTO_KEYS.has(k) || !v || typeof v !== "object") continue;
    target[k] = v;
  }

  const dirtyKeys = new Set<string>();
  const deletedKeys = new Set<string>();
  // Key inner proxies by `(entry, key)` so reassigning an entry object across keys
  // (`checksums[k2] = checksums[k1]`) dirties `k2`, never `k1`.
  const entryProxies = new WeakMap<Checksums, Map<string, Checksums>>();

  const markDirty = (key: string) => {
    deletedKeys.delete(key);
    dirtyKeys.add(key);
  };

  const wrapEntry = (key: string, entry: Checksums): Checksums => {
    let byKey = entryProxies.get(entry);
    if (!byKey) {
      byKey = new Map<string, Checksums>();
      entryProxies.set(entry, byKey);
    }
    const existing = byKey.get(key);
    if (existing) return existing;
    const proxy = new Proxy(entry, {
      get(obj, prop, receiver) {
        if (prop === ENTRY_UNWRAP_SYM) return obj;
        return Reflect.get(obj, prop, receiver);
      },
      set(obj, prop, value, receiver) {
        const prev = Reflect.get(obj, prop, receiver);
        const ok = Reflect.set(obj, prop, value, receiver);
        if (ok && prev !== value) markDirty(key);
        return ok;
      },
      deleteProperty(obj, prop) {
        const had = Object.prototype.hasOwnProperty.call(obj, prop);
        const ok = Reflect.deleteProperty(obj, prop);
        if (ok && had) markDirty(key);
        return ok;
      },
    });
    byKey.set(key, proxy);
    return proxy;
  };

  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === DIRTY_KEYS_SYM) return dirtyKeys;
      if (prop === DELETED_KEYS_SYM) return deletedKeys;
      if (prop === RAW_TARGET_SYM) return obj;
      if (typeof prop === "string" && BLOCKED_PROTO_KEYS.has(prop)) {
        return undefined;
      }
      const val = Reflect.get(obj, prop, receiver);
      if (typeof prop === "string" && val && typeof val === "object") {
        return wrapEntry(prop, val as Checksums);
      }
      return val;
    },
    set(obj, prop, value, receiver) {
      if (typeof prop === "string" && BLOCKED_PROTO_KEYS.has(prop)) {
        return false;
      }
      const rawVal = value && typeof value === "object"
        ? ((value as Record<symbol, unknown>)[ENTRY_UNWRAP_SYM] ?? value)
        : value;
      const prev = Reflect.get(obj, prop, receiver);
      const ok = Reflect.set(obj, prop, rawVal, receiver);
      if (ok && typeof prop === "string" && prev !== rawVal) {
        markDirty(prop);
      }
      return ok;
    },
    deleteProperty(obj, prop) {
      const had = Object.prototype.hasOwnProperty.call(obj, prop);
      const ok = Reflect.deleteProperty(obj, prop);
      if (ok && had && typeof prop === "string") {
        dirtyKeys.delete(prop);
        deletedKeys.add(prop);
      }
      return ok;
    },
  });
}
