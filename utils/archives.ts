import { resolve } from "@std/path";
import { ensureDirCached, forgetEnsuredDir } from "./fsStore.ts";
import { MultiBarWrapper } from "./progressWrapper.ts";
import { extractZipArchive, isSafeArchiveEntryPath } from "./zipReader.ts";

const EXTRACTABLE_ARCHIVE_RE =
  /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;

// Per-destination in-flight lock so concurrent archives sharing a stem never race
const inFlightExtractions = new Map<string, Promise<ExtractArchiveResult>>();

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

async function validateTarEntries(
  archivePath: string,
  destDir: string,
): Promise<boolean> {
  try {
    const listCmd = new Deno.Command("tar", {
      args: ["-tvf", archivePath],
      stdout: "piped",
      stderr: "null",
    });
    const { success, stdout } = await listCmd.output();
    if (!success) return false;
    const lines = new TextDecoder().decode(stdout).split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      // Reject symlinks ('l') and hardlinks ('h') in tar archives to prevent symlink escapes
      if (line.startsWith("l") || line.startsWith("h")) {
        return false;
      }
      // `tar -tvf` typically ends with the entry path (after 5+ whitespace-separated fields).
      // Run a second `-tf` pass below for exact filenames with spaces.
    }

    const nameCmd = new Deno.Command("tar", {
      args: ["-tf", archivePath],
      stdout: "piped",
      stderr: "null",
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
    return true;
  } catch {
    return false;
  }
}

async function runExternalZipExtract(
  archivePath: string,
  stagingDir: string,
  progress?: MultiBarWrapper,
): Promise<boolean> {
  // On Windows, `unzip` is usually unavailable while built-in `tar.exe` natively supports `.zip`
  const tryTarFirst = Deno.build.os === "windows";
  const runners: Array<() => Promise<boolean>> = [
    async () => {
      try {
        const { code } = await new Deno.Command("unzip", {
          args: ["-q", "-o", archivePath, "-d", stagingDir],
          stdout: "null",
          stderr: "null",
        }).output();
        // Info-ZIP exit code 1 indicates non-fatal warnings where extraction still succeeded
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
          stdout: "null",
          stderr: "null",
        }).output();
        return success;
      } catch {
        return false;
      }
    },
  ];
  if (tryTarFirst) runners.reverse();

  for (const run of runners) {
    if (await run()) return true;
  }
  return false;
}

async function runArchiveExtraction(
  filePath: string,
  destDir: string,
  overwrite: boolean,
  progress?: MultiBarWrapper,
): Promise<ExtractArchiveResult> {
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
  let extracted = false;

  try {
    await Deno.mkdir(stagingDir, { recursive: true });

    if (lower.endsWith(".zip")) {
      // Try pure-Deno streaming ZIP extraction first (zero external binary dependencies,
      // built-in zip-slip/symlink/size guards).
      const pureResult = await extractZipArchive(archivePath, stagingDir);
      if (pureResult === "extracted") {
        extracted = true;
      } else if (pureResult === "unsafe") {
        progress?.debug?.(
          `Blocked unsafe ZIP archive (path traversal / symlink / size limit): ${filePath}`,
        );
        extracted = false;
      } else if (pureResult === "unsupported") {
        // ZIP64 or non-Deflate compression method — fall back to external unzip/tar
        extracted = await runExternalZipExtract(
          archivePath,
          stagingDir,
          progress,
        );
      } else {
        extracted = false;
      }
    } else {
      // Validate tar archive entries before extracting to block tar-slip & symlink escapes
      const safe = await validateTarEntries(archivePath, stagingDir);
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
          stdout: "null",
          stderr: "null",
        }).output();
        // BSD/minimal tar may not support --no-same-owner; retry with standard flags
        if (!res.success && Deno.build.os !== "windows") {
          res = await new Deno.Command("tar", {
            args: ["-xf", archivePath, "-C", stagingDir],
            stdout: "null",
            stderr: "null",
          }).output();
        }
        extracted = res.success;
      }
    }

    if (!extracted) {
      await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
      return "failed";
    }

    // Atomically swap stagingDir into destDir
    if (dirExistedBefore) {
      const backupDir = `${destDir}.${crypto.randomUUID().slice(0, 8)}.old.tmp`;
      try {
        await Deno.rename(destDir, backupDir);
        await Deno.rename(stagingDir, destDir);
        await Deno.remove(backupDir, { recursive: true }).catch(() => {});
      } catch {
        // Restore previous directory if swap failed
        await Deno.rename(backupDir, destDir).catch(() => {});
        await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
        return "failed";
      }
    } else {
      await Deno.rename(stagingDir, destDir);
    }

    await ensureDirCached(destDir);
    progress?.debug?.(`Extracted archive: ${filePath} -> ${destDir}`);
    return "extracted";
  } catch {
    forgetEnsuredDir(stagingDir);
    await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
    return "failed";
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
): Promise<ExtractArchiveResult> {
  if (!isExtractableArchive(filePath)) return "failed";
  const destDir = getExtractedDirPath(filePath);
  const lockKey = Deno.build.os === "windows" || Deno.build.os === "darwin"
    ? destDir.toLowerCase()
    : destDir;

  const existing = inFlightExtractions.get(lockKey);
  if (existing) {
    return await existing;
  }

  const task = runArchiveExtraction(filePath, destDir, overwrite, progress)
    .finally(() => {
      if (inFlightExtractions.get(lockKey) === task) {
        inFlightExtractions.delete(lockKey);
      }
    });
  inFlightExtractions.set(lockKey, task);
  return await task;
}
