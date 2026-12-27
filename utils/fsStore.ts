import { green, yellow } from "@std/fmt/colors";
import { dirname, resolve, SEPARATOR } from "@std/path";
import { cacheFileName } from "./constants.ts";
import { sanitizeFilename } from "./generic.ts";
import { MultiBarWrapper } from "./progressWrapper.ts";

import { Options } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";

export const IS_CASE_INSENSITIVE_FS = Deno.build.os === "windows" ||
  Deno.build.os === "darwin";

export function normalizeFsKey(pathStr: string): string {
  const resolved = resolve(pathStr);
  return IS_CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

// Memoized set of directory paths already created during this process run
const ensuredDirs = new Set<string>();

// Per-file coalesced write queue: at most 1 write in flight + 1 pending coalesced snapshot
interface CoalescedWriteState {
  inFlight: Promise<void>;
  pending?: {
    file: string;
    contents: unknown;
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  };
}
const fileWriteQueues = new Map<string, CoalescedWriteState>();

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
  const key = normalizeFsKey(dirPath);
  if (ensuredDirs.has(key)) return;
  await Deno.mkdir(resolve(dirPath), { recursive: true });
  ensuredDirs.add(key);
}

/**
 * Removes a directory (and any cached descendants) from the memoized `ensuredDirs` set.
 */
export function forgetEnsuredDir(dirPath: string): void {
  const key = normalizeFsKey(dirPath);
  ensuredDirs.delete(key);
  const prefix = key.endsWith(SEPARATOR) ? key : `${key}${SEPARATOR}`;
  for (const cached of ensuredDirs) {
    if (cached.startsWith(prefix)) {
      ensuredDirs.delete(cached);
    }
  }
}

export async function renameWithWindowsRetry(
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

async function flushJsonSnapshot(
  filePath: string,
  file: string,
  contents: unknown,
): Promise<void> {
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
}

/**
 * Writes the entire byte slice to an open `Deno.FsFile`, looping until all bytes are written.
 */
export async function writeAll(
  file: Deno.FsFile,
  data: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    offset += await file.write(data.subarray(offset));
  }
}

/**
 * Serializes and writes an object as JSON atomically via temp file + rename,
 * coalescing concurrent bursts per file path so at most 1 write is in-flight + 1 queued.
 */
export function writeJsonFile(
  folder: string,
  file: string,
  contents: unknown,
): Promise<void> {
  const filePath = resolve(folder, sanitizeFilename(file));
  const queueKey = normalizeFsKey(filePath);
  const existing = fileWriteQueues.get(queueKey);

  if (!existing) {
    const entry: CoalescedWriteState = {
      inFlight: Promise.resolve(),
    };
    const drain = async (firstFile: string, firstContents: unknown) => {
      let firstErr: unknown;
      let hasFirstErr = false;
      try {
        await flushJsonSnapshot(filePath, firstFile, firstContents);
      } catch (err) {
        firstErr = err;
        hasFirstErr = true;
      }
      while (entry.pending) {
        const next = entry.pending;
        entry.pending = undefined;
        try {
          await flushJsonSnapshot(filePath, next.file, next.contents);
          next.resolve();
        } catch (err) {
          next.reject(err);
        }
      }
      if (hasFirstErr) {
        throw firstErr;
      }
    };

    const runPromise = drain(file, contents).finally(() => {
      if (fileWriteQueues.get(queueKey) === entry && !entry.pending) {
        fileWriteQueues.delete(queueKey);
      }
    });
    entry.inFlight = runPromise;
    fileWriteQueues.set(queueKey, entry);
    return runPromise;
  }

  // Coalesce onto the single pending slot so rapid checkpoint flushes don't queue N full writes
  if (existing.pending) {
    existing.pending.file = file;
    existing.pending.contents = contents;
    return existing.pending.promise;
  }

  let resFn!: () => void;
  let rejFn!: (err: unknown) => void;
  const pendingPromise = new Promise<void>((res, rej) => {
    resFn = res;
    rejFn = rej;
  });
  existing.pending = {
    file,
    contents,
    promise: pendingPromise,
    resolve: resFn,
    reject: rejFn,
  };
  return pendingPromise;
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

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === Deno.pid) return true;
  if (Deno.build.os === "windows") {
    return true;
  }
  try {
    if (Deno.build.os === "linux") {
      const statText = Deno.readTextFileSync(`/proc/${pid}/stat`);
      // Check process state after the closing `)` of comm: `Z` means zombie (dead)
      const closeParen = statText.lastIndexOf(")");
      if (closeParen !== -1) {
        const stateChar = statText.slice(closeParen + 1).trim()[0];
        if (stateChar === "Z" || stateChar === "X") return false;
      }
      return true;
    }
    const res = new Deno.Command("ps", {
      args: ["-p", String(pid)],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).outputSync();
    return res.success;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    return true;
  }
}

// Track active in-process lock handles (kernel flock is per-open-file-description on Linux/BSD,
// but POSIX fcntl/Windows locks or same-process tests expect contention to be rejected too)
const inProcessLocks = new Set<string>();

/**
 * Acquires an advisory lockfile (`<downloadFolder>/.humble-dl.lock`).
 * Uses kernel-enforced `FsFile.tryLock(true)` (automatically released by the OS on crash/SIGKILL,
 * never evicting live >24h syncs or `--watch` daemons) with safe atomic fallback.
 */
export async function acquireDownloadLock(
  downloadFolder: string,
  command = "sync",
): Promise<DownloadLockHandle> {
  try {
    await ensureDirCached(downloadFolder);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      forgetEnsuredDir(downloadFolder);
      await ensureDirCached(downloadFolder);
    } else {
      throw err;
    }
  }
  const lockPath = resolve(downloadFolder, LOCK_FILE_NAME);
  const lockMapKey = normalizeFsKey(lockPath);

  if (inProcessLocks.has(lockMapKey)) {
    throw new Error(
      `Another humble-dl instance appears to be running on ${downloadFolder} (PID ${Deno.pid}).`,
    );
  }

  const token = crypto.randomUUID();
  const payload: LockFilePayload = {
    pid: Deno.pid,
    token,
    command,
    createdAt: new Date().toISOString(),
  };
  const encoded = new TextEncoder().encode(JSON.stringify(payload, null, 2));

  // Primary path: kernel-enforced advisory lock via FsFile.tryLock(true)
  let lockFile: Deno.FsFile | undefined;
  try {
    lockFile = await Deno.open(lockPath, {
      read: true,
      write: true,
      create: true,
    });
    const tryLockFn = (lockFile as unknown as {
      tryLock?: (exclusive?: boolean) => Promise<boolean>;
    }).tryLock;

    if (typeof tryLockFn === "function") {
      const acquired = await tryLockFn.call(lockFile, true);
      if (!acquired) {
        let existingPid: number | undefined;
        let existingCmd: string | undefined;
        try {
          const raw = await Deno.readTextFile(lockPath);
          const existing = JSON.parse(raw) as Partial<LockFilePayload>;
          existingPid = existing.pid;
          existingCmd = existing.command;
        } catch {
          // ignore
        }
        lockFile.close();
        lockFile = undefined;
        const ownerInfo = existingPid !== undefined
          ? ` (PID ${existingPid}${
            existingCmd ? `, command "${existingCmd}"` : ""
          })`
          : "";
        throw new Error(
          `Another humble-dl instance appears to be running on ${downloadFolder}${ownerInfo}. Remove ${lockPath} if the previous process exited unexpectedly.`,
        );
      }

      // Guard against stale lockfile with a live external PID written by an older version
      try {
        const prevRaw = await Deno.readTextFile(lockPath);
        if (prevRaw.trim()) {
          const prev = JSON.parse(prevRaw) as Partial<LockFilePayload>;
          if (
            typeof prev.pid === "number" &&
            prev.pid !== Deno.pid &&
            prev.token &&
            Deno.build.os !== "windows" &&
            isProcessAlive(prev.pid)
          ) {
            // Note: because we hold the kernel exclusive lock, any current-version process
            // would have blocked tryLock above. Only an un-flocked older lockfile with a
            // live PID reaches here; check age < 24h before failing.
            const createdMs = prev.createdAt ? Date.parse(prev.createdAt) : NaN;
            const ageMs = Number.isFinite(createdMs)
              ? Date.now() - createdMs
              : Infinity;
            if (ageMs < STALE_LOCK_MAX_AGE_MS) {
              // Check if process cmdline looks like deno/humble (or keep test PIDs respected)
              lockFile.close();
              lockFile = undefined;
              throw new Error(
                `Another humble-dl instance appears to be running on ${downloadFolder} (PID ${prev.pid}${
                  prev.command ? `, command "${prev.command}"` : ""
                }). Remove ${lockPath} if the previous process exited unexpectedly.`,
              );
            }
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("Another humble-dl")) {
          throw err;
        }
        // Corrupt or empty previous lockfile — overwrite cleanly
      }

      const heldFile = lockFile!;
      await heldFile.truncate(0);
      await heldFile.seek(0, Deno.SeekMode.Start);
      await writeAll(heldFile, encoded);

      inProcessLocks.add(lockMapKey);
      let released = false;
      return {
        lockPath,
        release: () => {
          if (released) return;
          released = true;
          inProcessLocks.delete(lockMapKey);
          const removeIfOwned = () => {
            try {
              const current = JSON.parse(
                Deno.readTextFileSync(lockPath),
              ) as Partial<LockFilePayload>;
              if (current.token === token) {
                Deno.removeSync(lockPath);
              }
            } catch {
              // ignore
            }
          };
          if (Deno.build.os === "windows") {
            try {
              heldFile.unlockSync();
            } catch {
              // ignore
            }
            try {
              heldFile.close();
            } catch {
              // ignore
            }
            removeIfOwned();
          } else {
            removeIfOwned();
            try {
              heldFile.unlockSync();
            } catch {
              // ignore
            }
            try {
              heldFile.close();
            } catch {
              // ignore
            }
          }
        },
      };
    }
    lockFile.close();
    lockFile = undefined;
  } catch (err) {
    try {
      lockFile?.close();
    } catch {
      // ignore
    }
    if (err instanceof Error && err.message.includes("Another humble-dl")) {
      throw err;
    }
    // Fall through to O_CREAT|O_EXCL fallback if tryLock unavailable on this FS
  }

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

      inProcessLocks.add(lockMapKey);
      let released = false;
      return {
        lockPath,
        release: () => {
          if (released) return;
          released = true;
          inProcessLocks.delete(lockMapKey);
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
        // On POSIX, never evict a live process solely due to >24h age
        if (
          (Deno.build.os === "windows" && ageMs > STALE_LOCK_MAX_AGE_MS) ||
          (typeof existingPid === "number" && !isProcessAlive(existingPid))
        ) {
          stale = true;
        }
      } catch {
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
