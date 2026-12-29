import { cyan, green, red, yellow } from "@std/fmt/colors";
import { resolve } from "@std/path";
import { formatBytes } from "./formatNumbers.ts";
import { probeLockHeld, readJsonFileStrict } from "./fsStore.ts";
import {
  getAvailableDiskSpaceBytes,
  inspectFilesystemCapabilities,
  statFilesBatched,
} from "./fsWalk.ts";
import { CookieExpiryInfo, parseSize } from "./generic.ts";
import { getHashBackendInfo } from "./hasher.ts";
import { writeRawStdout } from "./progressWrapper.ts";
import {
  checkpointSqliteWal,
  checkSqliteIntegrity,
  getSqliteFailedCount,
  SQLITE_CATALOG_FILENAME,
} from "./sqliteCatalog.ts";
import { Options } from "../types/general.ts";

export const MOUNT_SENTINEL_FILE = ".humble-dl.mount-id";
const ATOMIC_TMP_RE = /\.[0-9a-f]{8}\.tmp$/i;

/**
 * Unified USB/NAS mount guard shared between `index.ts` and `doctor.ts`.
 */
export async function checkMountGuard(
  downloadFolder: string,
): Promise<boolean> {
  const probes = [
    MOUNT_SENTINEL_FILE,
    SQLITE_CATALOG_FILENAME,
    "bundles.json",
    "checksums.json",
  ];
  for (const name of probes) {
    try {
      const st = await Deno.stat(resolve(downloadFolder, name));
      if (st.isFile) return true;
    } catch {
      // keep checking
    }
  }
  return false;
}

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
  fixed?: boolean;
}

export interface DoctorReport {
  healthy: boolean;
  downloadFolder: string;
  checks: DoctorCheckItem[];
  fixesApplied: string[];
}

/**
 * Runs local health diagnostics for the `doctor` command (`--fix` auto-repairs dead-PID
 * lockfiles, orphaned `.part`/`.extract.tmp`/`.old.tmp` artifacts, and backs up corrupt JSON).
 * Refuses to mutate active `.part`/JSON artifacts when a live PID currently holds the lockfile.
 */
export async function runDoctorDiagnostics(
  options: Options,
  cookieExpiry?: CookieExpiryInfo,
  browserCookieError?: Error,
): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];
  const fixesApplied: string[] = [];
  const rootDir = resolve(options.downloadFolder);
  const requestedFix = Boolean(options.fix && !options.dryRun);

  // 1. Download folder existence & permissions
  try {
    const st = await Deno.stat(rootDir);
    if (!st.isDirectory) {
      checks.push({
        name: "downloadFolder",
        status: "error",
        detail: `${rootDir} exists but is not a directory`,
      });
    } else if (options.dryRun) {
      checks.push({
        name: "downloadFolder",
        status: "ok",
        detail:
          `${rootDir} exists and is readable (write probe skipped in --dry-run)`,
      });
    } else {
      const probePath = resolve(
        rootDir,
        `.doctor-probe-${crypto.randomUUID().slice(0, 6)}.tmp`,
      );
      try {
        await Deno.writeTextFile(probePath, "ok");
        await Deno.remove(probePath);
        checks.push({
          name: "downloadFolder",
          status: "ok",
          detail: `${rootDir} is readable and writable`,
        });
      } catch (err) {
        checks.push({
          name: "downloadFolder",
          status: "error",
          detail: `Directory is not writable: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    }
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      checks.push({
        name: "downloadFolder",
        status: "warn",
        detail: `${rootDir} does not exist yet (will be created on sync)`,
      });
    } else {
      checks.push({
        name: "downloadFolder",
        status: "error",
        detail: `Cannot access ${rootDir}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  }

  // 2. Authentication token & cookie expiry
  if (browserCookieError && !options.authToken) {
    checks.push({
      name: "authToken",
      status: "error",
      detail: `Browser cookie import failed: ${browserCookieError.message}`,
    });
  } else if (!options.authToken) {
    checks.push({
      name: "authToken",
      status: "warn",
      detail: "No auth token or cookie.txt detected (offline commands only)",
    });
  } else if (
    cookieExpiry?.hasExpiredAuthCookie && !cookieExpiry.earliestAuthExpiresAt
  ) {
    checks.push({
      name: "authToken",
      status: "error",
      detail: "Auth cookie in cookie.txt is already expired — refresh cookies",
    });
  } else if (cookieExpiry?.earliestAuthExpiresAt) {
    const msLeft = cookieExpiry.earliestAuthExpiresAt.getTime() - Date.now();
    if (msLeft <= 0) {
      checks.push({
        name: "authToken",
        status: "error",
        detail:
          `Auth cookie expired at ${cookieExpiry.earliestAuthExpiresAt.toISOString()} — refresh cookies`,
      });
    } else {
      const hoursLeft = Math.round(msLeft / 3600_000);
      checks.push({
        name: "authToken",
        status: hoursLeft <= 48 ? "warn" : "ok",
        detail:
          `Auth cookie valid (~${hoursLeft}h remaining, expires ${cookieExpiry.earliestAuthExpiresAt.toISOString()})`,
      });
    }
  } else {
    checks.push({
      name: "authToken",
      status: "ok",
      detail:
        "Auth cookie/token present (use --check-auth for live verification)",
    });
  }

  // 3. Probe advisory lockfile via kernel `tryLock(true)` (works on Windows, macOS, and Linux)
  const lockProbe = await probeLockHeld(rootDir);
  let activeLiveLock = false;
  let lockCheckItem: DoctorCheckItem;

  if (lockProbe.exists) {
    const pid = lockProbe.pid;
    if (lockProbe.held) {
      activeLiveLock = true;
      lockCheckItem = {
        name: "lockfile",
        status: "warn",
        detail: `Active lockfile present at ${lockProbe.lockPath} (live PID ${
          pid ?? "unknown"
        })`,
      };
    } else if (requestedFix) {
      try {
        await Deno.remove(lockProbe.lockPath);
        fixesApplied.push(
          `Removed stale lockfile (dead PID ${pid ?? "unknown"})`,
        );
        lockCheckItem = {
          name: "lockfile",
          status: "ok",
          detail: `Removed stale lockfile (dead PID ${pid ?? "unknown"})`,
          fixed: true,
        };
      } catch {
        lockCheckItem = {
          name: "lockfile",
          status: "warn",
          detail:
            `Stale lockfile at ${lockProbe.lockPath} could not be removed`,
        };
      }
    } else {
      lockCheckItem = {
        name: "lockfile",
        status: "warn",
        detail: `Stale lockfile present at ${lockProbe.lockPath} (dead PID ${
          pid ?? "unknown"
        }; run \`doctor --fix\` to remove)`,
      };
    }
  } else {
    lockCheckItem = {
      name: "lockfile",
      status: "ok",
      detail: "No lockfile present",
    };
  }

  const applyFix = requestedFix && !activeLiveLock;

  // Check SQLite catalog status early so legacy migrated failed.json doesn't produce false warnings
  const sqliteCheck = await checkSqliteIntegrity(rootDir);
  const failedInDb = sqliteCheck.exists
    ? getSqliteFailedCount(rootDir)
    : undefined;

  // 4. Optional legacy JSON state files integrity (quarantine corrupt files to `.corrupt.bak` under `--fix`)
  const jsonChecks: Array<{ file: string; expectArray?: boolean }> = [
    { file: "checksums.json" },
    { file: "bundles.json", expectArray: true },
    { file: "failed.json", expectArray: true },
  ];
  for (const jc of jsonChecks) {
    const filePath = resolve(rootDir, jc.file);
    const res = await readJsonFileStrict<unknown>(filePath);
    if (!res.exists) {
      checks.push({ name: jc.file, status: "ok", detail: "Not present" });
    } else if (res.error) {
      if (applyFix) {
        const bakPath = `${filePath}.corrupt.${Date.now()}.bak`;
        try {
          await Deno.rename(filePath, bakPath);
          fixesApplied.push(`Backed up corrupt ${jc.file} to ${bakPath}`);
          checks.push({
            name: jc.file,
            status: "warn",
            detail: `Corrupt JSON backed up to ${bakPath}`,
            fixed: true,
          });
          continue;
        } catch {
          // fall through to error
        }
      }
      checks.push({
        name: jc.file,
        status: "error",
        detail: activeLiveLock && requestedFix
          ? `Corrupt JSON: ${res.error} (--fix skipped while live PID holds lock)`
          : `Corrupt JSON: ${res.error}`,
      });
    } else if (jc.expectArray && !Array.isArray(res.data)) {
      checks.push({
        name: jc.file,
        status: "error",
        detail: "Expected JSON array",
      });
    } else {
      const count = Array.isArray(res.data)
        ? res.data.length
        : (res.data && typeof res.data === "object"
          ? Object.keys(res.data).length
          : 0);
      const isMigratedClearedFailed = jc.file === "failed.json" &&
        sqliteCheck.exists && failedInDb === 0;
      const isFailedWarn = jc.file === "failed.json" && count > 0 &&
        !isMigratedClearedFailed;
      checks.push({
        name: jc.file,
        status: isFailedWarn ? "warn" : "ok",
        detail: isFailedWarn
          ? `${count} failed item(s) pending (run with --retry-failed)`
          : isMigratedClearedFailed && count > 0
          ? `Legacy migrated file (${count} stale entries; SQLite failed_downloads is empty)`
          : `Valid JSON (${count} entries)`,
      });
    }
  }

  checks.push(lockCheckItem);

  // 5. SQLite catalog integrity (`library.db`) + pending failed_downloads + WAL checkpoint on `--fix`
  if (sqliteCheck.exists) {
    let walFixed = false;
    if (applyFix && sqliteCheck.ok && checkpointSqliteWal(rootDir)) {
      walFixed = true;
      fixesApplied.push("Checkpointed and optimized library.db WAL");
    }
    checks.push({
      name: "library.db",
      status: sqliteCheck.ok ? "ok" : "error",
      detail: sqliteCheck.detail,
      ...(walFixed ? { fixed: true } : {}),
    });
    if (failedInDb !== undefined && failedInDb > 0) {
      checks.push({
        name: "failedDownloads",
        status: "warn",
        detail:
          `${failedInDb} failed item(s) recorded in library.db (run with --retry-failed)`,
      });
    }
  }

  // 6. USB mount sentinel check
  const mountGuardOk = await checkMountGuard(rootDir);
  const sentinelPath = resolve(rootDir, MOUNT_SENTINEL_FILE);
  try {
    const sentinel = (await Deno.readTextFile(sentinelPath)).trim();
    checks.push({
      name: "mountSentinel",
      status: "ok",
      detail: sentinel
        ? `Present (${sentinel.slice(0, 16)})`
        : "Present (.humble-dl.mount-id)",
    });
  } catch {
    checks.push({
      name: "mountSentinel",
      status: options.requireExistingCache && !mountGuardOk ? "error" : "ok",
      detail: options.requireExistingCache && !mountGuardOk
        ? `Missing ${MOUNT_SENTINEL_FILE} and cache files (drive may not be mounted)`
        : "Not initialized yet (created automatically on first sync)",
    });
  }

  // 7. Single-pass bounded-concurrency scan for orphaned `.part`, `.<hex8>.tmp`, `.extract.tmp`/`.old.tmp`, and `.trash` usage
  const partPaths: string[] = [];
  const tempDirs: string[] = [];
  const trashPaths: string[] = [];

  async function scanDir(dir: string, inTrash: boolean): Promise<void> {
    const subdirs: Array<{ path: string; inTrash: boolean }> = [];
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (entry.isSymlink) continue;
        const full = resolve(dir, entry.name);
        if (entry.isDirectory) {
          if (!inTrash && entry.name.toLowerCase() === ".trash") {
            subdirs.push({ path: full, inTrash: true });
          } else if (
            !inTrash &&
            (entry.name.endsWith(".extract.tmp") ||
              entry.name.endsWith(".old.tmp") ||
              entry.name.endsWith(".cbr2cbz.tmp"))
          ) {
            tempDirs.push(full);
          } else {
            subdirs.push({ path: full, inTrash });
          }
        } else if (entry.isFile) {
          if (inTrash) {
            trashPaths.push(full);
          } else if (
            entry.name.endsWith(".part") ||
            entry.name.endsWith(".part.meta") ||
            entry.name.endsWith(".zip.tmp") ||
            entry.name.endsWith(".hlink.tmp") ||
            entry.name.endsWith(".snap.tmp") ||
            entry.name.endsWith(".tail.bak") ||
            ATOMIC_TMP_RE.test(entry.name)
          ) {
            partPaths.push(full);
          }
        }
      }
    } catch {
      // Directory may not exist
    }
    const BATCH = 8;
    for (let i = 0; i < subdirs.length; i += BATCH) {
      await Promise.all(
        subdirs.slice(i, i + BATCH).map((s) => scanDir(s.path, s.inTrash)),
      );
    }
  }
  await scanDir(rootDir, false);

  const [partStats, trashStats] = await Promise.all([
    statFilesBatched(partPaths),
    statFilesBatched(trashPaths),
  ]);
  let partBytes = 0;
  for (const st of partStats.values()) partBytes += st.size;
  let trashBytes = 0;
  for (const st of trashStats.values()) trashBytes += st.size;

  if (applyFix && (partPaths.length > 0 || tempDirs.length > 0)) {
    let cleanedParts = 0;
    for (const p of partPaths) {
      try {
        await Deno.remove(p);
        cleanedParts++;
      } catch {
        // ignore
      }
    }
    let cleanedDirs = 0;
    for (const d of tempDirs) {
      try {
        await Deno.remove(d, { recursive: true });
        cleanedDirs++;
      } catch {
        // ignore
      }
    }
    if (cleanedParts > 0) {
      fixesApplied.push(
        `Removed ${cleanedParts} orphaned .part/.part.meta file(s)`,
      );
    }
    if (cleanedDirs > 0) {
      fixesApplied.push(
        `Removed ${cleanedDirs} orphaned temp extraction dir(s)`,
      );
    }
    const remainingParts = partPaths.length - cleanedParts;
    const remainingDirs = tempDirs.length - cleanedDirs;
    checks.push({
      name: "partFiles",
      status: remainingParts > 0 || remainingDirs > 0 ? "warn" : "ok",
      detail: remainingParts > 0 || remainingDirs > 0
        ? `Cleaned ${cleanedParts}/${partPaths.length} .part file(s) and ${cleanedDirs}/${tempDirs.length} temp dir(s)`
        : `Cleaned ${cleanedParts} .part file(s) and ${cleanedDirs} temp dir(s)`,
      fixed: cleanedParts > 0 || cleanedDirs > 0,
    });
  } else {
    const skippedNote = activeLiveLock && requestedFix &&
        (partPaths.length > 0 || tempDirs.length > 0)
      ? " (--fix skipped while live PID holds lock)"
      : "";
    checks.push({
      name: "partFiles",
      status: partPaths.length > 0 || tempDirs.length > 0 ? "warn" : "ok",
      detail: partPaths.length > 0 || tempDirs.length > 0
        ? `${partPaths.length} incomplete .part file(s) (${
          formatBytes(partBytes)
        })${
          tempDirs.length > 0 ? `, ${tempDirs.length} orphaned temp dir(s)` : ""
        }${skippedNote}`
        : "No orphaned .part files",
    });
  }

  checks.push({
    name: "trash",
    status: "ok",
    detail: trashPaths.length > 0
      ? `${trashPaths.length} trashed file(s) (${formatBytes(trashBytes)})`
      : "Trash empty",
  });

  // 8. Free disk space check
  const freeBytes = await getAvailableDiskSpaceBytes(rootDir);
  const minFreeBytes = parseSize(options.minFreeSpace);
  if (freeBytes === undefined) {
    checks.push({
      name: "diskSpace",
      status: "warn",
      detail: "Could not determine free disk space",
    });
  } else if (minFreeBytes !== undefined && freeBytes < minFreeBytes) {
    checks.push({
      name: "diskSpace",
      status: "error",
      detail: `${formatBytes(freeBytes)} free is below --min-free-space (${
        formatBytes(minFreeBytes)
      })`,
    });
  } else {
    checks.push({
      name: "diskSpace",
      status: freeBytes < 100 * 1024 * 1024 ? "warn" : "ok",
      detail: `${formatBytes(freeBytes)} available`,
    });
  }

  // 9. USB / Filesystem portability check
  const fsCaps = await inspectFilesystemCapabilities(
    rootDir,
    undefined,
    Boolean(options.linkDuplicates || options.dedupDisk),
  );
  checks.push({
    name: "filesystem",
    status: fsCaps.warnings.length > 0 ? "warn" : "ok",
    detail: fsCaps.warnings.length > 0
      ? `${fsCaps.fsType} — ${fsCaps.warnings.join("; ")}`
      : `${fsCaps.fsType} (hardlinks=${
        fsCaps.supportsHardlinks ? "yes" : "no"
      })`,
  });

  // 10. Hardware checksum acceleration status
  const hashInfo = getHashBackendInfo();
  checks.push({
    name: "hashEngines",
    status: "ok",
    detail:
      `SHA-1=${hashInfo.sha1Streaming}, MD5=${hashInfo.md5}, CRC-32=${hashInfo.crc32}`,
  });

  const healthy = !checks.some((c) => c.status === "error");
  const report: DoctorReport = {
    healthy,
    downloadFolder: rootDir,
    checks,
    fixesApplied,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== Humble Bundle Downloader Diagnostics ===")}`);
    for (const check of checks) {
      const badge = check.status === "ok"
        ? green("[OK]  ")
        : check.status === "warn"
        ? yellow("[WARN]")
        : red("[ERR] ");
      console.log(`  ${badge} ${check.name.padEnd(16)} ${check.detail}`);
    }
    if (fixesApplied.length > 0) {
      console.log(`\n${green("Fixes applied:")}`);
      for (const fix of fixesApplied) {
        console.log(`  - ${fix}`);
      }
    }
    console.log("");
  }

  return report;
}
