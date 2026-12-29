import { resolve } from "@std/path";
import {
  ensureDirCached,
  forgetEnsuredDir,
  IS_CASE_INSENSITIVE_FS,
  renameWithWindowsRetry,
} from "./fsStore.ts";
import { MultiBarWrapper } from "./progressWrapper.ts";
import {
  extractZipArchive,
  isSafeArchiveEntryPath,
  withZipArchive,
} from "./zipReader.ts";

const EXTRACTABLE_ARCHIVE_RE =
  /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;

// Per-destination in-flight lock so concurrent archives sharing a stem never race
const inFlightExtractions = new Map<string, Promise<ExtractArchiveResult>>();
const activeStagingDirs = new Set<string>();

/**
 * Registers a temporary staging directory for synchronous cleanup on SIGINT/SIGTERM.
 */
export function registerActiveStagingDir(dir: string): void {
  activeStagingDirs.add(dir);
}

/**
 * Unregisters a temporary staging directory once finalized or cleaned up.
 */
export function unregisterActiveStagingDir(dir: string): void {
  activeStagingDirs.delete(dir);
}

/**
 * Removes any in-flight extraction staging directories synchronously during SIGINT/SIGTERM.
 */
export function cleanupActiveStagingDirsSync(): void {
  for (const dir of activeStagingDirs) {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  }
  activeStagingDirs.clear();
}

/**
 * Checks whether a file path is an extractable archive
 * (`.zip`, `.tar`, `.tar.gz`, `.tgz`, `.tar.bz2`, `.tbz2`, `.tar.xz`, `.txz`).
 */
export function isExtractableArchive(filePath: string): boolean {
  return EXTRACTABLE_ARCHIVE_RE.test(filePath);
}

/**
 * Returns the target directory path where an archive will be extracted.
 */
export function getExtractedDirPath(filePath: string): string {
  return resolve(filePath.replace(EXTRACTABLE_ARCHIVE_RE, ""));
}

export type ExtractArchiveResult = "extracted" | "already_exists" | "failed";

// Matches GNU (`2025-01-01 12:34 path`) and BSD (`Jan  1 12:34 path` / `Jan  1  2025 path`) `tar -tvf` lines
const TAR_TVF_ENTRY_RE =
  /(?:\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4}))\s+(.+)$/;

const FORBIDDEN_TAR_MODE_PREFIXES = new Set(["l", "h", "c", "b", "p"]);

function getCLocaleEnv(): Record<string, string> | undefined {
  if (Deno.build.os === "windows") return undefined;
  try {
    return { ...Deno.env.toObject(), LC_ALL: "C" };
  } catch {
    return undefined;
  }
}

async function validateTarEntries(
  archivePath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const listCmd = new Deno.Command("tar", {
      args: ["-tvf", archivePath],
      env: getCLocaleEnv(),
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      signal,
    });
    const { success, stdout } = await listCmd.output();
    if (!success) return false;
    const lines = new TextDecoder().decode(stdout).split(/\r?\n/);
    let needFallbackTf = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      // Reject symlinks ('l'), hardlinks ('h'), char/block devices ('c'/'b'), and FIFOs ('p')
      if (FORBIDDEN_TAR_MODE_PREFIXES.has(line[0])) {
        return false;
      }
      const m = TAR_TVF_ENTRY_RE.exec(line);
      if (m?.[1]) {
        const cleaned = m[1].replace(/^\.\//, "");
        if (cleaned && !isSafeArchiveEntryPath(cleaned, destDir)) {
          return false;
        }
      } else {
        needFallbackTf = true;
      }
    }

    // Only run a second `-tf` decompression pass if `tar -tvf` produced an unusual line format
    if (needFallbackTf) {
      const nameCmd = new Deno.Command("tar", {
        args: ["-tf", archivePath],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal,
      });
      const nameRes = await nameCmd.output();
      if (!nameRes.success) return false;
      const names = new TextDecoder().decode(nameRes.stdout).split(/\r?\n/);
      for (const name of names) {
        const cleaned = name.replace(/^\.\//, "");
        if (!cleaned) continue;
        if (!isSafeArchiveEntryPath(cleaned, destDir)) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function runExternalZipExtract(
  archivePath: string,
  stagingDir: string,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<boolean> {
  // Pre-validate every entry path & symlink bit; fail closed if Central Directory is unreadable
  const validation = await withZipArchive(archivePath, (archive) => {
    for (const entry of archive.entries) {
      if (entry.isSymlink) {
        progress?.debug?.(
          `Blocked symlink ZIP entry "${entry.fileName}" before external extract: ${archivePath}`,
        );
        return Promise.resolve(false);
      }
      if (!isSafeArchiveEntryPath(entry.fileName, stagingDir)) {
        progress?.debug?.(
          `Blocked unsafe ZIP entry path "${entry.fileName}" before external extract: ${archivePath}`,
        );
        return Promise.resolve(false);
      }
    }
    return Promise.resolve(true);
  });
  if (validation !== true) {
    return false;
  }

  // On Windows, `unzip` is usually unavailable while built-in `tar.exe` natively supports `.zip`
  const tryTarFirst = Deno.build.os === "windows";
  const runners: Array<() => Promise<boolean>> = [
    async () => {
      try {
        const { code } = await new Deno.Command("unzip", {
          args: ["-q", "-o", archivePath, "-d", stagingDir],
          stdin: "null",
          stdout: "null",
          stderr: "null",
          signal,
        }).output();
        if (code === 1) {
          progress?.debug?.(
            `unzip completed with non-fatal warnings (code 1): ${archivePath}`,
          );
        }
        return code === 0 || code === 1;
      } catch {
        return false;
      }
    },
    async () => {
      try {
        const { success } = await new Deno.Command("tar", {
          args: ["-xf", archivePath, "-C", stagingDir],
          stdin: "null",
          stdout: "null",
          stderr: "null",
          signal,
        }).output();
        return success;
      } catch {
        return false;
      }
    },
  ];
  if (tryTarFirst) runners.reverse();

  for (const run of runners) {
    if (signal?.aborted) return false;
    if (await run()) return true;
  }
  return false;
}

async function runArchiveExtraction(
  filePath: string,
  destDir: string,
  overwrite: boolean,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<ExtractArchiveResult> {
  if (signal?.aborted) return "failed";
  let dirExistedBefore = false;
  try {
    const st = await Deno.stat(destDir);
    if (!st.isDirectory) {
      return "failed";
    }
    if (!overwrite) return "already_exists";
    dirExistedBefore = true;
  } catch {
    // Directory does not exist yet
  }

  const archivePath = resolve(filePath);
  const lower = archivePath.toLowerCase();
  const stagingDir = `${destDir}.${
    crypto.randomUUID().slice(0, 8)
  }.extract.tmp`;
  activeStagingDirs.add(stagingDir);
  let extracted = false;

  try {
    await Deno.mkdir(stagingDir, { recursive: true });

    if (lower.endsWith(".zip")) {
      const pureResult = await extractZipArchive(archivePath, stagingDir, {
        signal,
      });
      if (pureResult === "extracted") {
        extracted = true;
      } else if (pureResult === "unsafe") {
        progress?.debug?.(
          `Blocked unsafe ZIP archive (path traversal / symlink / size limit): ${filePath}`,
        );
        extracted = false;
      } else if (pureResult === "unsupported") {
        extracted = await runExternalZipExtract(
          archivePath,
          stagingDir,
          progress,
          signal,
        );
      } else {
        extracted = false;
      }
    } else {
      const safe = await validateTarEntries(archivePath, stagingDir, signal);
      if (!safe) {
        progress?.debug?.(
          `Blocked unsafe or unreadable tar archive: ${filePath}`,
        );
        extracted = false;
      } else {
        const tarArgs = Deno.build.os === "windows"
          ? ["-xf", archivePath, "-C", stagingDir]
          : ["--no-same-owner", "-xf", archivePath, "-C", stagingDir];
        let res = await new Deno.Command("tar", {
          args: tarArgs,
          stdin: "null",
          stdout: "null",
          stderr: "null",
          signal,
        }).output();
        if (!res.success && Deno.build.os !== "windows" && !signal?.aborted) {
          res = await new Deno.Command("tar", {
            args: ["-xf", archivePath, "-C", stagingDir],
            stdin: "null",
            stdout: "null",
            stderr: "null",
            signal,
          }).output();
        }
        extracted = res.success;
      }
    }

    if (!extracted || signal?.aborted) {
      await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
      return "failed";
    }

    if (dirExistedBefore) {
      const backupDir = `${destDir}.${crypto.randomUUID().slice(0, 8)}.old.tmp`;
      let swapCompleted = false;
      try {
        forgetEnsuredDir(destDir);
        await renameWithWindowsRetry(destDir, backupDir);
        await renameWithWindowsRetry(stagingDir, destDir);
        swapCompleted = true;
        // Only register backupDir for signal cleanup AFTER destDir is safely populated
        activeStagingDirs.add(backupDir);
        await Deno.remove(backupDir, { recursive: true }).catch(() => {});
      } catch {
        if (!swapCompleted) {
          await renameWithWindowsRetry(backupDir, destDir).catch(() => {});
        }
        await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
        return "failed";
      } finally {
        activeStagingDirs.delete(backupDir);
      }
    } else {
      await renameWithWindowsRetry(stagingDir, destDir);
    }

    await ensureDirCached(destDir);
    progress?.debug?.(`Extracted archive: ${filePath} -> ${destDir}`);
    return "extracted";
  } catch {
    await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
    return "failed";
  } finally {
    activeStagingDirs.delete(stagingDir);
  }
}

/**
 * Extracts a `.zip` or `.tar.*` / `.tgz` archive atomically into `<downloadPath>/<archiveStem>/`
 * and distinguishes freshly extracted archives from already-existing directories.
 */
export async function extractArchiveDetailed(
  filePath: string,
  overwrite = false,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<ExtractArchiveResult> {
  if (!isExtractableArchive(filePath) || signal?.aborted) return "failed";
  const destDir = getExtractedDirPath(filePath);
  const lockKey = IS_CASE_INSENSITIVE_FS ? destDir.toLowerCase() : destDir;

  while (inFlightExtractions.has(lockKey)) {
    const existing = inFlightExtractions.get(lockKey)!;
    const prevResult = await existing;
    if (signal?.aborted) return "failed";
    // If Caller A was aborted/failed, let a live Caller B attempt extraction itself
    if (
      prevResult === "extracted" ||
      (!overwrite && prevResult === "already_exists")
    ) {
      return prevResult;
    }
  }

  const task = runArchiveExtraction(
    filePath,
    destDir,
    overwrite,
    progress,
    signal,
  ).finally(() => {
    if (inFlightExtractions.get(lockKey) === task) {
      inFlightExtractions.delete(lockKey);
    }
  });
  inFlightExtractions.set(lockKey, task);
  return await task;
}
