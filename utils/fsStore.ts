import { green } from "@std/fmt/colors";
import { resolve } from "@std/path";
import { cacheFileName } from "./constants.ts";
import { sanitizeFilename } from "./generic.ts";
import { MultiBarWrapper } from "./progressWrapper.ts";

import { Options } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";

// Memoized set of directory paths already created during this process run
const ensuredDirs = new Set<string>();

interface ChecksumDirtyMeta {
  raw: Record<string, Checksums>;
  dirtyVersion: number;
  persistedVersion: number;
}

// Tracks whether a loaded checksums dictionary has been modified since disk load/save
const checksumDirtyState = new WeakMap<object, ChecksumDirtyMeta>();

function wrapChecksumCache(
  raw: Record<string, Checksums>,
): Record<string, Checksums> {
  const state: ChecksumDirtyMeta = {
    raw,
    dirtyVersion: 0,
    persistedVersion: 0,
  };
  const entryProxyCache = new WeakMap<object, Checksums>();

  const wrapEntry = (entry: Checksums): Checksums => {
    const cached = entryProxyCache.get(entry);
    if (cached) return cached;
    const proxied = new Proxy(entry, {
      set(target, prop, value, receiver) {
        if (Reflect.get(target, prop, receiver) !== value) {
          state.dirtyVersion++;
        }
        return Reflect.set(target, prop, value, receiver);
      },
      deleteProperty(target, prop) {
        if (Reflect.has(target, prop)) {
          state.dirtyVersion++;
        }
        return Reflect.deleteProperty(target, prop);
      },
    });
    entryProxyCache.set(entry, proxied);
    entryProxyCache.set(proxied, proxied);
    return proxied;
  };

  const proxy = new Proxy(raw, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (val && typeof val === "object") {
        return wrapEntry(val as Checksums);
      }
      return val;
    },
    set(target, prop, value, receiver) {
      if (Reflect.get(target, prop, receiver) !== value) {
        state.dirtyVersion++;
      }
      return Reflect.set(target, prop, value, receiver);
    },
    deleteProperty(target, prop) {
      if (Reflect.has(target, prop)) {
        state.dirtyVersion++;
      }
      return Reflect.deleteProperty(target, prop);
    },
  });

  checksumDirtyState.set(proxy, state);
  return proxy;
}

/**
 * Returns the underlying raw object behind a dirty-tracked checksum cache proxy
 * for fast read-only iteration and JSON serialization without allocating entry proxies.
 */
export function getRawChecksumCache(
  checksums: Record<string, Checksums>,
): Record<string, Checksums> {
  return checksumDirtyState.get(checksums)?.raw ?? checksums;
}

/**
 * Returns true if `checksums` has been modified since it was loaded or last saved.
 */
export function isChecksumCacheDirty(
  checksums: Record<string, Checksums>,
): boolean {
  const state = checksumDirtyState.get(checksums);
  return state ? state.dirtyVersion !== state.persistedVersion : true;
}

/**
 * Marks `checksums` as clean after persisting to disk.
 */
export function markChecksumCacheClean(
  checksums: Record<string, Checksums>,
  persistedVersion?: number,
): void {
  const state = checksumDirtyState.get(checksums);
  if (state) {
    state.persistedVersion = persistedVersion !== undefined
      ? Math.max(state.persistedVersion, persistedVersion)
      : state.dirtyVersion;
  }
}

/**
 * Ensures a directory exists on disk, memoizing the resolved path in memory
 * to avoid redundant `Deno.mkdir` syscalls across thousands of items.
 */
export async function ensureDirCached(dirPath: string): Promise<void> {
  const resolved = resolve(dirPath);
  if (ensuredDirs.has(resolved)) return;
  await Deno.mkdir(resolved, { recursive: true });
  ensuredDirs.add(resolved);
}

/**
 * Removes a directory from the memoized `ensuredDirs` set (e.g., after deleting it).
 */
export function forgetEnsuredDir(dirPath: string): void {
  ensuredDirs.delete(resolve(dirPath));
}

/**
 * Reads and parses a JSON file from disk. Returns an empty object if the file cannot be read.
 */
export async function readJsonFile<T = Record<string, unknown>>(
  folder: string,
  file: string,
): Promise<T> {
  const filePath = resolve(folder, sanitizeFilename(file));

  const contents = await Deno.readTextFile(filePath).catch((_) => {
    return "{}";
  });

  try {
    return JSON.parse(contents) as T;
  } catch {
    return {} as T;
  }
}

const COMPACT_JSON_FILES = new Set([
  "bundles.json",
  "bundles.legacy.json",
  "checksums.json",
  "filteredbundles.json",
  "troves.json",
  "troves.archive.json",
]);

function serializeJsonForFile(file: string, contents: unknown): string {
  const state = contents && typeof contents === "object"
    ? checksumDirtyState.get(contents)
    : undefined;
  const target = state ? state.raw : contents;
  return COMPACT_JSON_FILES.has(file.toLowerCase())
    ? JSON.stringify(target)
    : JSON.stringify(target, null, 2);
}

/**
 * Serializes and writes an object as JSON atomically via temp file + rename.
 */
export async function writeJsonFile(
  folder: string,
  file: string,
  contents: unknown,
): Promise<void> {
  const filePath = resolve(folder, sanitizeFilename(file));
  const tmpPath = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const state = contents && typeof contents === "object"
    ? checksumDirtyState.get(contents)
    : undefined;
  const writeVersion = state?.dirtyVersion;
  const serialized = serializeJsonForFile(file, contents);
  try {
    await ensureDirCached(folder);
    await Deno.writeTextFile(tmpPath, serialized);
    await Deno.rename(tmpPath, filePath);
    if (contents && typeof contents === "object") {
      markChecksumCacheClean(
        contents as Record<string, Checksums>,
        writeVersion,
      );
    }
  } catch (err) {
    await Deno.remove(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Serializes and writes an object as JSON synchronously and atomically (used during signal exits).
 */
export function writeJsonFileSync(
  folder: string,
  file: string,
  contents: unknown,
): void {
  const filePath = resolve(folder, sanitizeFilename(file));
  const tmpPath = `${filePath}.${Deno.pid}.tmp`;
  Deno.mkdirSync(folder, { recursive: true });
  Deno.writeTextFileSync(tmpPath, serializeJsonForFile(file, contents));
  Deno.renameSync(tmpPath, filePath);
  if (contents && typeof contents === "object") {
    markChecksumCacheClean(contents as Record<string, Checksums>);
  }
}

/**
 * Loads the checksum cache from disk wrapped in a dirty-tracking proxy so unchanged
 * caches avoid redundant serialization and disk writes on exit.
 */
export async function loadChecksumCache(
  options: Options,
  progress?: MultiBarWrapper,
): Promise<Record<string, Checksums>> {
  const loaded: unknown = await readJsonFile(
    options.downloadFolder,
    cacheFileName,
  );
  const rawCache: Record<string, Checksums> = loaded &&
      typeof loaded === "object" && !Array.isArray(loaded)
    ? (loaded as Record<string, Checksums>)
    : {};
  const checksumCache = wrapChecksumCache(rawCache);

  const msg = `${
    green(Object.keys(rawCache).length.toString())
  } checksums loaded`;
  if (progress) {
    progress.log(msg);
  } else {
    console.log(msg);
  }
  return checksumCache;
}
