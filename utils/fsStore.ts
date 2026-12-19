import { green, yellow } from "@std/fmt/colors";
import { dirname, resolve } from "@std/path";
import { cacheFileName } from "./constants.ts";
import { sanitizeFilename } from "./generic.ts";
import { MultiBarWrapper } from "./progressWrapper.ts";

import { Options } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";

const IS_CASE_INSENSITIVE_FS = Deno.build.os === "windows" ||
  Deno.build.os === "darwin";

function normalizeDirCacheKey(dirPath: string): string {
  const resolved = resolve(dirPath);
  return IS_CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

// Memoized set of directory paths already created during this process run
const ensuredDirs = new Set<string>();

// Per-file write queue to serialize concurrent async writes so stale versions never overwrite newer ones
const fileWriteQueues = new Map<string, Promise<void>>();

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
  const proxyToRaw = new WeakMap<object, Checksums>();

  const wrapEntry = (entry: Checksums): Checksums => {
    const rawEntry = proxyToRaw.get(entry) ?? entry;
    const cached = entryProxyCache.get(rawEntry);
    if (cached) return cached;
    const proxied = new Proxy(rawEntry, {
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
    entryProxyCache.set(rawEntry, proxied);
    proxyToRaw.set(proxied, rawEntry);
    return proxied;
  };

  const proxy = new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !Object.hasOwn(target, prop)) {
        return undefined;
      }
      const val = Reflect.get(target, prop, receiver);
      if (val && typeof val === "object") {
        return wrapEntry(val as Checksums);
      }
      return val;
    },
    set(target, prop, value, receiver) {
      const unwrapped = value && typeof value === "object"
        ? (proxyToRaw.get(value as object) ?? value)
        : value;
      const existing = typeof prop === "string" && !Object.hasOwn(target, prop)
        ? undefined
        : Reflect.get(target, prop, receiver);
      if (existing !== unwrapped) {
        state.dirtyVersion++;
      }
      return Reflect.set(target, prop, unwrapped, receiver);
    },
    deleteProperty(target, prop) {
      if (
        typeof prop === "string"
          ? Object.hasOwn(target, prop)
          : Reflect.has(target, prop)
      ) {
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
  const key = normalizeDirCacheKey(dirPath);
  if (ensuredDirs.has(key)) return;
  await Deno.mkdir(resolve(dirPath), { recursive: true });
  ensuredDirs.add(key);
}

/**
 * Removes a directory from the memoized `ensuredDirs` set (e.g., after deleting it).
 */
export function forgetEnsuredDir(dirPath: string): void {
  ensuredDirs.delete(normalizeDirCacheKey(dirPath));
}

async function renameWithWindowsRetry(
  from: string,
  to: string,
): Promise<void> {
  const maxAttempts = Deno.build.os === "windows" ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await Deno.rename(from, to);
      return;
    } catch (err) {
      if (
        attempt < maxAttempts &&
        err instanceof Deno.errors.PermissionDenied
      ) {
        await new Promise((r) => setTimeout(r, attempt * 50));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Writes text or binary content atomically via a unique temp file + rename,
 * ensuring the parent directory exists and cleaning up the temp file on failure.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const resolved = resolve(filePath);
  const parent = dirname(resolved);
  const tmpPath = `${resolved}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    try {
      await ensureDirCached(parent);
      if (typeof data === "string") {
        await Deno.writeTextFile(tmpPath, data);
      } else {
        await Deno.writeFile(tmpPath, data);
      }
    } catch (err) {
      // Directory may have been removed externally since being cached — retry once
      if (err instanceof Deno.errors.NotFound) {
        forgetEnsuredDir(parent);
        await ensureDirCached(parent);
        if (typeof data === "string") {
          await Deno.writeTextFile(tmpPath, data);
        } else {
          await Deno.writeFile(tmpPath, data);
        }
      } else {
        throw err;
      }
    }
    await renameWithWindowsRetry(tmpPath, resolved);
  } catch (err) {
    await Deno.remove(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Reads and parses a JSON file strictly, distinguishing `NotFound` from syntax/IO errors.
 */
export async function readJsonFileStrict<T = unknown>(
  filePath: string,
): Promise<{ exists: boolean; data?: T; error?: string }> {
  let contents: string;
  try {
    contents = await Deno.readTextFile(filePath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return { exists: false };
    }
    return {
      exists: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    return { exists: true, data: JSON.parse(contents) as T };
  } catch (err) {
    return {
      exists: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reads and parses a JSON file from disk. Returns an empty object if the file
 * does not exist or cannot be parsed (logging a warning on corrupt JSON).
 */
export async function readJsonFile<T = Record<string, unknown>>(
  folder: string,
  file: string,
): Promise<T> {
  const filePath = resolve(folder, sanitizeFilename(file));
  const result = await readJsonFileStrict<T>(filePath);
  if (!result.exists) return {} as T;
  if (result.error) {
    console.warn(
      yellow(`Warning: Failed to parse ${filePath} (${result.error})`),
    );
    return {} as T;
  }
  return result.data as T;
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
 * Serializes and writes an object as JSON atomically via temp file + rename,
 * serialized per file path so concurrent writes never clobber newer data.
 */
export function writeJsonFile(
  folder: string,
  file: string,
  contents: unknown,
): Promise<void> {
  const filePath = resolve(folder, sanitizeFilename(file));
  const queueKey = normalizeDirCacheKey(filePath);
  const prev = fileWriteQueues.get(queueKey) ?? Promise.resolve();

  const next = prev.catch(() => {}).then(async () => {
    const state = contents && typeof contents === "object"
      ? checksumDirtyState.get(contents)
      : undefined;
    const writeVersion = state?.dirtyVersion;
    const serialized = serializeJsonForFile(file, contents);
    await writeFileAtomic(filePath, serialized);
    if (contents && typeof contents === "object") {
      markChecksumCacheClean(
        contents as Record<string, Checksums>,
        writeVersion,
      );
    }
  });

  const tracked = next.finally(() => {
    if (fileWriteQueues.get(queueKey) === tracked) {
      fileWriteQueues.delete(queueKey);
    }
  });
  fileWriteQueues.set(queueKey, tracked);
  return next;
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
  const tmpPath = `${filePath}.${Deno.pid}.${
    crypto.randomUUID().slice(0, 6)
  }.tmp`;
  try {
    Deno.mkdirSync(folder, { recursive: true });
    Deno.writeTextFileSync(tmpPath, serializeJsonForFile(file, contents));
    Deno.renameSync(tmpPath, filePath);
    if (contents && typeof contents === "object") {
      markChecksumCacheClean(contents as Record<string, Checksums>);
    }
  } catch (err) {
    try {
      Deno.removeSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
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
  const rawCache: Record<string, Checksums> = Object.assign(
    Object.create(null) as Record<string, Checksums>,
    loaded && typeof loaded === "object" && !Array.isArray(loaded)
      ? (loaded as Record<string, Checksums>)
      : {},
  );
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

export interface DownloadLockHandle {
  lockPath: string;
  release(): void;
}

interface LockFilePayload {
  pid: number;
  token: string;
  command: string;
  createdAt: string;
}

export const LOCK_FILE_NAME = ".humble-dl.lock";
const STALE_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === Deno.pid) return true;
  if (Deno.build.os === "windows") {
    // Signal 0 is unsupported on Windows; rely on lockfile age staleness
    return true;
  }
  try {
    // Deno.kill with signal "SIGCONT" is intrusive; check /proc/<pid> on Linux
    // and fall back to ps on macOS/BSD.
    if (Deno.build.os === "linux") {
      Deno.statSync(`/proc/${pid}`);
      return true;
    }
    const res = new Deno.Command("ps", {
      args: ["-p", String(pid)],
      stdout: "null",
      stderr: "null",
    }).outputSync();
    return res.success;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    return true;
  }
}

/**
 * Acquires an advisory lockfile (`<downloadFolder>/.humble-dl.lock`) using atomic
 * `createNew` (`O_CREAT | O_EXCL`) to prevent concurrent sync runs from corrupting
 * `checksums.json`, `bundles.json`, or `.part` files. Automatically reclaims stale locks
 * left behind by dead processes.
 */
export async function acquireDownloadLock(
  downloadFolder: string,
  command = "sync",
): Promise<DownloadLockHandle> {
  await ensureDirCached(downloadFolder);
  const lockPath = resolve(downloadFolder, LOCK_FILE_NAME);
  const token = crypto.randomUUID();
  const payload: LockFilePayload = {
    pid: Deno.pid,
    token,
    command,
    createdAt: new Date().toISOString(),
  };
  const encoded = new TextEncoder().encode(JSON.stringify(payload, null, 2));

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const f = await Deno.open(lockPath, {
        write: true,
        createNew: true,
      });
      try {
        await f.write(encoded);
      } finally {
        f.close();
      }

      let released = false;
      return {
        lockPath,
        release: () => {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(
              Deno.readTextFileSync(lockPath),
            ) as Partial<LockFilePayload>;
            if (current.token === token) {
              Deno.removeSync(lockPath);
            }
          } catch {
            // Lock already removed or unreadable
          }
        },
      };
    } catch (err) {
      if (!(err instanceof Deno.errors.AlreadyExists)) {
        throw err;
      }

      // Inspect existing lockfile to determine if it is stale
      let stale = false;
      let existingPid: number | undefined;
      let existingCmd: string | undefined;
      try {
        const raw = await Deno.readTextFile(lockPath);
        const existing = JSON.parse(raw) as Partial<LockFilePayload>;
        existingPid = existing.pid;
        existingCmd = existing.command;
        const createdMs = existing.createdAt
          ? Date.parse(existing.createdAt)
          : NaN;
        const ageMs = Number.isFinite(createdMs)
          ? Date.now() - createdMs
          : Infinity;
        if (
          ageMs > STALE_LOCK_MAX_AGE_MS ||
          (typeof existingPid === "number" && !isProcessAlive(existingPid))
        ) {
          stale = true;
        }
      } catch {
        // Corrupt or unreadable lockfile — check mtime before reclaiming
        try {
          const st = await Deno.stat(lockPath);
          const ageMs = st.mtime ? Date.now() - st.mtime.getTime() : Infinity;
          if (ageMs > 5000) stale = true;
        } catch {
          stale = true;
        }
      }

      if (stale && attempt === 0) {
        await Deno.remove(lockPath).catch(() => {});
        continue;
      }

      const ownerInfo = existingPid !== undefined
        ? ` (PID ${existingPid}${
          existingCmd ? `, command "${existingCmd}"` : ""
        })`
        : "";
      throw new Error(
        `Another humble-dl instance appears to be running on ${downloadFolder}${ownerInfo}. Remove ${lockPath} if the previous process exited unexpectedly.`,
      );
    }
  }

  throw new Error(`Unable to acquire lockfile at ${lockPath}`);
}
