import { WalkEntry } from "@std/fs/walk";
import { dirname, resolve } from "@std/path";
import { forgetEnsuredDir, LOCK_FILE_NAME, normalizeFsKey } from "./fsStore.ts";
import { Options } from "../types/general.ts";

const SKIP_FILE_EXT_RE = /\.(?:json|log|tmp|lock|ndjson|bak)$/i;
const SKIP_FILE_WITH_PART_EXT_RE = /\.(?:json|log|tmp|lock|ndjson|bak|part)$/i;
const SKIP_STAGING_DIR_RE = /\.(?:extract|old|cbr2cbz)\.tmp$/i;
const ROTATED_LOG_RE = /^humblebundle\.log\.\d+$/i;
export const CHECKSUM_MANIFEST_FILES = new Set(["SHA1SUMS", "MD5SUMS"]);
export const MOUNT_SENTINEL_FILE_NAME = ".humble-dl.mount-id";
const INTERNAL_ROOT_FILES = new Set([
  "library.db",
  "library.db-wal",
  "library.db-shm",
  "library.db-journal",
  "cookie.txt",
  MOUNT_SENTINEL_FILE_NAME,
]);

const WALK_DIR_CONCURRENCY = 8;
const PATH_SEP = Deno.build.os === "windows" ? "\\" : "/";
const textDecoder = new TextDecoder();

/**
 * Joins an already-resolved directory path and child entry name without `resolve()` overhead.
 */
function joinResolved(dir: string, name: string): string {
  return dir.endsWith(PATH_SEP) || dir.endsWith("/")
    ? `${dir}${name}`
    : `${dir}${PATH_SEP}${name}`;
}

/**
 * Shared recursive file collector (skips symlinks) for trash, doctor, and maintenance commands.
 */
export async function collectFilesRecursive(
  rootDir: string,
  options?: {
    skipDir?: (fullPath: string, name: string) => boolean;
    includeFile?: (fullPath: string, name: string) => boolean;
  },
): Promise<string[]> {
  const out: string[] = [];
  const pending: string[] = [resolve(rootDir)];
  while (pending.length > 0) {
    const batch = pending.splice(0, WALK_DIR_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (dir) => {
        const files: string[] = [];
        const subDirs: string[] = [];
        try {
          for await (const entry of Deno.readDir(dir)) {
            if (entry.isSymlink) continue;
            const full = joinResolved(dir, entry.name);
            if (entry.isDirectory) {
              if (!options?.skipDir?.(full, entry.name)) {
                subDirs.push(full);
              }
            } else if (entry.isFile) {
              if (
                !options?.includeFile || options.includeFile(full, entry.name)
              ) {
                files.push(full);
              }
            }
          }
        } catch {
          // Directory missing or unreadable
        }
        return { files, subDirs };
      }),
    );
    for (const r of results) {
      for (const d of r.subDirs) pending.push(d);
      for (const f of r.files) out.push(f);
    }
  }
  return out;
}

/**
 * Async generator yielding all existing non-JSON, non-log, non-internal files in `downloadFolder`.
 * Uses a rolling concurrent worker queue (up to 8 active `Deno.readDir` calls without wave barriers)
 * and OS-aware case-sensitivity matching (`normalizeFsKey`) for `skipDirPaths`.
 */
export async function* walkExistingFiles(
  options: Options,
  includePartFiles = false,
  skipDirPaths?: ReadonlySet<string>,
): AsyncGenerator<WalkEntry> {
  const extSkipRe = includePartFiles
    ? SKIP_FILE_EXT_RE
    : SKIP_FILE_WITH_PART_EXT_RE;
  const rootDir = resolve(options.downloadFolder);

  const scanOneDir = async (
    dir: string,
  ): Promise<{ files: WalkEntry[]; subDirs: string[] }> => {
    const files: WalkEntry[] = [];
    const subDirs: string[] = [];
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (entry.isSymlink) continue;
        const fullPath = joinResolved(dir, entry.name);
        if (entry.isDirectory) {
          const lowerDir = entry.name.toLowerCase();
          if (lowerDir === ".trash" || SKIP_STAGING_DIR_RE.test(lowerDir)) {
            continue;
          }
          if (skipDirPaths && skipDirPaths.has(normalizeFsKey(fullPath))) {
            continue;
          }
          subDirs.push(fullPath);
        } else if (entry.isFile) {
          const lowerName = entry.name.toLowerCase();
          if (
            entry.name === LOCK_FILE_NAME ||
            extSkipRe.test(entry.name) ||
            lowerName.endsWith(".part.meta") ||
            (dir === rootDir &&
              (CHECKSUM_MANIFEST_FILES.has(entry.name.toUpperCase()) ||
                INTERNAL_ROOT_FILES.has(lowerName) ||
                ROTATED_LOG_RE.test(lowerName)))
          ) {
            continue;
          }
          files.push({
            path: fullPath,
            name: entry.name,
            isFile: true,
            isDirectory: false,
            isSymlink: false,
          });
        }
      }
    } catch {
      // Directory missing or unreadable
    }
    return { files, subDirs };
  };

  const pendingDirs: string[] = [rootDir];
  const completed: Array<{ files: WalkEntry[]; subDirs: string[] }> = [];
  let inFlightCount = 0;
  let notifyReady: (() => void) | undefined;

  const scheduleMore = () => {
    while (inFlightCount < WALK_DIR_CONCURRENCY && pendingDirs.length > 0) {
      const dir = pendingDirs.pop()!;
      inFlightCount++;
      scanOneDir(dir).then((res) => {
        inFlightCount--;
        completed.push(res);
        if (notifyReady) {
          const fn = notifyReady;
          notifyReady = undefined;
          fn();
        }
      });
    }
  };

  scheduleMore();
  while (
    completed.length > 0 || inFlightCount > 0 || pendingDirs.length > 0
  ) {
    if (completed.length === 0) {
      await new Promise<void>((res) => {
        notifyReady = res;
      });
    }
    while (completed.length > 0) {
      const result = completed.shift()!;
      for (const d of result.subDirs) pendingDirs.push(d);
      scheduleMore();
      for (const f of result.files) yield f;
    }
  }
}

/**
 * Stats a list of file paths in bounded concurrent batches (avoids sequential
 * `Deno.stat` bottlenecks on NAS / SMB / FUSE mounts).
 */
export async function statFilesBatched(
  paths: string[],
  batchSize = 32,
): Promise<Map<string, Deno.FileInfo>> {
  const results = new Map<string, Deno.FileInfo>();
  for (let i = 0; i < paths.length; i += batchSize) {
    const batch = paths.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (p) => {
        try {
          const st = await Deno.stat(p);
          results.set(p, st);
        } catch {
          // File disappeared or unreadable
        }
      }),
    );
  }
  return results;
}

/**
 * Recursively removes empty subfolders within a directory, returning `true` when
 * `folder` itself was removed so parents skip guaranteed-`ENOTEMPTY` syscalls.
 * Bounds concurrency cleanly across levels instead of exponential fan-out.
 */
export async function deleteEmptyFolders(
  folder: string,
  isRoot = true,
  maxConcurrency = 16,
): Promise<boolean> {
  try {
    const subDirs: string[] = [];
    let hasNonRemovableEntries = false;
    for await (const entry of Deno.readDir(folder)) {
      if (entry.isDirectory && entry.name.toLowerCase() !== ".trash") {
        subDirs.push(resolve(folder, entry.name));
      } else {
        hasNonRemovableEntries = true;
      }
    }
    let remainingSubDirs = subDirs.length;
    if (subDirs.length > 0) {
      const childConcurrency = Math.max(1, Math.min(maxConcurrency, 8));
      for (let i = 0; i < subDirs.length; i += childConcurrency) {
        const results = await Promise.all(
          subDirs.slice(i, i + childConcurrency).map((d) =>
            deleteEmptyFolders(
              d,
              false,
              Math.max(1, Math.floor(maxConcurrency / 2)),
            )
          ),
        );
        for (const removed of results) {
          if (removed) remainingSubDirs--;
        }
      }
    }

    if (!isRoot && !hasNonRemovableEntries && remainingSubDirs === 0) {
      await Deno.remove(folder);
      forgetEnsuredDir(folder);
      return true;
    }
  } catch {
    // Suppress expected errors when directory is not empty or unreadable
  }
  return false;
}

export interface FilesystemCapabilities {
  fsType?: string;
  mountPoint?: string;
  supportsHardlinks: boolean;
  maxFileSizeBytes?: number;
  warnings: string[];
}

const FAT32_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024 - 1; // 4 GiB - 1

/**
 * Inspects target filesystem characteristics (FAT32 4 GiB cap, exFAT/vfat lack of hardlinks)
 * for USB portability pre-flight warnings in `doctor` and sync commands.
 */
export async function inspectFilesystemCapabilities(
  targetDir: string,
  plannedItems?: ReadonlyArray<{ filePath: string; file_size?: number }>,
  needsHardlinks = false,
): Promise<FilesystemCapabilities> {
  const existingPath = await findExistingAncestor(targetDir);
  let fsType: string | undefined;
  let mountPoint: string | undefined;
  const warnings: string[] = [];

  try {
    if (Deno.build.os === "linux") {
      const mountsText = await Deno.readTextFile("/proc/mounts");
      let bestLen = -1;
      for (const line of mountsText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const cols = line.split(/\s+/);
        if (cols.length < 3) continue;
        const mnt = cols[1].replaceAll("\\040", " ");
        const fst = cols[2].toLowerCase();
        if (
          (existingPath === mnt ||
            existingPath.startsWith(mnt === "/" ? "/" : `${mnt}/`)) &&
          mnt.length > bestLen
        ) {
          bestLen = mnt.length;
          mountPoint = mnt;
          fsType = fst;
        }
      }
    } else if (Deno.build.os === "windows") {
      const driveMatch = existingPath.match(/^([A-Za-z]):/);
      if (driveMatch) {
        const { success, stdout } = await new Deno.Command("powershell", {
          args: [
            "-NoProfile",
            "-Command",
            `(Get-Volume -DriveLetter '${
              driveMatch[1].toUpperCase()
            }').FileSystemType`,
          ],
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        if (success) {
          fsType = textDecoder.decode(stdout).trim().toLowerCase() || undefined;
          mountPoint = `${driveMatch[1].toUpperCase()}:\\`;
        }
      }
    }
  } catch {
    // Ignore mount inspection errors
  }

  const isFat32 = Boolean(
    fsType && /^(?:vfat|fat32|msdos|fat)$/i.test(fsType),
  );
  const isExfat = Boolean(fsType && /^exfat$/i.test(fsType));
  const supportsHardlinks = !isFat32 && !isExfat;
  const maxFileSizeBytes = isFat32 ? FAT32_MAX_FILE_BYTES : undefined;

  if (needsHardlinks && !supportsHardlinks) {
    warnings.push(
      `Target filesystem (${fsType}) does not support POSIX hardlinks; --link-duplicates / --dedup-disk will be skipped or fall back to copies.`,
    );
  }

  if (plannedItems && plannedItems.length > 0) {
    if (maxFileSizeBytes !== undefined) {
      const oversized = plannedItems.filter(
        (it) => (it.file_size ?? 0) > maxFileSizeBytes,
      );
      if (oversized.length > 0) {
        warnings.push(
          `${oversized.length} item(s) exceed FAT32's 4 GiB file size limit (e.g. ${
            oversized[0].filePath
          }). Consider formatting as exFAT/ext4/NTFS.`,
        );
      }
    }
    const longPaths = plannedItems.filter((it) => it.filePath.length > 250);
    if (longPaths.length > 0) {
      warnings.push(
        `${longPaths.length} planned path(s) exceed 250 characters (may hit Windows MAX_PATH if mounted on Windows without LongPathsEnabled).`,
      );
    }
  }

  return {
    fsType,
    mountPoint,
    supportsHardlinks,
    maxFileSizeBytes,
    warnings,
  };
}

/**
 * Walks up from `targetDir` until an existing directory is found (so disk-space
 * checks succeed even when a brand-new download folder has not been created yet).
 */
async function findExistingAncestor(targetDir: string): Promise<string> {
  let cur = resolve(targetDir);
  while (true) {
    try {
      await Deno.stat(cur);
      return cur;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

/**
 * Returns available free disk space (in bytes) on the filesystem containing `targetDir`,
 * or `undefined` if it cannot be determined. Handles mount names with spaces on POSIX/macOS,
 * non-existent child folders, and Windows drive letters + UNC shares.
 */
export async function getAvailableDiskSpaceBytes(
  targetDir: string,
): Promise<number | undefined> {
  const existingPath = await findExistingAncestor(targetDir);
  try {
    if (Deno.build.os === "windows") {
      const driveMatch = existingPath.match(/^([A-Za-z]):/);
      if (driveMatch) {
        const driveLetter = driveMatch[1].toUpperCase();
        const { success, stdout } = await new Deno.Command("powershell", {
          args: [
            "-NoProfile",
            "-Command",
            `(Get-PSDrive -Name '${driveLetter}').Free`,
          ],
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        if (!success) return undefined;
        const num = Number(textDecoder.decode(stdout).trim());
        return Number.isFinite(num) && num >= 0 ? num : undefined;
      }
      // UNC path (`\\server\share\...`)
      if (existingPath.startsWith("\\\\")) {
        const escaped = existingPath.replaceAll("'", "''");
        const { success, stdout } = await new Deno.Command("powershell", {
          args: [
            "-NoProfile",
            "-Command",
            `$fso = New-Object -ComObject Scripting.FileSystemObject; $fso.GetDrive($fso.GetDriveName('${escaped}')).AvailableSpace`,
          ],
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        if (!success) return undefined;
        const num = Number(textDecoder.decode(stdout).trim());
        return Number.isFinite(num) && num >= 0 ? num : undefined;
      }
      return undefined;
    }

    const { success, stdout } = await new Deno.Command("df", {
      args: ["-Pk", existingPath],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) return undefined;
    const lines = textDecoder.decode(stdout).trim().split(/\r?\n/);
    if (lines.length < 2) return undefined;
    const dataLine = lines[lines.length - 1].trim();
    const cols = dataLine.split(/\s+/);
    // Anchor from the `%` capacity column so filesystem names containing spaces don't shift indices:
    // `<fs...> <1024-blocks> <Used> <Available> <Capacity%> <Mounted on...>`
    const pctIdx = cols.findIndex((c) => /^\d+%$/.test(c));
    const availCol = pctIdx >= 1 ? cols[pctIdx - 1] : cols[3];
    const availKb = Number(availCol);
    return Number.isFinite(availKb) && availKb >= 0
      ? availKb * 1024
      : undefined;
  } catch {
    return undefined;
  }
}
