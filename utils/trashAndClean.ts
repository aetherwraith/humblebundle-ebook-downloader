import { dirname, extname, isAbsolute, relative, resolve } from "@std/path";
import { getExtractedDirPath, isExtractableArchive } from "./archives.ts";
import { getChecksumCacheKey, SIDECAR_EXTENSIONS } from "./checksums.ts";
import { logFileName } from "./constants.ts";
import {
  ensureDirCached,
  LOCK_FILE_NAME,
  normalizeFsKey,
  readJsonFile,
  renameWithWindowsRetry,
  writeJsonFile,
} from "./fsStore.ts";
import {
  collectFilesRecursive,
  deleteEmptyFolders,
  statFilesBatched,
  walkExistingFiles,
} from "./fsWalk.ts";
import {
  createFilterMatcher,
  hasSubsetFilter,
  replaceFileExtension,
  stripFileExtension,
} from "./generic.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
} from "./progressWrapper.ts";
import { getPlaylistPathForFolder, isAudioFile } from "./sidecars.ts";
import {
  type LibraryStateStore,
  SQLITE_CATALOG_FILENAME,
  unwrapChecksumsMap,
} from "./sqliteCatalog.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options, Totals } from "../types/general.ts";

export interface TrashManifestEntry {
  originalPath: string;
  originalRelativePath?: string;
  trashRelativePath: string;
  trashedAt: string;
}

const TRASH_MANIFEST_NAME = "manifest.json";
const ROTATED_LOG_RE = /(?:^|[/\\])humblebundle\.log\.\d+$/i;
const SIDECAR_EXT_SET = new Set<string>(SIDECAR_EXTENSIONS);

export function buildAllowedCleanPaths(
  filteredBundles: DownloadInfo[],
  options: Options,
  activePartFiles?: ReadonlySet<string>,
): {
  allowedPaths: Set<string>;
  allowedStems: Set<string>;
  extractedDirs: Set<string>;
  customLogPrefix?: string;
} {
  const allowedPaths = new Set<string>();
  const allowedStems = new Set<string>();
  const extractedDirs = new Set<string>();
  const addAllowed = (p: string) => allowedPaths.add(normalizeFsKey(p));

  addAllowed(resolve(options.downloadFolder, logFileName));
  addAllowed(resolve(options.downloadFolder, "cookie.txt"));
  addAllowed(resolve(options.downloadFolder, "catalog.csv"));
  addAllowed(resolve(options.downloadFolder, "catalog.html"));
  addAllowed(resolve(options.downloadFolder, "opds.xml"));
  addAllowed(resolve(options.downloadFolder, "SHA1SUMS"));
  addAllowed(resolve(options.downloadFolder, "MD5SUMS"));
  addAllowed(resolve(options.downloadFolder, LOCK_FILE_NAME));
  addAllowed(resolve(options.downloadFolder, SQLITE_CATALOG_FILENAME));
  addAllowed(resolve(options.downloadFolder, `${SQLITE_CATALOG_FILENAME}-wal`));
  addAllowed(resolve(options.downloadFolder, `${SQLITE_CATALOG_FILENAME}-shm`));
  addAllowed(
    resolve(options.downloadFolder, `${SQLITE_CATALOG_FILENAME}-journal`),
  );
  addAllowed(resolve(options.downloadFolder, ".humble-dl.mount-id"));
  let customLogPrefix: string | undefined;
  if (options.logFile) {
    const resolvedLog = resolve(options.logFile);
    addAllowed(resolvedLog);
    customLogPrefix = `${normalizeFsKey(resolvedLog)}.`;
  }
  if (activePartFiles) {
    for (const part of activePartFiles) {
      addAllowed(resolve(part));
      addAllowed(resolve(`${part}.meta`));
    }
  }
  for (const d of filteredBundles) {
    addAllowed(resolve(d.filePath));
    // Protect converted sibling `.cbz` for `cbr2cbz --delete-original`
    if (d.filePath.toLowerCase().endsWith(".cbr")) {
      addAllowed(resolve(replaceFileExtension(d.filePath, ".cbz")));
    }
    // Store 1 stem per item instead of 9x sidecar paths (cuts Set size ~8x on 13k-item libraries!)
    allowedStems.add(normalizeFsKey(stripFileExtension(resolve(d.filePath))));
    const dlDir = d.downloadPath || dirname(d.filePath);
    addAllowed(resolve(dlDir, "series.json"));
    if (isAudioFile(d.fileName)) {
      addAllowed(getPlaylistPathForFolder(dlDir));
      addAllowed(resolve(dlDir, "album.nfo"));
    }
    if (isExtractableArchive(d.filePath)) {
      extractedDirs.add(normalizeFsKey(getExtractedDirPath(d.filePath)));
    }
  }
  return { allowedPaths, allowedStems, extractedDirs, customLogPrefix };
}

export function isPathAllowedForClean(
  filePath: string,
  allowedPaths: ReadonlySet<string>,
  extractedDirs: ReadonlySet<string>,
  allowedStems?: ReadonlySet<string>,
  customLogPrefix?: string,
): boolean {
  const normPath = normalizeFsKey(filePath);
  if (allowedPaths.has(normPath)) return true;
  if (allowedStems && allowedStems.size > 0) {
    const ext = extname(normPath).toLowerCase();
    if (
      SIDECAR_EXT_SET.has(ext) &&
      allowedStems.has(normalizeFsKey(stripFileExtension(resolve(filePath))))
    ) {
      return true;
    }
  }
  const lower = normPath.toLowerCase();
  if (
    lower.endsWith(".url") ||
    lower.endsWith(".desktop") ||
    lower.endsWith(".cbl") ||
    ROTATED_LOG_RE.test(lower)
  ) {
    return true;
  }
  if (
    customLogPrefix &&
    normPath.startsWith(customLogPrefix) &&
    /^\d+$/.test(normPath.slice(customLogPrefix.length))
  ) {
    return true;
  }
  if (extractedDirs.size === 0) return false;
  let dir = dirname(normPath);
  while (true) {
    if (extractedDirs.has(dir)) return true;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Cleans the download folder and checksum cache by removing extraneous files
 * that are no longer part of the filtered downloads list.
 * Records a `.trash/manifest.json` rollback log when `--backup-replaced` is used.
 */
export async function clean(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  totals: Totals,
  progress?: MultiBarWrapper,
  activePartFiles?: ReadonlySet<string>,
  stateStore?: LibraryStateStore,
): Promise<void> {
  if (hasSubsetFilter(options)) {
    progressDebug(
      progress,
      "Skipping cleanup of existing files because a subset filter is active.",
    );
    return;
  }

  progressDebug(progress, "Removing extra files...");

  const { allowedPaths, allowedStems, extractedDirs, customLogPrefix } =
    buildAllowedCleanPaths(
      filteredBundles,
      options,
      activePartFiles,
    );
  const rootFolder = resolve(options.downloadFolder);
  const trashRoot = resolve(rootFolder, ".trash");

  const extraFiles: string[] = [];
  for await (const file of walkExistingFiles(options, true, extractedDirs)) {
    if (
      !isPathAllowedForClean(
        file.path,
        allowedPaths,
        extractedDirs,
        allowedStems,
        customLogPrefix,
      )
    ) {
      extraFiles.push(file.path);
    }
  }

  const trashedEntries: TrashManifestEntry[] = [];
  const CLEAN_BATCH_SIZE = 16;
  for (let i = 0; i < extraFiles.length; i += CLEAN_BATCH_SIZE) {
    const batch = extraFiles.slice(i, i + CLEAN_BATCH_SIZE);
    await Promise.all(
      batch.map(async (filePath) => {
        if (options.dryRun) {
          totals.removedFiles += 1;
          progressLog(
            progress,
            options.backupReplaced
              ? `[Dry Run] Would move extra file to .trash: ${filePath}`
              : `[Dry Run] Would delete extra file: ${filePath}`,
          );
        } else if (options.backupReplaced) {
          progressDebug(
            progress,
            `Backing up extra file to .trash: ${filePath}`,
          );
          const rel = relative(rootFolder, resolve(filePath));
          const trashTarget = resolve(trashRoot, rel);
          try {
            await ensureDirCached(dirname(trashTarget));
            await renameWithWindowsRetry(filePath, trashTarget);
            const now = new Date();
            await Deno.utime(trashTarget, now, now).catch(() => {});
            totals.removedFiles += 1;
            trashedEntries.push({
              originalPath: resolve(filePath),
              originalRelativePath: rel.replaceAll("\\", "/"),
              trashRelativePath: rel.replaceAll("\\", "/"),
              trashedAt: now.toISOString(),
            });
          } catch {
            try {
              await ensureDirCached(dirname(trashTarget));
              await Deno.copyFile(filePath, trashTarget);
              await Deno.remove(filePath);
              const now = new Date();
              await Deno.utime(trashTarget, now, now).catch(() => {});
              totals.removedFiles += 1;
              trashedEntries.push({
                originalPath: resolve(filePath),
                originalRelativePath: rel.replaceAll("\\", "/"),
                trashRelativePath: rel.replaceAll("\\", "/"),
                trashedAt: now.toISOString(),
              });
            } catch (err) {
              progressDebug(
                progress,
                `Warning: Could not move ${filePath} to .trash: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
        } else {
          progressDebug(progress, `Deleting extra file: ${filePath}`);
          try {
            await Deno.remove(filePath);
            totals.removedFiles += 1;
          } catch (err) {
            progressDebug(
              progress,
              `Warning: Could not delete ${filePath}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      }),
    );
  }

  if (trashedEntries.length > 0 && !options.dryRun) {
    if (stateStore) {
      try {
        stateStore.upsertTrashEntries(
          trashedEntries.map((e) => ({
            trashRelPath: e.trashRelativePath,
            originalRelPath: e.originalRelativePath ?? e.trashRelativePath,
            trashedAt: e.trashedAt,
          })),
        );
      } catch {
        // Ignore DB error and still keep fallback manifest
      }
    }
    const existingManifest = await readJsonFile<TrashManifestEntry[]>(
      trashRoot,
      TRASH_MANIFEST_NAME,
    );
    const byRel = new Map<string, TrashManifestEntry>();
    if (Array.isArray(existingManifest)) {
      for (const e of existingManifest) {
        if (e?.trashRelativePath) byRel.set(e.trashRelativePath, e);
      }
    }
    for (const e of trashedEntries) {
      byRel.set(e.trashRelativePath, e);
    }
    await writeJsonFile(trashRoot, TRASH_MANIFEST_NAME, [...byRel.values()])
      .catch(() => {});
  }

  progressDebug(progress, "Removing stale checksums from cache...");

  const allowedCacheKeys = new Set<string>();
  for (const d of filteredBundles) {
    allowedCacheKeys.add(d.fileName.toLowerCase());
    allowedCacheKeys.add(
      getChecksumCacheKey(
        d.filePath,
        d.fileName,
        options.downloadFolder,
      ).toLowerCase(),
    );
    if (d.filePath.toLowerCase().endsWith(".cbr")) {
      const cbzPath = resolve(replaceFileExtension(d.filePath, ".cbz"));
      const cbzName = replaceFileExtension(d.fileName, ".cbz");
      allowedCacheKeys.add(cbzName.toLowerCase());
      allowedCacheKeys.add(
        getChecksumCacheKey(
          cbzPath,
          cbzName,
          options.downloadFolder,
        ).toLowerCase(),
      );
    }
  }

  for (const key of Object.keys(unwrapChecksumsMap(checksums))) {
    if (!allowedCacheKeys.has(key.toLowerCase())) {
      progressDebug(progress, `Removing checksum from cache: ${key}`);
      totals.removedChecksums += 1;
      if (!options.dryRun) {
        delete checksums[key];
      }
    }
  }
}

/**
 * Prunes files from `<downloadFolder>/.trash/` older than `maxAgeDays` days
 * (or all `.trash/` files if `maxAgeDays === 0` or omitted), plus aged `.part` files.
 * Never deletes files whose `mtime` is null unless explicitly purging (`maxAgeDays === 0`).
 */
export async function pruneTrash(
  downloadFolder: string,
  maxAgeDays?: number,
  dryRun = false,
  progress?: MultiBarWrapper,
  stateStore?: LibraryStateStore,
): Promise<number> {
  const rootDir = resolve(downloadFolder);
  const trashRoot = resolve(rootDir, ".trash");
  const validAge = maxAgeDays !== undefined && Number.isFinite(maxAgeDays)
    ? maxAgeDays
    : undefined;
  const purgeAll = validAge === undefined || validAge <= 0;
  const cutoffMs = !purgeAll ? Date.now() - validAge * 86_400_000 : undefined;
  let removed = 0;

  const trashFiles = await collectFilesRecursive(trashRoot);
  const trashStats = await statFilesBatched(trashFiles);
  const manifestPath = resolve(trashRoot, TRASH_MANIFEST_NAME);
  const existingRelSet = new Set<string>();
  for (const f of trashFiles) {
    if (f !== manifestPath) {
      existingRelSet.add(relative(trashRoot, f).replaceAll("\\", "/"));
    }
  }
  const removedRelSet = new Set<string>();

  for (const filePath of trashFiles) {
    if (filePath === manifestPath) continue;
    const st = trashStats.get(filePath);
    if (!st || !st.isFile) continue;
    if (cutoffMs !== undefined) {
      // Never delete a file with unreadable/null mtime on FUSE/exFAT unless purging all
      if (!st.mtime || st.mtime.getTime() > cutoffMs) continue;
    }
    if (dryRun) {
      progressLog(progress, `[Dry Run] Would delete trashed file: ${filePath}`);
    } else {
      try {
        await Deno.remove(filePath);
        removedRelSet.add(
          relative(trashRoot, filePath).replaceAll("\\", "/"),
        );
      } catch {
        continue;
      }
    }
    removed++;
  }

  // Also prune stale `.part` / `.part.meta` files across downloadFolder
  const partFiles: string[] = [];
  for await (
    const file of walkExistingFiles(
      { downloadFolder: rootDir } as Options,
      true,
    )
  ) {
    if (file.name.endsWith(".part") || file.name.endsWith(".part.meta")) {
      partFiles.push(file.path);
    }
  }
  const partStats = await statFilesBatched(partFiles);
  for (const partPath of partFiles) {
    const st = partStats.get(partPath);
    if (!st || !st.isFile) continue;
    if (cutoffMs !== undefined) {
      if (!st.mtime || st.mtime.getTime() > cutoffMs) continue;
    }
    if (dryRun) {
      progressLog(progress, `[Dry Run] Would delete stale .part: ${partPath}`);
    } else {
      try {
        await Deno.remove(partPath);
      } catch {
        continue;
      }
    }
    removed++;
  }

  if (!dryRun) {
    if (stateStore) {
      try {
        // Delete both newly removed entries AND orphaned SQLite rows whose files disappeared from `.trash/`
        const dbTrashRows = stateStore.loadTrashEntries();
        const toDeleteFromDb = new Set<string>(removedRelSet);
        for (const r of dbTrashRows) {
          if (!existingRelSet.has(r.trashRelPath)) {
            toDeleteFromDb.add(r.trashRelPath);
          }
        }
        if (toDeleteFromDb.size > 0) {
          stateStore.deleteTrashEntries([...toDeleteFromDb]);
        }
      } catch {
        // ignore
      }
    }
    const existingManifest = await readJsonFile<TrashManifestEntry[]>(
      trashRoot,
      TRASH_MANIFEST_NAME,
    );
    if (Array.isArray(existingManifest) && existingManifest.length > 0) {
      const remaining = existingManifest.filter(
        (e) =>
          e?.trashRelativePath &&
          existingRelSet.has(e.trashRelativePath) &&
          !removedRelSet.has(e.trashRelativePath),
      );
      if (remaining.length !== existingManifest.length) {
        if (remaining.length > 0) {
          await writeJsonFile(trashRoot, TRASH_MANIFEST_NAME, remaining).catch(
            () => {},
          );
        } else {
          await Deno.remove(manifestPath).catch(() => {});
        }
      }
    }
    await deleteEmptyFolders(trashRoot, false);
  }
  return removed;
}

function isContainedInside(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return Boolean(
    rel &&
      rel !== ".." &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !isAbsolute(rel),
  );
}

/**
 * Restores files from `<downloadFolder>/.trash/` back to their original paths
 * (recorded in `.trash/manifest.json` or inferred from relative `.trash/` paths),
 * strictly enforcing containment inside `downloadFolder`. Supports `--filter` and `--dry-run`.
 */
export async function restoreTrash(
  downloadFolder: string,
  options: Pick<Options, "dryRun" | "filter">,
  progress?: MultiBarWrapper,
  stateStore?: LibraryStateStore,
): Promise<{ restored: number; skipped: number }> {
  const rootDir = resolve(downloadFolder);
  const trashRoot = resolve(rootDir, ".trash");
  const manifestPath = resolve(trashRoot, TRASH_MANIFEST_NAME);
  const filterMatch = createFilterMatcher(options.filter);

  const manifestByRel = new Map<string, TrashManifestEntry>();
  if (stateStore) {
    for (const e of stateStore.loadTrashEntries()) {
      manifestByRel.set(e.trashRelPath, {
        originalPath: resolve(rootDir, e.originalRelPath),
        originalRelativePath: e.originalRelPath,
        trashRelativePath: e.trashRelPath,
        trashedAt: e.trashedAt,
      });
    }
  }
  const manifest = await readJsonFile<TrashManifestEntry[]>(
    trashRoot,
    TRASH_MANIFEST_NAME,
  );
  if (Array.isArray(manifest)) {
    for (const e of manifest) {
      if (e?.trashRelativePath && !manifestByRel.has(e.trashRelativePath)) {
        manifestByRel.set(e.trashRelativePath, e);
      }
    }
  }

  const trashFiles = (await collectFilesRecursive(trashRoot)).filter(
    (f) => f !== manifestPath,
  );

  let restored = 0;
  let skipped = 0;
  const restoredRels = new Set<string>();

  for (const trashFile of trashFiles) {
    const rel = relative(trashRoot, trashFile).replaceAll("\\", "/");
    if (!filterMatch(rel)) continue;
    const entry = manifestByRel.get(rel);
    // Prefer relative path resolution (portable across USB mount-point changes),
    // while strictly enforcing containment for explicit legacy `originalPath` entries.
    const targetPath = entry?.originalRelativePath
      ? resolve(rootDir, entry.originalRelativePath)
      : entry?.originalPath
      ? resolve(entry.originalPath)
      : resolve(rootDir, rel);
    if (!isContainedInside(rootDir, targetPath)) {
      progressLog(
        progress,
        `Skipping unsafe restore path outside download folder: ${rel}`,
      );
      skipped++;
      continue;
    }

    // Use lstat so existing files, directories, or symlinks are never clobbered
    let destExists = false;
    try {
      await Deno.lstat(targetPath);
      destExists = true;
    } catch {
      destExists = false;
    }
    if (destExists) {
      progressLog(
        progress,
        `Skipping restore (path already exists): ${targetPath}`,
      );
      skipped++;
      continue;
    }

    if (options.dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would restore: ${rel} -> ${targetPath}`,
      );
      restored++;
      continue;
    }

    try {
      await ensureDirCached(dirname(targetPath));
      await renameWithWindowsRetry(trashFile, targetPath);
      restored++;
      restoredRels.add(rel);
    } catch {
      try {
        await Deno.copyFile(trashFile, targetPath);
        await Deno.remove(trashFile);
        restored++;
        restoredRels.add(rel);
      } catch (err) {
        progressLog(
          progress,
          `Warning: Could not restore ${rel}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        skipped++;
      }
    }
  }

  if (!options.dryRun && restoredRels.size > 0) {
    if (stateStore) {
      try {
        stateStore.deleteTrashEntries([...restoredRels]);
      } catch {
        // ignore
      }
    }
    const remaining = [...manifestByRel.values()].filter(
      (e) => !restoredRels.has(e.trashRelativePath),
    );
    if (remaining.length > 0) {
      await writeJsonFile(trashRoot, TRASH_MANIFEST_NAME, remaining).catch(
        () => {},
      );
    } else {
      await Deno.remove(resolve(trashRoot, TRASH_MANIFEST_NAME)).catch(
        () => {},
      );
    }
    await deleteEmptyFolders(trashRoot, false);
  }

  return { restored, skipped };
}
