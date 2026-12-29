import { yellow } from "@std/fmt/colors";
import { dirname, resolve, SEPARATOR } from "@std/path";
import { sanitizeFilename } from "./generic.ts";

export const IS_CASE_INSENSITIVE_FS = Deno.build.os === "windows" ||
  Deno.build.os === "darwin";

export function normalizeFsKey(pathStr: string): string {
  const resolved = resolve(pathStr);
  return IS_CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

// Memoized set of directory paths already created during this process run
const ensuredDirs = new Set<string>();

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
  const maxAttempts = Deno.build.os === "windows" ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await Deno.rename(from, to);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isRetryableWindowsErr =
        err instanceof Deno.errors.PermissionDenied ||
        err instanceof Deno.errors.Busy ||
        /os error (?:5|32|33)\b|sharing violation|being used by another process/i
          .test(msg);
      if (attempt < maxAttempts && isRetryableWindowsErr) {
        await new Promise((r) => setTimeout(r, attempt * 60));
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
  options?: { mode?: number },
): Promise<void> {
  const resolved = resolve(filePath);
  const parent = dirname(resolved);
  const tmpPath = `${resolved}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const writeOpts = options?.mode !== undefined && Deno.build.os !== "windows"
    ? { mode: options.mode }
    : undefined;
  try {
    try {
      await ensureDirCached(parent);
      if (typeof data === "string") {
        await Deno.writeTextFile(tmpPath, data, writeOpts);
      } else {
        await Deno.writeFile(tmpPath, data, writeOpts);
      }
    } catch (err) {
      // Directory may have been removed externally since being cached — retry once
      if (err instanceof Deno.errors.NotFound) {
        forgetEnsuredDir(parent);
        await ensureDirCached(parent);
        if (typeof data === "string") {
          await Deno.writeTextFile(tmpPath, data, writeOpts);
        } else {
          await Deno.writeFile(tmpPath, data, writeOpts);
        }
      } else {
        throw err;
      }
    }
    if (options?.mode !== undefined && Deno.build.os !== "windows") {
      await Deno.chmod(tmpPath, options.mode).catch(() => {});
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

/**
 * Writes the entire byte slice to an open `Deno.FsFile`, looping until all bytes are written.
 */
export async function writeAll(
  file: Deno.FsFile,
  data: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const slice = offset === 0 ? data : data.subarray(offset);
    const n = await file.write(slice);
    if (n <= 0) {
      throw new Error("Short write: wrote 0 bytes");
    }
    offset += n;
  }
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
  await writeFileAtomic(filePath, JSON.stringify(contents, null, 2));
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
 * Probes whether `.humble-dl.lock` in `downloadFolder` exists and is currently held
 * by a live process using kernel `FsFile.tryLock(true)` (works reliably on Windows too,
 * where `isProcessAlive` cannot safely inspect arbitrary external PIDs).
 */
const lockTextDecoder = new TextDecoder();

async function readOpenFileText(
  file: Deno.FsFile,
  maxBytes = 16_384,
): Promise<string> {
  await file.seek(0, Deno.SeekMode.Start);
  const buf = new Uint8Array(maxBytes);
  let total = 0;
  while (total < maxBytes) {
    const n = await file.read(buf.subarray(total));
    if (n === null || n === 0) break;
    total += n;
  }
  return lockTextDecoder.decode(buf.subarray(0, total));
}

function parseLockPayloadText(raw: string): Partial<LockFilePayload> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Partial<LockFilePayload>)
      : {};
  } catch {
    return {};
  }
}

export async function probeLockHeld(downloadFolder: string): Promise<{
  exists: boolean;
  held: boolean;
  lockPath: string;
  pid?: number;
  command?: string;
  createdAt?: string;
}> {
  const lockPath = resolve(downloadFolder, LOCK_FILE_NAME);
  let exists = false;
  try {
    const st = await Deno.stat(lockPath);
    exists = st.isFile;
  } catch {
    return { exists: false, held: false, lockPath };
  }
  if (!exists) return { exists: false, held: false, lockPath };

  let pid: number | undefined;
  let command: string | undefined;
  let createdAt: string | undefined;
  const applyPayload = (parsed: Partial<LockFilePayload>) => {
    if (typeof parsed.pid === "number") pid = parsed.pid;
    if (typeof parsed.command === "string") command = parsed.command;
    if (typeof parsed.createdAt === "string") createdAt = parsed.createdAt;
  };

  if (Deno.build.os !== "windows") {
    try {
      applyPayload(parseLockPayloadText(await Deno.readTextFile(lockPath)));
    } catch {
      // ignore
    }
  }

  const lockMapKey = normalizeFsKey(lockPath);
  if (inProcessLocks.has(lockMapKey)) {
    return { exists: true, held: true, lockPath, pid, command, createdAt };
  }

  let file: Deno.FsFile | undefined;
  try {
    file = await Deno.open(lockPath, { read: true, write: true });
    const tryLockFn = (file as unknown as {
      tryLock?: (exclusive?: boolean) => Promise<boolean>;
    }).tryLock;
    if (typeof tryLockFn === "function") {
      const acquired = await tryLockFn.call(file, true);
      if (acquired) {
        try {
          applyPayload(parseLockPayloadText(await readOpenFileText(file)));
        } catch {
          // ignore
        }
        try {
          file.unlockSync();
        } catch {
          // ignore
        }
        // Kernel lock was NOT held. On POSIX, also double-check un-flocked legacy lock PIDs.
        if (
          Deno.build.os !== "windows" &&
          typeof pid === "number" &&
          isProcessAlive(pid)
        ) {
          const createdMs = createdAt ? Date.parse(createdAt) : NaN;
          const ageMs = Number.isFinite(createdMs)
            ? Date.now() - createdMs
            : Infinity;
          if (ageMs < STALE_LOCK_MAX_AGE_MS) {
            return {
              exists: true,
              held: true,
              lockPath,
              pid,
              command,
              createdAt,
            };
          }
        }
        return { exists: true, held: false, lockPath, pid, command, createdAt };
      }
      return { exists: true, held: true, lockPath, pid, command, createdAt };
    }
  } catch (err) {
    // On Windows, opening a locked file for write can throw PermissionDenied/Busy
    if (
      err instanceof Deno.errors.PermissionDenied ||
      err instanceof Deno.errors.Busy
    ) {
      return { exists: true, held: true, lockPath, pid, command, createdAt };
    }
  } finally {
    try {
      file?.close();
    } catch {
      // ignore
    }
  }

  // Fallback if tryLock is unavailable on this FS
  const alive = typeof pid === "number" && isProcessAlive(pid);
  return { exists: true, held: alive, lockPath, pid, command, createdAt };
}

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
  // Loops up to 3 times to guard against the POSIX `flock + unlink` inode race where
  // another holder unlinks the old lockfile right between our open() and tryLock().
  let lockFile: Deno.FsFile | undefined;
  try {
    for (let flockAttempt = 0; flockAttempt < 3; flockAttempt++) {
      lockFile = await Deno.open(lockPath, {
        read: true,
        write: true,
        create: true,
      });
      const tryLockFn = (lockFile as unknown as {
        tryLock?: (exclusive?: boolean) => Promise<boolean>;
      }).tryLock;

      if (typeof tryLockFn !== "function") {
        lockFile.close();
        lockFile = undefined;
        break;
      }

      const acquired = await tryLockFn.call(lockFile, true);
      if (!acquired) {
        let existingPid: number | undefined;
        let existingCmd: string | undefined;
        // On Windows, mandatory LockFileEx blocks reading a locked file even on the same handle
        if (Deno.build.os !== "windows") {
          try {
            const existing = parseLockPayloadText(
              await readOpenFileText(lockFile),
            );
            existingPid = existing.pid;
            existingCmd = existing.command;
          } catch {
            // ignore
          }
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

      // POSIX inode verification: ensure the locked fd still points to the live directory entry
      if (Deno.build.os !== "windows") {
        let sameInode = true;
        try {
          const [fdStat, pathStat] = await Promise.all([
            lockFile.stat(),
            Deno.stat(lockPath),
          ]);
          if (
            fdStat.ino !== null &&
            pathStat.ino !== null &&
            (fdStat.ino !== pathStat.ino || fdStat.dev !== pathStat.dev)
          ) {
            sameInode = false;
          }
        } catch {
          sameInode = false;
        }
        if (!sameInode) {
          try {
            lockFile.unlockSync();
          } catch {
            // ignore
          }
          lockFile.close();
          lockFile = undefined;
          continue;
        }
      }

      // Guard against stale lockfile with a live external PID written by an older version
      // Read from the already-open locked handle (safe on both POSIX and Windows).
      if (Deno.build.os !== "windows") {
        try {
          const prev = parseLockPayloadText(await readOpenFileText(lockFile));
          if (
            typeof prev.pid === "number" &&
            prev.pid !== Deno.pid &&
            prev.token &&
            isProcessAlive(prev.pid)
          ) {
            const createdMs = prev.createdAt ? Date.parse(prev.createdAt) : NaN;
            const ageMs = Number.isFinite(createdMs)
              ? Date.now() - createdMs
              : Infinity;
            if (ageMs < STALE_LOCK_MAX_AGE_MS) {
              try {
                lockFile.unlockSync();
              } catch {
                // ignore
              }
              lockFile.close();
              lockFile = undefined;
              throw new Error(
                `Another humble-dl instance appears to be running on ${downloadFolder} (PID ${prev.pid}${
                  prev.command ? `, command "${prev.command}"` : ""
                }). Remove ${lockPath} if the previous process exited unexpectedly.`,
              );
            }
          }
        } catch (err) {
          if (
            err instanceof Error && err.message.includes("Another humble-dl")
          ) {
            throw err;
          }
          // Corrupt or empty previous lockfile — overwrite cleanly
        }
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
        await writeAll(f, encoded);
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
